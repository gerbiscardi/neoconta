import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { computeAvailableSlots, timeToMinutes } from '@/lib/vitacore/scheduleEngine';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

// GET: Retrieve schedule rules, exceptions, or computed slot availability
export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'agenda_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const tenantId = auth.tenantId;
        const mode = searchParams.get('mode') || 'config';
        const professionalId = searchParams.get('professionalId') || null;
        const date = searchParams.get('date') || null;
        const locationId = searchParams.get('locationId') || null;
        const resourceId = searchParams.get('resourceId') || null;
        const duration = searchParams.get('durationMinutes') ? parseInt(searchParams.get('durationMinutes'), 10) : null;

        if (mode === 'availability') {
            if (!date) {
                return NextResponse.json({ error: 'date (YYYY-MM-DD) es requerido para consultar disponibilidad' }, { status: 400 });
            }
            const availability = await computeAvailableSlots({
                tenantId,
                date,
                professionalId,
                locationId,
                resourceId,
                durationMinutes: duration
            });
            return NextResponse.json({ success: true, availability });
        }

        const [rules, exceptions] = await Promise.all([
            prisma.vitacoreScheduleRule.findMany({
                where: {
                    userId: tenantId,
                    ...(professionalId ? { professionalId: String(professionalId) } : {})
                },
                orderBy: [{ professionalId: 'asc' }, { dayOfWeek: 'asc' }, { startTime: 'asc' }]
            }),
            prisma.vitacoreScheduleException.findMany({
                where: {
                    userId: tenantId,
                    ...(professionalId ? { OR: [{ professionalId: String(professionalId) }, { professionalId: null }] } : {}),
                    ...(date ? { date: String(date) } : {})
                },
                orderBy: { date: 'asc' }
            })
        ]);

        return NextResponse.json({
            success: true,
            rules: rules.map(r => ({
                ...r,
                serviceTypes: r.serviceTypesJson ? JSON.parse(r.serviceTypesJson) : []
            })),
            exceptions
        });
    } catch (error) {
        console.error('Error in /api/vitacore/schedules GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Create a schedule rule OR a schedule exception (holiday, absence, override, resource block)
export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, kind, rule, exception } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'schedule_config');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (kind === 'exception' || exception) {
            const ex = exception || body;
            const validTypes = ['feriado', 'ausencia', 'cambio_horario', 'bloqueo_recurso'];
            if (!ex.date || !validTypes.includes(ex.type)) {
                return NextResponse.json({ error: 'date y type válido (feriado, ausencia, cambio_horario, bloqueo_recurso) son requeridos' }, { status: 400 });
            }
            if (ex.startTime && timeToMinutes(ex.startTime) === null) {
                return NextResponse.json({ error: 'startTime inválido (use HH:MM)' }, { status: 400 });
            }
            if (ex.endTime && timeToMinutes(ex.endTime) === null) {
                return NextResponse.json({ error: 'endTime inválido (use HH:MM)' }, { status: 400 });
            }

            const created = await prisma.vitacoreScheduleException.create({
                data: {
                    userId: tenantId,
                    professionalId: ex.professionalId ? String(ex.professionalId) : null,
                    locationId: ex.locationId ? String(ex.locationId) : null,
                    date: String(ex.date),
                    type: ex.type,
                    startTime: ex.startTime || null,
                    endTime: ex.endTime || null,
                    resourceId: ex.resourceId ? String(ex.resourceId) : null,
                    reason: ex.reason ? String(ex.reason).trim() : null,
                    createdBy: session.id
                }
            });

            await logVitacoreAudit({
                tenantId,
                session,
                action: 'schedule.exception_create',
                entityType: 'schedule_exception',
                entityId: created.id,
                details: { date: created.date, type: created.type, professionalId: created.professionalId },
                request
            });

            return NextResponse.json({ success: true, exception: created }, { status: 201 });
        }

        const r = rule || body;
        const dow = parseInt(r.dayOfWeek, 10);
        const startMin = timeToMinutes(r.startTime);
        const endMin = timeToMinutes(r.endTime);

        if (!r.professionalId || Number.isNaN(dow) || dow < 0 || dow > 6 || startMin === null || endMin === null || startMin >= endMin) {
            return NextResponse.json({
                error: 'professionalId, dayOfWeek (0-6), startTime y endTime válidos (start < end) son requeridos'
            }, { status: 400 });
        }

        const created = await prisma.vitacoreScheduleRule.create({
            data: {
                userId: tenantId,
                professionalId: String(r.professionalId),
                locationId: String(r.locationId || 'sede_principal'),
                locationName: String(r.locationName || 'Sede Principal'),
                dayOfWeek: dow,
                startTime: String(r.startTime),
                endTime: String(r.endTime),
                slotDurationMinutes: Math.max(5, Math.min(240, parseInt(r.slotDurationMinutes || '30', 10))),
                serviceTypesJson: Array.isArray(r.serviceTypes) ? JSON.stringify(r.serviceTypes) : null,
                resourceId: r.resourceId ? String(r.resourceId) : null,
                resourceName: r.resourceName ? String(r.resourceName) : null,
                active: r.active !== false
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'schedule.rule_create',
            entityType: 'schedule_rule',
            entityId: created.id,
            details: { professionalId: created.professionalId, dayOfWeek: dow, range: `${created.startTime}-${created.endTime}` },
            request
        });

        return NextResponse.json({ success: true, rule: created }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/schedules POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// DELETE: Remove a schedule rule or exception
export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'schedule_config');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;
        const kind = searchParams.get('kind') || 'rule';
        const id = searchParams.get('id');

        if (!id) {
            return NextResponse.json({ error: 'id es requerido' }, { status: 400 });
        }

        if (kind === 'exception') {
            const deleted = await prisma.vitacoreScheduleException.deleteMany({
                where: { id: String(id), userId: tenantId }
            });
            if (deleted.count === 0) return NextResponse.json({ error: 'Excepción no encontrada' }, { status: 404 });
            return NextResponse.json({ success: true, message: 'Excepción eliminada' });
        }

        const deleted = await prisma.vitacoreScheduleRule.deleteMany({
            where: { id: String(id), userId: tenantId }
        });
        if (deleted.count === 0) return NextResponse.json({ error: 'Regla horaria no encontrada' }, { status: 404 });
        return NextResponse.json({ success: true, message: 'Regla horaria eliminada' });
    } catch (error) {
        console.error('Error in /api/vitacore/schedules DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
