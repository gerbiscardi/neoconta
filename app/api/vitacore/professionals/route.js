import { NextResponse } from 'next/server';
import fs from 'fs/promises';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { getServerSession, hashPassword, getUsersJsonPath } from '@/lib/auth';
import { writeJsonAtomic } from '@/lib/dataPaths';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

const SUB_USER_ROLES = new Set(['vitacore-professional', 'vitacore-receptionist', 'vitacore-admin']);

async function readUsersJson() {
    try {
        const data = await fs.readFile(getUsersJsonPath(), 'utf-8');
        const parsed = JSON.parse(data);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function writeUsersJson(users) {
    await writeJsonAtomic(getUsersJsonPath(), users);
}

function sanitizeSubUser(u) {
    if (!u) return null;
    const { password, ...safeUser } = u;
    return safeUser;
}

function normalizeAssignedRole(role) {
    if (role === 'vitacore-receptionist') return 'vitacore-receptionist';
    if (role === 'vitacore-admin') return 'vitacore-admin';
    return 'vitacore-professional';
}

// GET: Retrieve clinic team (professionals, receptionists, billing admins) merging Prisma User + VitacoreProfessionalProfile
export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'team_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        const [prismaSubs, profiles, jsonUsers] = await Promise.all([
            prisma.user.findMany({
                where: {
                    parentId: tenantId,
                    role: { in: Array.from(SUB_USER_ROLES) }
                },
                select: {
                    id: true,
                    nombre: true,
                    email: true,
                    role: true,
                    parentId: true,
                    status: true,
                    createdAt: true
                }
            }),
            prisma.vitacoreProfessionalProfile.findMany({
                where: { userId: tenantId }
            }),
            readUsersJson()
        ]);

        const profileMap = new Map(profiles.map(p => [p.accountId, p]));
        const jsonMap = new Map(
            jsonUsers
                .filter(u => u.parentId === tenantId && SUB_USER_ROLES.has(u.role))
                .map(u => [u.id, u])
        );

        const merged = prismaSubs.map(p => {
            const prof = profileMap.get(p.id) || {};
            const extra = jsonMap.get(p.id) || {};
            jsonMap.delete(p.id);
            return sanitizeSubUser({
                ...extra,
                ...prof,
                ...p,
                accountId: p.id,
                specialty: prof.specialty ?? extra.specialty ?? (p.role === 'vitacore-receptionist' ? 'Recepción' : p.role === 'vitacore-admin' ? 'Administración' : 'medicina_general'),
                matricula: prof.matricula ?? extra.matricula ?? '',
                matriculaTipo: prof.matriculaTipo ?? 'MP',
                matriculaJurisdiccion: prof.matriculaJurisdiccion ?? '',
                matriculaVerified: prof.matriculaVerified === true,
                canPrescribe: prof.canPrescribe !== undefined ? prof.canPrescribe : (p.role === 'vitacore-professional'),
                canOrderStudies: prof.canOrderStudies !== undefined ? prof.canOrderStudies : (p.role === 'vitacore-professional'),
                canSignClinicalNotes: prof.canSignClinicalNotes !== undefined ? prof.canSignClinicalNotes : (p.role === 'vitacore-professional'),
                canCoverOtherProfessionals: prof.canCoverOtherProfessionals === true,
                canManageBilling: prof.canManageBilling !== undefined ? prof.canManageBilling : (p.role === 'vitacore-admin' || p.role === 'vitacore-receptionist')
            });
        });

        for (const extra of jsonMap.values()) {
            merged.push(sanitizeSubUser(extra));
        }

        return NextResponse.json({ success: true, professionals: merged });
    } catch (error) {
        console.error('Error in /api/vitacore/professionals GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Create professional, receptionist, or admin with bcrypt + authoritative VitacoreProfessionalProfile + atomic compensation
export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, professional } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'team_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!professional || !String(professional.nombre || '').trim() || !String(professional.email || '').trim() || !professional.password) {
            return NextResponse.json({ error: 'Faltan datos requeridos (nombre, email, password)' }, { status: 400 });
        }
        if (String(professional.password).length < 6) {
            return NextResponse.json({ error: 'La contraseña debe tener al menos 6 caracteres' }, { status: 400 });
        }

        const cleanEmail = String(professional.email).trim().toLowerCase();
        const assignedRole = normalizeAssignedRole(professional.role);

        const [existingPrisma, usersJson] = await Promise.all([
            prisma.user.findUnique({ where: { email: cleanEmail } }),
            readUsersJson()
        ]);

        if (existingPrisma || usersJson.some(u => String(u.email || '').trim().toLowerCase() === cleanEmail)) {
            return NextResponse.json({ error: 'Ya existe un usuario registrado con ese correo electrónico' }, { status: 400 });
        }

        const hashedPassword = await hashPassword(String(professional.password));
        const prefix = assignedRole === 'vitacore-receptionist' ? 'recep_' : assignedRole === 'vitacore-admin' ? 'vadm_' : 'prof_';
        const newId = `${prefix}${crypto.randomBytes(6).toString('hex')}`;
        const createdAt = new Date().toISOString();
        const cleanNombre = String(professional.nombre).trim();
        const isClinical = assignedRole === 'vitacore-professional';

        const specialty = isClinical
            ? String(professional.specialty || 'medicina_general').trim()
            : assignedRole === 'vitacore-admin' ? 'Administración / Caja' : 'Recepción / Secretaría';
        const matricula = isClinical ? String(professional.matricula || '').trim() : '';

        await prisma.user.create({
            data: {
                id: newId,
                nombre: cleanNombre,
                email: cleanEmail,
                password: hashedPassword,
                role: assignedRole,
                parentId: tenantId,
                status: 'active',
                mustChangePassword: false
            }
        });

        await prisma.vitacoreProfessionalProfile.create({
            data: {
                userId: tenantId,
                accountId: newId,
                role: assignedRole,
                nombre: cleanNombre,
                email: cleanEmail,
                specialty,
                matricula: matricula || null,
                matriculaTipo: String(professional.matriculaTipo || 'MP'),
                matriculaJurisdiccion: professional.matriculaJurisdiccion ? String(professional.matriculaJurisdiccion).trim() : null,
                matriculaVerified: Boolean(professional.matriculaVerified && matricula),
                canPrescribe: isClinical ? professional.canPrescribe !== false : false,
                canOrderStudies: isClinical ? professional.canOrderStudies !== false : false,
                canSignClinicalNotes: isClinical ? professional.canSignClinicalNotes !== false : false,
                canCoverOtherProfessionals: isClinical ? professional.canCoverOtherProfessionals === true : false,
                canManageBilling: assignedRole === 'vitacore-admin' || (assignedRole === 'vitacore-receptionist' && professional.canManageBilling !== false),
                cuit: professional.cuit ? String(professional.cuit).trim() : null,
                signatureUrl: professional.signature || null,
                status: 'active'
            }
        });

        const newSubUser = {
            id: newId,
            accountId: newId,
            nombre: cleanNombre,
            email: cleanEmail,
            password: hashedPassword,
            tipoUsuario: 'administrativo',
            role: assignedRole,
            parentId: tenantId,
            status: 'active',
            specialty,
            matricula,
            matriculaTipo: String(professional.matriculaTipo || 'MP'),
            matriculaJurisdiccion: String(professional.matriculaJurisdiccion || ''),
            matriculaVerified: Boolean(professional.matriculaVerified && matricula),
            canPrescribe: isClinical ? professional.canPrescribe !== false : false,
            canOrderStudies: isClinical ? professional.canOrderStudies !== false : false,
            canSignClinicalNotes: isClinical ? professional.canSignClinicalNotes !== false : false,
            canManageBilling: assignedRole === 'vitacore-admin' || assignedRole === 'vitacore-receptionist',
            createdAt
        };

        usersJson.push(newSubUser);
        try {
            await writeUsersJson(usersJson);
        } catch (jsonErr) {
            console.error('Error writing users.json in /api/vitacore/professionals POST, rolling back Prisma:', jsonErr);
            await prisma.vitacoreProfessionalProfile.deleteMany({ where: { accountId: newId } }).catch(() => {});
            await prisma.user.delete({ where: { id: newId } }).catch(() => {});
            return NextResponse.json({ error: 'Error al persistir usuario en almacenamiento secundario; se revirtió la operación.' }, { status: 500 });
        }

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'team.member_create',
            entityType: 'professional',
            entityId: newId,
            details: { role: assignedRole, specialty, matricula: matricula || null },
            request
        });

        return NextResponse.json({ success: true, professional: sanitizeSubUser(newSubUser) }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/professionals POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// PUT: Update professional/receptionist/admin details, permissions, and profile with Prisma+JSON compensation
export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, professionalId, updatedData } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'team_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!professionalId || !updatedData) {
            return NextResponse.json({ error: 'Faltan datos requeridos' }, { status: 400 });
        }

        const usersJson = await readUsersJson();
        const index = usersJson.findIndex(
            u => u.id === professionalId && u.parentId === tenantId && SUB_USER_ROLES.has(u.role)
        );
        const existingPrisma = await prisma.user.findFirst({
            where: { id: String(professionalId), parentId: tenantId, role: { in: Array.from(SUB_USER_ROLES) } }
        });
        const existingProfile = await prisma.vitacoreProfessionalProfile.findUnique({
            where: { accountId: String(professionalId) }
        });

        if (index === -1 && !existingPrisma) {
            return NextResponse.json({ error: 'Usuario no encontrado' }, { status: 404 });
        }

        const currentEmail = (existingPrisma?.email || usersJson[index]?.email || '').toLowerCase();
        let nextEmail = currentEmail;

        if (updatedData.email && String(updatedData.email).trim().toLowerCase() !== currentEmail) {
            const candidateEmail = String(updatedData.email).trim().toLowerCase();
            const clashPrisma = await prisma.user.findUnique({ where: { email: candidateEmail } });
            const clashJson = usersJson.some(u => u.id !== professionalId && String(u.email || '').toLowerCase() === candidateEmail);
            if (clashPrisma || clashJson) {
                return NextResponse.json({ error: 'Ya existe otro usuario con ese correo electrónico' }, { status: 400 });
            }
            nextEmail = candidateEmail;
        }

        let nextPasswordHash = existingPrisma?.password || usersJson[index]?.password;
        if (updatedData.password && String(updatedData.password).trim() !== '') {
            if (String(updatedData.password).length < 6) {
                return NextResponse.json({ error: 'La contraseña debe tener al menos 6 caracteres' }, { status: 400 });
            }
            nextPasswordHash = await hashPassword(String(updatedData.password));
        }

        const nextRole = updatedData.role
            ? normalizeAssignedRole(updatedData.role)
            : (existingPrisma?.role || usersJson[index]?.role);
        const nextNombre = updatedData.nombre ? String(updatedData.nombre).trim() : (existingPrisma?.nombre || usersJson[index]?.nombre);
        const nextStatus = updatedData.status === 'inactive' ? 'inactive' : (updatedData.status === 'active' ? 'active' : (existingPrisma?.status || 'active'));
        const isClinical = nextRole === 'vitacore-professional';

        if (existingPrisma) {
            await prisma.user.update({
                where: { id: existingPrisma.id },
                data: {
                    nombre: nextNombre,
                    email: nextEmail,
                    password: nextPasswordHash,
                    role: nextRole,
                    status: nextStatus
                }
            });
        } else {
            await prisma.user.create({
                data: {
                    id: String(professionalId),
                    nombre: nextNombre,
                    email: nextEmail,
                    password: nextPasswordHash,
                    role: nextRole,
                    parentId: tenantId,
                    status: nextStatus,
                    mustChangePassword: false
                }
            });
        }

        const nextProfileData = {
            userId: tenantId,
            accountId: String(professionalId),
            role: nextRole,
            nombre: nextNombre,
            email: nextEmail,
            specialty: updatedData.specialty !== undefined ? String(updatedData.specialty) : (existingProfile?.specialty ?? usersJson[index]?.specialty ?? ''),
            matricula: isClinical ? (updatedData.matricula !== undefined ? String(updatedData.matricula).trim() : (existingProfile?.matricula ?? usersJson[index]?.matricula ?? '')) : '',
            matriculaTipo: updatedData.matriculaTipo ?? existingProfile?.matriculaTipo ?? 'MP',
            matriculaJurisdiccion: updatedData.matriculaJurisdiccion ?? existingProfile?.matriculaJurisdiccion ?? null,
            matriculaVerified: updatedData.matriculaVerified !== undefined ? Boolean(updatedData.matriculaVerified) : (existingProfile?.matriculaVerified ?? false),
            canPrescribe: isClinical ? (updatedData.canPrescribe !== undefined ? Boolean(updatedData.canPrescribe) : (existingProfile?.canPrescribe ?? true)) : false,
            canOrderStudies: isClinical ? (updatedData.canOrderStudies !== undefined ? Boolean(updatedData.canOrderStudies) : (existingProfile?.canOrderStudies ?? true)) : false,
            canSignClinicalNotes: isClinical ? (updatedData.canSignClinicalNotes !== undefined ? Boolean(updatedData.canSignClinicalNotes) : (existingProfile?.canSignClinicalNotes ?? true)) : false,
            canCoverOtherProfessionals: isClinical ? (updatedData.canCoverOtherProfessionals !== undefined ? Boolean(updatedData.canCoverOtherProfessionals) : (existingProfile?.canCoverOtherProfessionals ?? false)) : false,
            canManageBilling: updatedData.canManageBilling !== undefined
                ? Boolean(updatedData.canManageBilling)
                : (existingProfile?.canManageBilling ?? (nextRole === 'vitacore-admin' || nextRole === 'vitacore-receptionist')),
            cuit: updatedData.cuit ?? existingProfile?.cuit ?? null,
            signatureUrl: updatedData.signature ?? existingProfile?.signatureUrl ?? null,
            status: nextStatus
        };

        await prisma.vitacoreProfessionalProfile.upsert({
            where: { accountId: String(professionalId) },
            create: nextProfileData,
            update: nextProfileData
        });

        const baseJson = index !== -1 ? usersJson[index] : { id: String(professionalId), parentId: tenantId };
        const updatedRecord = {
            ...baseJson,
            ...nextProfileData,
            id: String(professionalId),
            password: nextPasswordHash
        };

        if (index !== -1) usersJson[index] = updatedRecord;
        else usersJson.push(updatedRecord);

        try {
            await writeUsersJson(usersJson);
        } catch (jsonErr) {
            console.error('Error writing users.json in /api/vitacore/professionals PUT, compensating Prisma:', jsonErr);
            if (existingPrisma) {
                await prisma.user.update({
                    where: { id: existingPrisma.id },
                    data: {
                        nombre: existingPrisma.nombre,
                        email: existingPrisma.email,
                        password: existingPrisma.password,
                        role: existingPrisma.role,
                        status: existingPrisma.status
                    }
                }).catch(() => {});
            } else {
                await prisma.user.delete({ where: { id: String(professionalId) } }).catch(() => {});
            }
            if (existingProfile) {
                await prisma.vitacoreProfessionalProfile.update({
                    where: { accountId: String(professionalId) },
                    data: {
                        nombre: existingProfile.nombre,
                        email: existingProfile.email,
                        role: existingProfile.role,
                        specialty: existingProfile.specialty,
                        matricula: existingProfile.matricula,
                        status: existingProfile.status
                    }
                }).catch(() => {});
            } else {
                await prisma.vitacoreProfessionalProfile.deleteMany({ where: { accountId: String(professionalId) } }).catch(() => {});
            }
            return NextResponse.json({ error: 'Error al persistir actualización; se revirtió la operación.' }, { status: 500 });
        }

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'team.member_update',
            entityType: 'professional',
            entityId: String(professionalId),
            details: { role: nextRole, status: nextStatus, canPrescribe: nextProfileData.canPrescribe },
            request
        });

        return NextResponse.json({ success: true, professional: sanitizeSubUser(updatedRecord) });
    } catch (error) {
        console.error('Error in /api/vitacore/professionals PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// DELETE: Remove a team sub-account with compensation
export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'team_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;
        const professionalId = searchParams.get('professionalId');

        if (!professionalId) {
            return NextResponse.json({ error: 'professionalId es requerido' }, { status: 400 });
        }

        const existingPrisma = await prisma.user.findFirst({
            where: { id: String(professionalId), parentId: tenantId, role: { in: Array.from(SUB_USER_ROLES) } }
        });
        const existingProfile = await prisma.vitacoreProfessionalProfile.findUnique({
            where: { accountId: String(professionalId) }
        });
        const usersJson = await readUsersJson();
        const index = usersJson.findIndex(
            u => u.id === professionalId && u.parentId === tenantId && SUB_USER_ROLES.has(u.role)
        );

        if (!existingPrisma && index === -1) {
            return NextResponse.json({ error: 'Usuario no encontrado' }, { status: 404 });
        }

        if (existingProfile) {
            await prisma.vitacoreProfessionalProfile.delete({ where: { accountId: String(professionalId) } });
        }
        if (existingPrisma) {
            await prisma.user.delete({ where: { id: existingPrisma.id } });
        }
        if (index !== -1) {
            usersJson.splice(index, 1);
            try {
                await writeUsersJson(usersJson);
            } catch (jsonErr) {
                console.error('Error writing users.json in /api/vitacore/professionals DELETE, restoring Prisma:', jsonErr);
                if (existingPrisma) {
                    await prisma.user.create({
                        data: {
                            id: existingPrisma.id,
                            nombre: existingPrisma.nombre,
                            email: existingPrisma.email,
                            password: existingPrisma.password,
                            role: existingPrisma.role,
                            parentId: existingPrisma.parentId,
                            status: existingPrisma.status,
                            mustChangePassword: existingPrisma.mustChangePassword
                        }
                    }).catch(() => {});
                }
                if (existingProfile) {
                    await prisma.vitacoreProfessionalProfile.create({ data: existingProfile }).catch(() => {});
                }
                return NextResponse.json({ error: 'Error al eliminar usuario en almacenamiento secundario; se revirtió la operación.' }, { status: 500 });
            }
        }

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'team.member_delete',
            entityType: 'professional',
            entityId: String(professionalId),
            request
        });

        return NextResponse.json({ success: true, message: 'Usuario eliminado de la base de datos' });
    } catch (error) {
        console.error('Error in /api/vitacore/professionals DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
