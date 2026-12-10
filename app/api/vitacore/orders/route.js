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

function hydrateOrder(tenantId, ord) {
    if (!ord) return null;
    return {
        ...ord,
        studies: parseJson(ord.studiesJson, []),
        validateToken: signValidationToken(tenantId, ord.id, 'order'),
        regulatoryNotice: ord.regulatoryStatus === 'interno_no_homologado'
            ? 'Orden clínica interna emitida por Vitacore. La firma digitalizada, hash SHA-256 y QR acreditan emisión interna en el consultorio y NO equivalen automáticamente a una orden homologada en redes externas.'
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
        const orderId = searchParams.get('orderId');

        if (orderId) {
            const found = await prisma.medicalOrder.findFirst({
                where: { id: String(orderId), userId: tenantId }
            });
            if (!found) {
                return NextResponse.json({ error: 'Orden no encontrada' }, { status: 404 });
            }
            return NextResponse.json({ success: true, order: hydrateOrder(tenantId, found) });
        }

        const orders = await prisma.medicalOrder.findMany({
            where: {
                userId: tenantId,
                ...(patientId ? { patientId: String(patientId) } : {})
            },
            orderBy: { createdAt: 'desc' }
        });

        return NextResponse.json({
            success: true,
            orders: orders.map(o => hydrateOrder(tenantId, o))
        });
    } catch (error) {
        console.error('Error in /api/vitacore/orders GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, order } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'order_studies');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!order || !order.patientId || !Array.isArray(order.studies) || order.studies.length === 0) {
            return NextResponse.json({ error: 'Faltan datos obligatorios para emitir la orden médica' }, { status: 400 });
        }

        const patient = await prisma.patient.findFirst({
            where: { id: String(order.patientId), userId: tenantId }
        });
        if (!patient) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        const actorRes = await resolveVerifiedClinicalActor(session, tenantId, {
            requestedProfessionalId: order.professionalId || null,
            requireOrderStudies: true,
            requireMatricula: true
        });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const actor = actorRes.actor;

        const cleanStudies = order.studies
            .filter(s => s && String(s.name || '').trim())
            .map(s => ({
                name: String(s.name).trim(),
                loincCode: String(s.loincCode || '').trim(),
                clinicalNotes: String(s.clinicalNotes || '').trim()
            }));

        if (cleanStudies.length === 0) {
            return NextResponse.json({ error: 'Debe especificar al menos un estudio válido' }, { status: 400 });
        }

        const orderId = 'ord_' + crypto.randomBytes(6).toString('hex');
        const issuedAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();

        const rawPayload = `${orderId}|${tenantId}|${patient.id}|${patient.dni}|${actor.id}|${actor.matricula}|${JSON.stringify(cleanStudies)}|${issuedAt}`;
        const sha256Hash = crypto.createHash('sha256').update(rawPayload).digest('hex');

        const created = await prisma.medicalOrder.create({
            data: {
                id: orderId,
                userId: tenantId,
                patientId: patient.id,
                consultationId: order.consultationId ? String(order.consultationId) : null,
                hash: sha256Hash,
                patientName: patient.name,
                patientDni: patient.dni,
                patientSocialSecurity: patient.obraSocial || '',
                patientAffiliateNumber: patient.affiliateNumber || '',
                date: issuedAt.slice(0, 10),
                category: String(order.category || 'Laboratorio / Análisis Clínicos').trim(),
                presumptiveDiagnosis: order.presumptiveDiagnosis ? String(order.presumptiveDiagnosis).trim() : null,
                loincCode: cleanStudies[0]?.loincCode || null,
                loincName: cleanStudies[0]?.name || null,
                studiesJson: JSON.stringify(cleanStudies),
                clinicalSummary: order.clinicalSummary ? String(order.clinicalSummary).trim() : null,
                notes: order.clinicalSummary ? String(order.clinicalSummary).trim() : null,
                professionalId: actor.id,
                professionalName: actor.nombre,
                professionalSpecialty: actor.specialty,
                professionalMatricula: actor.matricula || null,
                professionalCuit: actor.cuit || null,
                authorUserId: actor.id,
                documentCategory: 'documento_clinico_interno',
                regulatoryStatus: 'interno_no_homologado',
                useDigitalSignature: order.useDigitalSignature === true && Boolean(actor.signatureUrl || order.signatureUrl),
                signatureUrl: order.useDigitalSignature === true ? (actor.signatureUrl || null) : null,
                issuedAt,
                expiresAt,
                status: 'emitida'
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'medical_order.issue',
            entityType: 'medical_order',
            entityId: created.id,
            patientId: patient.id,
            details: {
                hash: sha256Hash,
                studiesCount: cleanStudies.length,
                category: created.category,
                documentCategory: created.documentCategory
            },
            request
        });

        return NextResponse.json({
            success: true,
            order: hydrateOrder(tenantId, created)
        }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/orders POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'order_studies');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;
        const orderId = searchParams.get('orderId');
        const reason = searchParams.get('reason') || 'Anulación solicitada por profesional';

        if (!orderId) {
            return NextResponse.json({ error: 'orderId es requerido' }, { status: 400 });
        }

        const existing = await prisma.medicalOrder.findFirst({
            where: { id: String(orderId), userId: tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Orden no encontrada' }, { status: 404 });
        }

        const actorRes = await resolveVerifiedClinicalActor(session, tenantId, { requireOrderStudies: true });
        if (!actorRes.ok) {
            return NextResponse.json({ error: actorRes.error }, { status: actorRes.status });
        }
        const originalAuthor = existing.authorUserId || existing.professionalId;
        if (originalAuthor && String(actorRes.actor.id) !== String(originalAuthor)) {
            if (!actorRes.actor.canCoverOtherProfessionals || String(searchParams.get('reason') || '').trim().length < 5) {
                return NextResponse.json({
                    error: 'Solo el profesional emisor o un profesional habilitado para suplencia (con motivo explícito) puede anular esta orden.'
                }, { status: 403 });
            }
        }

        await prisma.medicalOrder.update({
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
            action: 'medical_order.annul',
            entityType: 'medical_order',
            entityId: existing.id,
            patientId: existing.patientId,
            details: { reason },
            request
        });

        return NextResponse.json({ success: true, message: 'Orden anulada exitosamente' });
    } catch (error) {
        console.error('Error in /api/vitacore/orders DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
