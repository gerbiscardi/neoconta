import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { roundMoney } from '@/lib/vitacore/billingEngine';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

function hydrateService(s) {
    return {
        ...s,
        coverageRules: s.coverageRulesJson ? (() => { try { return JSON.parse(s.coverageRulesJson); } catch { return []; } })() : []
    };
}

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'agenda_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const includeInactive = searchParams.get('includeInactive') === 'true';
        const specialty = searchParams.get('specialty');

        const services = await prisma.vitacoreServiceCatalog.findMany({
            where: {
                userId: auth.tenantId,
                ...(includeInactive ? {} : { active: true }),
                ...(specialty ? { specialty } : {})
            },
            orderBy: [{ specialty: 'asc' }, { name: 'asc' }]
        });

        return NextResponse.json({
            success: true,
            services: services.map(hydrateService)
        });
    } catch (error) {
        console.error('Error in /api/vitacore/services GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, service } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'billing_catalog_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        if (!service || !String(service.name || '').trim()) {
            return NextResponse.json({ error: 'El nombre de la prestación es requerido' }, { status: 400 });
        }

        const code = String(service.code || `PR-${Date.now().toString(36).toUpperCase().slice(-5)}`).trim();
        const basePrice = Math.max(0, roundMoney(service.basePrice || 0));
        const durationMinutes = Math.max(5, Math.min(240, Number(service.durationMinutes) || 30));

        const created = await prisma.vitacoreServiceCatalog.create({
            data: {
                userId: auth.tenantId,
                code,
                name: String(service.name).trim(),
                specialty: String(service.specialty || 'medicina_general').trim(),
                durationMinutes,
                basePrice,
                coverageRulesJson: Array.isArray(service.coverageRules) ? JSON.stringify(service.coverageRules) : JSON.stringify([]),
                active: service.active !== false
            }
        });

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: 'service_catalog.create',
            entityType: 'service_catalog',
            entityId: created.id,
            details: { code, name: created.name, basePrice },
            request
        });

        return NextResponse.json({ success: true, service: hydrateService(created) }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/services POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, serviceId, updatedData } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'billing_catalog_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        if (!serviceId || !updatedData) {
            return NextResponse.json({ error: 'serviceId y updatedData son requeridos' }, { status: 400 });
        }

        const existing = await prisma.vitacoreServiceCatalog.findFirst({
            where: { id: String(serviceId), userId: auth.tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Prestación no encontrada' }, { status: 404 });
        }

        const updated = await prisma.vitacoreServiceCatalog.update({
            where: { id: existing.id },
            data: {
                ...(updatedData.code !== undefined && { code: String(updatedData.code).trim() }),
                ...(updatedData.name !== undefined && { name: String(updatedData.name).trim() }),
                ...(updatedData.specialty !== undefined && { specialty: String(updatedData.specialty).trim() }),
                ...(updatedData.durationMinutes !== undefined && { durationMinutes: Math.max(5, Math.min(240, Number(updatedData.durationMinutes) || 30)) }),
                ...(updatedData.basePrice !== undefined && { basePrice: Math.max(0, roundMoney(updatedData.basePrice)) }),
                ...(Array.isArray(updatedData.coverageRules) && { coverageRulesJson: JSON.stringify(updatedData.coverageRules) }),
                ...(updatedData.active !== undefined && { active: Boolean(updatedData.active) })
            }
        });

        return NextResponse.json({ success: true, service: hydrateService(updated) });
    } catch (error) {
        console.error('Error in /api/vitacore/services PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'billing_catalog_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const serviceId = searchParams.get('serviceId');
        if (!serviceId) return NextResponse.json({ error: 'serviceId es requerido' }, { status: 400 });

        const existing = await prisma.vitacoreServiceCatalog.findFirst({
            where: { id: String(serviceId), userId: auth.tenantId }
        });
        if (!existing) return NextResponse.json({ error: 'Prestación no encontrada' }, { status: 404 });

        // Soft deactivate to preserve historical billing references
        await prisma.vitacoreServiceCatalog.update({
            where: { id: existing.id },
            data: { active: false }
        });

        return NextResponse.json({ success: true, message: 'Prestación desactivada conservando historial' });
    } catch (error) {
        console.error('Error in /api/vitacore/services DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
