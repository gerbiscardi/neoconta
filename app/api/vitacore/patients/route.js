import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { z } from 'zod';
import { getServerSession } from '@/lib/auth';
import {
    authorizeVitacoreAccess,
    normalizeDni,
    sanitizePatientForRole
} from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

const PatientSchema = z.object({
    name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres'),
    dni: z.string().trim().min(4, 'El DNI debe tener al menos 4 caracteres'),
    birthDate: z.string().optional().nullable(),
    sex: z.string().optional().nullable(),
    phone: z.string().optional().nullable(),
    email: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
    emergencyContact: z.string().optional().nullable(),
    bloodType: z.string().optional().nullable(),
    obraSocial: z.string().optional().nullable(),
    affiliateNumber: z.string().optional().nullable(),
    importantDetails: z.string().optional().nullable(),
    allergies: z.any().optional(),
    medications: z.any().optional(),
    activeProblems: z.any().optional(),
    chronicConditions: z.any().optional(),
    medicalBackground: z.any().optional(),
    consentStatus: z.enum(['pendiente', 'otorgado', 'revocado']).optional()
});

function parseJsonField(str, fallback = []) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function hydratePatient(p, role) {
    const safe = sanitizePatientForRole(p, role);
    if (!safe || safe.clinicalAccessRestricted) return safe;

    return {
        ...safe,
        allergies: parseJsonField(p.allergiesJson, []),
        medications: parseJsonField(p.medicationsJson, []),
        activeProblems: parseJsonField(p.activeProblemsJson, []),
        chronicConditions: parseJsonField(p.chronicConditionsJson, []),
        medicalBackground: parseJsonField(p.medicalBackgroundJson, {}),
        consultations: Array.isArray(p.consultations)
            ? p.consultations.map(c => ({
                ...c,
                tags: parseJsonField(c.tagsJson, []),
                vitals: parseJsonField(c.vitalsJson, null),
                diagnoses: parseJsonField(c.diagnosesJson, []),
                specialtyData: parseJsonField(c.specialtyDataJson, null),
                addenda: parseJsonField(c.addendaJson, []),
                attachments: parseJsonField(c.attachmentsJson, []),
                versionHistory: parseJsonField(c.versionHistoryJson, [])
            }))
            : []
    };
}

function serializeOptionalJson(val, existingStr = null) {
    if (val === undefined) return existingStr;
    if (val === null) return null;
    if (typeof val === 'string') return val;
    return JSON.stringify(val);
}

// GET: Retrieve patients (authoritative Prisma store)
export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'patient_demographics_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const targetUserId = auth.tenantId;
        const patientId = searchParams.get('patientId') || searchParams.get('id');
        const includeArchived = searchParams.get('includeArchived') === 'true';
        const search = (searchParams.get('search') || '').trim();
        const obraSocial = (searchParams.get('obraSocial') || '').trim();
        const pageParam = searchParams.get('page');
        const limitParam = searchParams.get('limit');

        const includeClause = auth.canViewClinical
            ? {
                consultations: {
                    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
                }
            }
            : undefined;

        // Direct single-patient lookup
        if (patientId) {
            const patient = await prisma.patient.findFirst({
                where: {
                    id: String(patientId),
                    userId: targetUserId,
                    ...(includeArchived ? {} : { status: { not: 'archived' } })
                },
                include: includeClause
            });
            if (!patient) {
                return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
            }
            return NextResponse.json({
                success: true,
                patient: hydratePatient(patient, session.role)
            });
        }

        const cleanSearchDni = normalizeDni(search);
        const where = {
            userId: targetUserId,
            ...(includeArchived ? {} : { status: { not: 'archived' } }),
            ...(obraSocial ? { obraSocial } : {}),
            ...(search ? {
                OR: [
                    { name: { contains: search } },
                    { dni: { contains: search } },
                    ...(cleanSearchDni.length >= 3 ? [{ normalizedDni: { contains: cleanSearchDni } }] : []),
                    { email: { contains: search } },
                    { phone: { contains: search } },
                    { obraSocial: { contains: search } }
                ]
            } : {})
        };

        if (pageParam || limitParam) {
            const page = Math.max(1, parseInt(pageParam || '1', 10));
            const limit = Math.min(100, Math.max(1, parseInt(limitParam || '10', 10)));
            const skip = (page - 1) * limit;

            const [total, patients] = await Promise.all([
                prisma.patient.count({ where }),
                prisma.patient.findMany({
                    where,
                    include: includeClause,
                    orderBy: { name: 'asc' },
                    skip,
                    take: limit
                })
            ]);

            const totalPages = Math.ceil(total / limit) || 1;
            const hydrated = patients.map(p => hydratePatient(p, session.role));

            return NextResponse.json({
                success: true,
                patients: hydrated,
                total,
                totalPages,
                page,
                limit
            });
        }

        const patients = await prisma.patient.findMany({
            where,
            include: includeClause,
            orderBy: { name: 'asc' }
        });

        const hydrated = patients.map(p => hydratePatient(p, session.role));
        return NextResponse.json({
            success: true,
            patients: hydrated,
            total: hydrated.length,
            totalPages: 1,
            page: 1,
            limit: hydrated.length
        });
    } catch (error) {
        console.error('Error in /api/vitacore/patients GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Register a new patient with normalized DNI duplicate protection
export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, patient } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'patient_demographics_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const targetUserId = auth.tenantId;

        if (!patient) {
            return NextResponse.json({ error: 'Datos de paciente requeridos' }, { status: 400 });
        }

        const validation = PatientSchema.safeParse(patient);
        if (!validation.success) {
            const firstErr = validation.error.issues[0]?.message || 'Datos de paciente inválidos';
            return NextResponse.json({ error: firstErr }, { status: 400 });
        }

        const validData = validation.data;
        const normDni = normalizeDni(validData.dni) || validData.dni.trim();

        const existing = await prisma.patient.findFirst({
            where: {
                userId: targetUserId,
                OR: [
                    { dni: validData.dni.trim() },
                    { normalizedDni: normDni }
                ]
            }
        });

        if (existing) {
            return NextResponse.json({
                error: existing.status === 'archived'
                    ? 'Ya existe un paciente archivado con este DNI en la organización. Podés reactivarlo sin perder su historia clínica.'
                    : 'Ya existe un paciente registrado con este DNI.',
                duplicatePatientId: existing.id,
                archived: existing.status === 'archived'
            }, { status: 409 });
        }

        const canSetClinical = auth.canWriteClinical;

        const newPatient = await prisma.patient.create({
            data: {
                userId: targetUserId,
                name: validData.name,
                dni: validData.dni.trim(),
                normalizedDni: normDni,
                birthDate: validData.birthDate || null,
                sex: validData.sex || null,
                phone: validData.phone || null,
                email: validData.email || null,
                address: validData.address || null,
                emergencyContact: validData.emergencyContact || null,
                bloodType: canSetClinical ? (validData.bloodType || null) : null,
                obraSocial: validData.obraSocial || null,
                affiliateNumber: validData.affiliateNumber || null,
                importantDetails: canSetClinical ? (validData.importantDetails || null) : null,
                allergiesJson: canSetClinical ? serializeOptionalJson(validData.allergies, null) : null,
                medicationsJson: canSetClinical ? serializeOptionalJson(validData.medications, null) : null,
                activeProblemsJson: canSetClinical ? serializeOptionalJson(validData.activeProblems, null) : null,
                chronicConditionsJson: canSetClinical ? serializeOptionalJson(validData.chronicConditions, null) : null,
                medicalBackgroundJson: canSetClinical ? serializeOptionalJson(validData.medicalBackground, null) : null,
                consentStatus: validData.consentStatus || 'pendiente',
                consentSignedAt: validData.consentStatus === 'otorgado' ? new Date() : null,
                status: 'active',
                createdBy: session.id,
                updatedBy: session.id
            },
            include: auth.canViewClinical ? { consultations: true } : undefined
        });

        await logVitacoreAudit({
            tenantId: targetUserId,
            session,
            action: 'patient.create',
            entityType: 'patient',
            entityId: newPatient.id,
            patientId: newPatient.id,
            details: { dni: newPatient.dni },
            request
        });

        return NextResponse.json({ success: true, patient: hydratePatient(newPatient, session.role) });
    } catch (error) {
        console.error('Error in /api/vitacore/patients POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// PUT: Update an existing patient (accepts BOTH `{ patient: { id, ... } }` and `{ patientId, updatedData }`)
export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, patient: nestedPatient, patientId: flatPatientId, updatedData, action } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'patient_demographics_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const targetUserId = auth.tenantId;

        const incoming = nestedPatient && typeof nestedPatient === 'object'
            ? nestedPatient
            : (updatedData && typeof updatedData === 'object' ? { ...updatedData, id: flatPatientId || updatedData.id } : null);
        const targetPatientId = incoming?.id || flatPatientId;

        if (!targetPatientId) {
            return NextResponse.json({ error: 'patient.id o patientId es requerido' }, { status: 400 });
        }

        const existing = await prisma.patient.findFirst({
            where: { id: String(targetPatientId), userId: targetUserId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        // Support reactivating an archived patient
        if (action === 'restore') {
            if (!auth.canWriteClinical) {
                return NextResponse.json({ error: 'Solo personal clínico autorizado puede reactivar un paciente archivado.' }, { status: 403 });
            }
            const restored = await prisma.patient.update({
                where: { id: existing.id },
                data: {
                    status: 'active',
                    archivedAt: null,
                    archivedBy: null,
                    archiveReason: null,
                    updatedBy: session.id
                },
                include: { consultations: { orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] } }
            });
            await logVitacoreAudit({
                tenantId: targetUserId,
                session,
                action: 'patient.restore',
                entityType: 'patient',
                entityId: existing.id,
                patientId: existing.id,
                request
            });
            return NextResponse.json({ success: true, patient: hydratePatient(restored, session.role) });
        }

        const merged = {
            name: incoming?.name ?? existing.name,
            dni: String(incoming?.dni ?? existing.dni),
            birthDate: incoming?.birthDate !== undefined ? incoming.birthDate : existing.birthDate,
            sex: incoming?.sex !== undefined ? incoming.sex : existing.sex,
            phone: incoming?.phone !== undefined ? incoming.phone : existing.phone,
            email: incoming?.email !== undefined ? incoming.email : existing.email,
            address: incoming?.address !== undefined ? incoming.address : existing.address,
            emergencyContact: incoming?.emergencyContact !== undefined ? incoming.emergencyContact : existing.emergencyContact,
            bloodType: incoming?.bloodType !== undefined ? incoming.bloodType : existing.bloodType,
            obraSocial: incoming?.obraSocial !== undefined ? incoming.obraSocial : existing.obraSocial,
            affiliateNumber: incoming?.affiliateNumber !== undefined ? incoming.affiliateNumber : existing.affiliateNumber,
            importantDetails: incoming?.importantDetails !== undefined ? incoming.importantDetails : existing.importantDetails,
            allergies: incoming?.allergies,
            medications: incoming?.medications,
            activeProblems: incoming?.activeProblems,
            chronicConditions: incoming?.chronicConditions,
            medicalBackground: incoming?.medicalBackground,
            consentStatus: incoming?.consentStatus !== undefined ? incoming.consentStatus : existing.consentStatus
        };

        const validation = PatientSchema.safeParse(merged);
        if (!validation.success) {
            return NextResponse.json({ error: validation.error.issues[0]?.message || 'Datos inválidos' }, { status: 400 });
        }
        const valid = validation.data;
        const normDni = normalizeDni(valid.dni) || valid.dni.trim();

        // Duplicate DNI check on update
        if (normDni !== (existing.normalizedDni || normalizeDni(existing.dni))) {
            const clash = await prisma.patient.findFirst({
                where: {
                    userId: targetUserId,
                    id: { not: existing.id },
                    OR: [{ dni: valid.dni.trim() }, { normalizedDni: normDni }]
                }
            });
            if (clash) {
                return NextResponse.json({ error: 'Ya existe otro paciente registrado con ese DNI.' }, { status: 409 });
            }
        }

        const canEditClinical = auth.canWriteClinical;

        const updated = await prisma.patient.update({
            where: { id: existing.id },
            data: {
                name: valid.name,
                dni: valid.dni.trim(),
                normalizedDni: normDni,
                birthDate: valid.birthDate || null,
                sex: valid.sex || null,
                phone: valid.phone || null,
                email: valid.email || null,
                address: valid.address || null,
                emergencyContact: valid.emergencyContact || null,
                obraSocial: valid.obraSocial || null,
                affiliateNumber: valid.affiliateNumber || null,
                consentStatus: valid.consentStatus || existing.consentStatus,
                consentSignedAt: valid.consentStatus === 'otorgado' && existing.consentStatus !== 'otorgado'
                    ? new Date()
                    : existing.consentSignedAt,
                // Clinical fields strictly protected from non-clinical roles
                bloodType: canEditClinical ? (valid.bloodType || null) : existing.bloodType,
                importantDetails: canEditClinical ? (valid.importantDetails || null) : existing.importantDetails,
                allergiesJson: canEditClinical ? serializeOptionalJson(incoming?.allergies, existing.allergiesJson) : existing.allergiesJson,
                medicationsJson: canEditClinical ? serializeOptionalJson(incoming?.medications, existing.medicationsJson) : existing.medicationsJson,
                activeProblemsJson: canEditClinical ? serializeOptionalJson(incoming?.activeProblems, existing.activeProblemsJson) : existing.activeProblemsJson,
                chronicConditionsJson: canEditClinical ? serializeOptionalJson(incoming?.chronicConditions, existing.chronicConditionsJson) : existing.chronicConditionsJson,
                medicalBackgroundJson: canEditClinical ? serializeOptionalJson(incoming?.medicalBackground, existing.medicalBackgroundJson) : existing.medicalBackgroundJson,
                updatedBy: session.id
            },
            include: auth.canViewClinical
                ? { consultations: { orderBy: [{ date: 'desc' }, { createdAt: 'desc' }] } }
                : undefined
        });

        await logVitacoreAudit({
            tenantId: targetUserId,
            session,
            action: 'patient.update',
            entityType: 'patient',
            entityId: existing.id,
            patientId: existing.id,
            details: { updatedClinicalFields: canEditClinical },
            request
        });

        return NextResponse.json({ success: true, patient: hydratePatient(updated, session.role) });
    } catch (error) {
        console.error('Error in /api/vitacore/patients PUT:', error);
        return NextResponse.json({ error: 'Error al actualizar el paciente' }, { status: 500 });
    }
}

// DELETE: Logical archive ONLY (NEVER physically deletes clinical history)
export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'patient_archive');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const targetUserId = auth.tenantId;
        const patientId = searchParams.get('patientId');
        const reason = searchParams.get('reason') || 'Archivado administrativo de ficha';

        if (!patientId) {
            return NextResponse.json({ error: 'patientId es requerido' }, { status: 400 });
        }

        const existing = await prisma.patient.findFirst({
            where: { id: String(patientId), userId: targetUserId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        const archived = await prisma.patient.update({
            where: { id: existing.id },
            data: {
                status: 'archived',
                archivedAt: new Date(),
                archivedBy: session.id,
                archiveReason: String(reason).slice(0, 250),
                updatedBy: session.id
            }
        });

        await logVitacoreAudit({
            tenantId: targetUserId,
            session,
            action: 'patient.archive',
            entityType: 'patient',
            entityId: existing.id,
            patientId: existing.id,
            details: { reason: archived.archiveReason, preservationMode: 'logical_archive_no_physical_delete' },
            request
        });

        return NextResponse.json({
            success: true,
            archived: true,
            message: 'Paciente archivado correctamente. Su historia clínica permanece preservada e inalterada.'
        });
    } catch (error) {
        console.error('Error in /api/vitacore/patients DELETE:', error);
        return NextResponse.json({ error: 'Error al archivar el paciente' }, { status: 500 });
    }
}
