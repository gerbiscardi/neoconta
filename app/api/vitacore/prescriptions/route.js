import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { signValidationToken } from '@/lib/publicTokens';
import { authorizeVitacoreAccess, resolveVerifiedClinicalActor } from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

function parseJson(str, fallback = []) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function hydratePrescription(tenantId, rx) {
    if (!rx) return null;
    return {
        ...rx,
        medications: parseJson(rx.medicationsJson, []),
        validateToken: signValidationToken(tenantId, rx.id, 'prescription'),
        regulatoryNotice: rx.regulatoryStatus === 'interno_no_homologado'
            ? 'Documento clínico interno emitido por Vitacore. La firma digitalizada, el hash SHA-256 y el código QR verifican integridad interna de emisión y NO equivalen automáticamente a una receta electrónica homologada ante el Ministerio de Salud / REFEPS.'
            : null
    };
}

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'clinical_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const tenantId = auth.tenantId;
        const patientId = searchParams.get('patientId');
        const prescriptionId = searchParams.get('prescriptionId');

        if (prescriptionId) {
            const found = await prisma.prescription.findFirst({
                where: { id: String(prescriptionId), userId: tenantId }
            });
            if (!found) {
                return NextResponse.json({ error: 'Receta no encontrada' }, { status: 404 });
            }
            return NextResponse.json({
                success: true,
                prescription: hydratePrescription(tenantId, found)
            });
        }

        const prescriptions = await prisma.prescription.findMany({
            where: {
                userId: tenantId,
                ...(patientId ? { patientId: String(patientId) } : {})
            },
            orderBy: { createdAt: 'desc' }
        });

        return NextResponse.json({
            success: true,
            prescriptions: prescriptions.map(p => hydratePrescription(tenantId, p))
        });
    } catch (error) {
        console.error('Error in /api/vitacore/prescriptions GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, prescription } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'prescribe');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!prescription || !prescription.patientId || !Array.isArray(prescription.medications) || prescription.medications.length === 0) {
            return NextResponse.json({ error: 'Faltan datos obligatorios para emitir la indicación/receta' }, { status: 400 });
        }

        // Authoritative patient verification scoped strictly to tenant
        const patient = await prisma.patient.findFirst({
            where: { id: String(prescription.patientId), userId: tenantId }
        });
        if (!patient) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        // Strict server-side prescriber identity + mandatory matricula verification
        const actorRes = await resolveVerifiedClinicalActor(session, tenantId, {
            requestedProfessionalId: prescription.professionalId || null,
            requirePrescribe: true,
            requireMatricula: true
        });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const actor = actorRes.actor;

        const cleanMedications = prescription.medications
            .filter(m => m && String(m.name || '').trim())
            .map(m => ({
                name: String(m.name).trim(),
                dosage: String(m.dosage || '').trim(),
                quantity: String(m.quantity || '1').trim(),
                instructions: String(m.instructions || '').trim()
            }));

        if (cleanMedications.length === 0) {
            return NextResponse.json({ error: 'Debe especificar al menos un medicamento válido' }, { status: 400 });
        }

        const prescriptionId = 'rec_' + crypto.randomBytes(6).toString('hex');
        const issuedAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

        const rawPayload = `${prescriptionId}|${tenantId}|${patient.id}|${patient.dni}|${actor.id}|${actor.matricula}|${JSON.stringify(cleanMedications)}|${issuedAt}`;
        const sha256Hash = crypto.createHash('sha256').update(rawPayload).digest('hex');

        const prescriptionText = cleanMedications
            .map(m => `${m.name}${m.dosage ? ` (${m.dosage})` : ''}${m.quantity ? ` x${m.quantity}` : ''}`)
            .join('; ');

        const created = await prisma.prescription.create({
            data: {
                id: prescriptionId,
                userId: tenantId,
                patientId: patient.id,
                consultationId: prescription.consultationId ? String(prescription.consultationId) : null,
                hash: sha256Hash,
                patientName: patient.name,
                patientDni: patient.dni,
                patientSocialSecurity: patient.obraSocial || '',
                patientAffiliateNumber: patient.affiliateNumber || '',
                date: issuedAt.slice(0, 10),
                diagnosis: prescription.diagnosis ? String(prescription.diagnosis).trim() : null,
                prescriptionText,
                medicationsJson: JSON.stringify(cleanMedications),
                observations: prescription.observations ? String(prescription.observations).trim() : null,
                professionalId: actor.id,
                professionalName: actor.nombre,
                professionalSpecialty: actor.specialty,
                professionalMatricula: actor.matricula || null,
                professionalCuit: actor.cuit || null,
                authorUserId: actor.id,
                documentCategory: 'documento_clinico_interno',
                regulatoryStatus: 'interno_no_homologado',
                useDigitalSignature: prescription.useDigitalSignature === true && Boolean(actor.signatureUrl || prescription.signatureUrl),
                signatureUrl: prescription.useDigitalSignature === true ? (actor.signatureUrl || null) : null,
                issuedAt,
                expiresAt,
                status: 'activa'
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'prescription.issue',
            entityType: 'prescription',
            entityId: created.id,
            patientId: patient.id,
            details: {
                hash: sha256Hash,
                medicationsCount: cleanMedications.length,
                documentCategory: created.documentCategory,
                regulatoryStatus: created.regulatoryStatus,
                professionalMatricula: actor.matricula || null
            },
            request
        });

        return NextResponse.json({
            success: true,
            prescription: hydratePrescription(tenantId, created)
        }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/prescriptions POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'prescribe');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;
        const prescriptionId = searchParams.get('prescriptionId');
        const reason = searchParams.get('reason') || 'Anulación solicitada por profesional';

        if (!prescriptionId) {
            return NextResponse.json({ error: 'prescriptionId es requerido' }, { status: 400 });
        }

        const existing = await prisma.prescription.findFirst({
            where: { id: String(prescriptionId), userId: tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Receta no encontrada' }, { status: 404 });
        }

        const actorRes = await resolveVerifiedClinicalActor(session, tenantId, { requirePrescribe: true });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const originalAuthor = existing.authorUserId || existing.professionalId;
        if (originalAuthor && String(actorRes.actor.id) !== String(originalAuthor)) {
            if (!actorRes.actor.canCoverOtherProfessionals || String(searchParams.get('reason') || '').trim().length < 5) {
                return NextResponse.json({
                    error: 'Solo el profesional emisor o un profesional habilitado para suplencia (con motivo explícito) puede anular este documento.'
                }, { status: 403 });
            }
        }

        await prisma.prescription.update({
            where: { id: existing.id },
            data: {
                status: 'anulada',
                annulledAt: new Date(),
                annulledBy: session.id,
                annulledReason: String(reason).slice(0, 250)
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'prescription.annul',
            entityType: 'prescription',
            entityId: existing.id,
            patientId: existing.patientId,
            details: { reason },
            request
        });

        return NextResponse.json({ success: true, message: 'Documento clínico anulado exitosamente' });
    } catch (error) {
        console.error('Error in /api/vitacore/prescriptions DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
