import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess, resolveVerifiedClinicalActor } from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';
import { validateSpecialtyData } from '@/lib/vitacore/specialties';

function parseJson(str, fallback = null) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function hydrateConsultation(c) {
    if (!c) return null;
    return {
        ...c,
        tags: parseJson(c.tagsJson, []),
        vitals: parseJson(c.vitalsJson, null),
        diagnoses: parseJson(c.diagnosesJson, []),
        specialtyData: parseJson(c.specialtyDataJson, null),
        attachments: parseJson(c.attachmentsJson, []),
        addenda: parseJson(c.addendaJson, []),
        versionHistory: parseJson(c.versionHistoryJson, [])
    };
}

// GET: Retrieve authoritative Prisma consultations for a patient or clinic
export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'clinical_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const patientId = searchParams.get('patientId');
        const specialty = searchParams.get('specialty');
        const status = searchParams.get('status');
        const includeAnnulled = searchParams.get('includeAnnulled') !== 'false';

        const where = {
            patient: { userId: auth.tenantId },
            ...(patientId ? { patientId: String(patientId) } : {}),
            ...(specialty ? { specialty: String(specialty) } : {}),
            ...(status ? { status: String(status) } : {}),
            ...(!includeAnnulled ? { status: { not: 'anulada' } } : {})
        };

        const consultations = await prisma.consultation.findMany({
            where,
            orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
        });

        return NextResponse.json({
            success: true,
            consultations: consultations.map(hydrateConsultation)
        });
    } catch (error) {
        console.error('Error in /api/vitacore/consultations GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Create an authoritative clinical consultation/evolution in Prisma
export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, patientId, consultation } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'clinical_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        if (!patientId || !consultation || !String(consultation.reason || '').trim()) {
            return NextResponse.json({ error: 'patientId y motivo de consulta son requeridos' }, { status: 400 });
        }

        const patient = await prisma.patient.findFirst({
            where: { id: String(patientId), userId: auth.tenantId }
        });
        if (!patient) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        const requestedStatus = consultation.status === 'borrador' ? 'borrador' : 'cerrada';
        const actorRes = await resolveVerifiedClinicalActor(session, auth.tenantId, {
            requestedProfessionalId: consultation.professionalId || null,
            requireSignClinical: requestedStatus === 'cerrada'
        });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const actor = actorRes.actor;

        const specialty = String(consultation.specialty || 'medicina_general').trim().toLowerCase() || 'medicina_general';
        const clinicCfg = await prisma.vitacoreClinicConfig.findUnique({ where: { userId: auth.tenantId } }).catch(() => null);
        const customTemplates = clinicCfg?.customTemplatesJson ? parseJson(clinicCfg.customTemplatesJson, []) : [];
        const specCheck = validateSpecialtyData(specialty, consultation.specialtyData ?? null, customTemplates);
        if (!specCheck.valid) {
            return NextResponse.json({ error: specCheck.error || 'Datos de especialidad inválidos' }, { status: 400 });
        }
        const specialtySchemaVersion = String(consultation.specialtySchemaVersion || specCheck.schemaVersion || '1.0');
        const now = new Date();

        const created = await prisma.consultation.create({
            data: {
                id: `cons_${crypto.randomBytes(6).toString('hex')}`,
                userId: auth.tenantId,
                patientId: patient.id,
                appointmentId: consultation.appointmentId ? String(consultation.appointmentId) : null,
                date: consultation.date ? String(consultation.date) : now.toISOString(),
                reason: String(consultation.reason).trim(),
                observations: String(consultation.observations || ''),
                prescription: String(consultation.prescription || ''),
                clinicalPlan: consultation.clinicalPlan ? String(consultation.clinicalPlan) : null,
                specialty: specCheck.specialty,
                specialtySchemaVersion,
                specialtyDataJson: specCheck.data !== null ? JSON.stringify(specCheck.data) : null,
                vitalsJson: consultation.vitals !== undefined && consultation.vitals !== null
                    ? JSON.stringify(consultation.vitals)
                    : null,
                diagnosesJson: Array.isArray(consultation.diagnoses)
                    ? JSON.stringify(consultation.diagnoses)
                    : null,
                tagsJson: Array.isArray(consultation.tags) ? JSON.stringify(consultation.tags) : null,
                attachmentsJson: Array.isArray(consultation.attachments) ? JSON.stringify(consultation.attachments) : null,
                followUpDate: consultation.followUpDate ? String(consultation.followUpDate) : null,
                followUpNotes: consultation.followUpNotes ? String(consultation.followUpNotes) : null,
                isImportant: consultation.isImportant === true,
                status: requestedStatus,
                version: 1,
                versionHistoryJson: JSON.stringify([]),
                addendaJson: JSON.stringify([]),
                professionalId: actor.id,
                professionalName: actor.nombre,
                professionalSpecialty: actor.specialty,
                professionalMatricula: actor.matricula || null,
                authorUserId: actor.id,
                closedAt: requestedStatus === 'cerrada' ? now : null,
                closedBy: requestedStatus === 'cerrada' ? actor.id : null,
                closedByName: requestedStatus === 'cerrada' ? actor.nombre : null,
                aiAssisted: consultation.aiAssisted === true,
                aiApprovedBy: consultation.aiAssisted === true && consultation.aiApproved === true ? actor.id : null,
                aiApprovedAt: consultation.aiAssisted === true && consultation.aiApproved === true ? now : null,
                isError: false
            }
        });

        // If linked to an appointment, link consultationId without auto-issuing any invoice
        if (consultation.appointmentId) {
            await prisma.appointment.updateMany({
                where: { id: String(consultation.appointmentId), userId: auth.tenantId },
                data: { consultationId: created.id }
            }).catch(() => {});
        }

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: requestedStatus === 'cerrada' ? 'consultation.create_and_close' : 'consultation.create_draft',
            entityType: 'consultation',
            entityId: created.id,
            patientId: patient.id,
            details: { specialty, status: requestedStatus, aiAssisted: created.aiAssisted },
            request
        });

        return NextResponse.json({
            success: true,
            consultation: hydrateConsultation(created)
        }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/consultations POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// PUT: Edit draft with version snapshot, close draft, OR append immutable addendum to closed record
export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, patientId, consultationId, updatedData, action, addendum, isSuplencia, suplenciaReason } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'clinical_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        if (!consultationId) {
            return NextResponse.json({ error: 'consultationId es requerido' }, { status: 400 });
        }

        const existing = await prisma.consultation.findFirst({
            where: {
                id: String(consultationId),
                ...(patientId ? { patientId: String(patientId) } : {}),
                patient: { userId: auth.tenantId }
            }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Evolución clínica no encontrada en esta organización' }, { status: 404 });
        }

        if (existing.status === 'anulada') {
            return NextResponse.json({ error: 'No se puede modificar una evolución clínica anulada.' }, { status: 409 });
        }

        const actorRes = await resolveVerifiedClinicalActor(session, auth.tenantId, {
            requireSignClinical: action === 'close' || action === 'add_addendum' || updatedData?.status === 'cerrada'
        });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const actor = actorRes.actor;

        // Enforce strict clinical authorship ownership + explicit auditable suplencia rules
        const originalAuthorId = existing.authorUserId || existing.professionalId || null;
        const isOwnRecord = !originalAuthorId || String(actor.id) === String(originalAuthorId);
        const cleanSuplenciaReason = String(suplenciaReason || addendum?.suplenciaReason || updatedData?.suplenciaReason || '').trim();
        const wantsSuplencia = isSuplencia === true || addendum?.isSuplencia === true || updatedData?.isSuplencia === true;

        if (!isOwnRecord) {
            if (!actor.canCoverOtherProfessionals) {
                return NextResponse.json({
                    error: 'Autoría clínica protegida: no poseés permiso específico de suplencia para intervenir sobre evoluciones de otro profesional.'
                }, { status: 403 });
            }
            if (!wantsSuplencia || cleanSuplenciaReason.length < 5) {
                return NextResponse.json({
                    error: 'Para operar sobre una evolución clínica de otro profesional debés declarar explícitamente una suplencia/rectificación (isSuplencia: true) e indicar un motivo auditable (mínimo 5 caracteres).',
                    requiresSuplenciaDeclaration: true
                }, { status: 403 });
            }
        }

        // Branch 1: Append immutable addendum (allowed on closed consultations; preserves original record untouched)
        if (action === 'add_addendum') {
            const text = String(addendum?.text || updatedData?.addendumText || '').trim();
            if (!text) {
                return NextResponse.json({ error: 'El texto de la adenda clínica es requerido.' }, { status: 400 });
            }
            const currentAddenda = parseJson(existing.addendaJson, []);
            const newAddendum = {
                id: `add_${crypto.randomBytes(5).toString('hex')}`,
                type: String(addendum?.type || 'aclaracion'), // 'aclaracion' | 'rectificacion' | 'resultado_estudio' | 'seguimiento'
                text,
                authorId: actor.id,
                authorName: actor.nombre,
                authorSpecialty: actor.specialty,
                authorMatricula: actor.matricula || null,
                isSuplencia: !isOwnRecord,
                suplenciaReason: !isOwnRecord ? cleanSuplenciaReason : null,
                originalAuthorId,
                createdAt: new Date().toISOString()
            };
            const nextAddenda = [...currentAddenda, newAddendum];

            const updated = await prisma.consultation.update({
                where: { id: existing.id },
                data: {
                    addendaJson: JSON.stringify(nextAddenda)
                }
            });

            await logVitacoreAudit({
                tenantId: auth.tenantId,
                session,
                action: !isOwnRecord ? 'consultation.suplencia_addendum' : 'consultation.add_addendum',
                entityType: 'consultation',
                entityId: existing.id,
                patientId: existing.patientId,
                details: {
                    addendumId: newAddendum.id,
                    type: newAddendum.type,
                    isSuplencia: !isOwnRecord,
                    suplenciaReason: !isOwnRecord ? cleanSuplenciaReason : null,
                    originalAuthorId
                },
                request
            });

            return NextResponse.json({
                success: true,
                addendum: newAddendum,
                consultation: hydrateConsultation(updated)
            });
        }

        // Branch 2: Closed consultation immutability guard
        if (existing.status === 'cerrada') {
            const incomingKeys = Object.keys(updatedData || {});
            const isOnlyBookmarkToggle = isOwnRecord && incomingKeys.length === 1 && incomingKeys[0] === 'isImportant';
            if (!isOnlyBookmarkToggle) {
                return NextResponse.json({
                    error: 'Una evolución clínica cerrada es inmutable y conserva sus registros originales. Para rectificar o ampliar información, registrá una adenda clínica.',
                    requiresAddendum: true
                }, { status: 409 });
            }

            const updated = await prisma.consultation.update({
                where: { id: existing.id },
                data: { isImportant: Boolean(updatedData.isImportant) }
            });
            return NextResponse.json({ success: true, consultation: hydrateConsultation(updated) });
        }

        // Branch 3: Draft edit with full immutable version snapshot (and optional closing) — preserves original author!
        const history = parseJson(existing.versionHistoryJson, []);
        history.push({
            version: existing.version,
            savedAt: new Date().toISOString(),
            editedBy: actor.id,
            editedByName: actor.nombre,
            editedByMatricula: actor.matricula || null,
            isSuplencia: !isOwnRecord,
            suplenciaReason: !isOwnRecord ? cleanSuplenciaReason : null,
            originalAuthorId,
            snapshot: {
                date: existing.date,
                reason: existing.reason,
                observations: existing.observations,
                prescription: existing.prescription,
                clinicalPlan: existing.clinicalPlan,
                specialty: existing.specialty,
                specialtyData: parseJson(existing.specialtyDataJson, null),
                vitals: parseJson(existing.vitalsJson, null),
                diagnoses: parseJson(existing.diagnosesJson, [])
            }
        });

        const shouldClose = action === 'close' || updatedData?.status === 'cerrada';
        const now = new Date();

        const updated = await prisma.consultation.update({
            where: { id: existing.id },
            data: {
                date: updatedData?.date ?? existing.date,
                reason: updatedData?.reason !== undefined ? String(updatedData.reason).trim() : existing.reason,
                observations: updatedData?.observations !== undefined ? String(updatedData.observations) : existing.observations,
                prescription: updatedData?.prescription !== undefined ? String(updatedData.prescription) : existing.prescription,
                clinicalPlan: updatedData?.clinicalPlan !== undefined ? String(updatedData.clinicalPlan) : existing.clinicalPlan,
                specialty: updatedData?.specialty !== undefined ? String(updatedData.specialty) : existing.specialty,
                specialtySchemaVersion: updatedData?.specialtySchemaVersion !== undefined ? String(updatedData.specialtySchemaVersion) : existing.specialtySchemaVersion,
                specialtyDataJson: updatedData?.specialtyData !== undefined ? JSON.stringify(updatedData.specialtyData) : existing.specialtyDataJson,
                vitalsJson: updatedData?.vitals !== undefined ? JSON.stringify(updatedData.vitals) : existing.vitalsJson,
                diagnosesJson: Array.isArray(updatedData?.diagnoses) ? JSON.stringify(updatedData.diagnoses) : existing.diagnosesJson,
                tagsJson: Array.isArray(updatedData?.tags) ? JSON.stringify(updatedData.tags) : existing.tagsJson,
                attachmentsJson: Array.isArray(updatedData?.attachments) ? JSON.stringify(updatedData.attachments) : existing.attachmentsJson,
                followUpDate: updatedData?.followUpDate !== undefined ? (updatedData.followUpDate || null) : existing.followUpDate,
                followUpNotes: updatedData?.followUpNotes !== undefined ? (updatedData.followUpNotes || null) : existing.followUpNotes,
                isImportant: updatedData?.isImportant !== undefined ? Boolean(updatedData.isImportant) : existing.isImportant,
                version: existing.version + 1,
                versionHistoryJson: JSON.stringify(history),
                status: shouldClose ? 'cerrada' : 'borrador',
                closedAt: shouldClose ? now : existing.closedAt,
                closedBy: shouldClose ? actor.id : existing.closedBy,
                closedByName: shouldClose ? actor.nombre : existing.closedByName,
                suplenciaBy: !isOwnRecord ? actor.id : existing.suplenciaBy,
                suplenciaReason: !isOwnRecord ? cleanSuplenciaReason : existing.suplenciaReason,
                aiAssisted: updatedData?.aiAssisted !== undefined ? Boolean(updatedData.aiAssisted) : existing.aiAssisted,
                aiApprovedBy: updatedData?.aiApproved === true ? actor.id : existing.aiApprovedBy,
                aiApprovedAt: updatedData?.aiApproved === true ? now : existing.aiApprovedAt
            }
        });

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: !isOwnRecord
                ? (shouldClose ? 'consultation.suplencia_close' : 'consultation.suplencia_edit')
                : (shouldClose ? 'consultation.close' : 'consultation.update_draft'),
            entityType: 'consultation',
            entityId: existing.id,
            patientId: existing.patientId,
            details: {
                version: updated.version,
                status: updated.status,
                isSuplencia: !isOwnRecord,
                suplenciaReason: !isOwnRecord ? cleanSuplenciaReason : null,
                originalAuthorId
            },
            request
        });

        return NextResponse.json({
            success: true,
            consultation: hydrateConsultation(updated)
        });
    } catch (error) {
        console.error('Error in /api/vitacore/consultations PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// DELETE: Logical annulment ONLY (NEVER physically deletes clinical records; enforces authorship + suplencia permission)
export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'clinical_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const patientId = searchParams.get('patientId');
        const consultationId = searchParams.get('consultationId');
        const rawReason = String(searchParams.get('reason') || '').trim();
        const isSuplenciaParam = searchParams.get('suplencia') === 'true';

        if (!consultationId) {
            return NextResponse.json({ error: 'consultationId es requerido' }, { status: 400 });
        }

        const existing = await prisma.consultation.findFirst({
            where: {
                id: String(consultationId),
                ...(patientId ? { patientId: String(patientId) } : {}),
                patient: { userId: auth.tenantId }
            }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Consulta no encontrada en esta organización' }, { status: 404 });
        }

        const actorRes = await resolveVerifiedClinicalActor(session, auth.tenantId);
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const actor = actorRes.actor;

        const originalAuthorId = existing.authorUserId || existing.professionalId || null;
        const isOwnRecord = !originalAuthorId || String(actor.id) === String(originalAuthorId);

        if (!isOwnRecord) {
            if (!actor.canCoverOtherProfessionals) {
                return NextResponse.json({
                    error: 'No podés anular una evolución clínica perteneciente a otro profesional sin habilitación específica de suplencia.'
                }, { status: 403 });
            }
            if (!isSuplenciaParam || rawReason.length < 5) {
                return NextResponse.json({
                    error: 'Anular una evolución de otro profesional requiere confirmación explícita de suplencia (suplencia=true) y motivo auditable (mínimo 5 caracteres).'
                }, { status: 403 });
            }
        }

        const reason = rawReason || 'Registro anulado por el autor';

        const annulled = await prisma.consultation.update({
            where: { id: existing.id },
            data: {
                status: 'anulada',
                isError: true,
                annulledAt: new Date(),
                annulledBy: actor.id,
                annulledReason: reason.slice(0, 300),
                ...(!isOwnRecord ? { suplenciaBy: actor.id, suplenciaReason: reason.slice(0, 300) } : {})
            }
        });

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: !isOwnRecord ? 'consultation.suplencia_annul' : 'consultation.annul',
            entityType: 'consultation',
            entityId: existing.id,
            patientId: existing.patientId,
            details: {
                reason: annulled.annulledReason,
                preservationMode: 'logical_annulment',
                isSuplencia: !isOwnRecord,
                originalAuthorId
            },
            request
        });

        return NextResponse.json({
            success: true,
            annulled: true,
            consultation: hydrateConsultation(annulled),
            message: 'Evolución marcada como anulada conservando su registro original para trazabilidad clínica.'
        });
    } catch (error) {
        console.error('Error in /api/vitacore/consultations DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
