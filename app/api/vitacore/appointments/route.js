import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { signAppointmentToken } from '@/lib/publicTokens';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import {
    VALID_APPOINTMENT_STATUSES,
    canTransitionAppointmentStatus,
    computeEndTime,
    detectAppointmentConflicts
} from '@/lib/vitacore/scheduleEngine';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

function parseJson(str, fallback = []) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function hydrateAppointment(tenantId, app) {
    if (!app) return null;
    const nowMs = Date.now();
    const waitMinutes = app.status === 'en_espera' && app.arrivedAt
        ? Math.max(0, Math.round((nowMs - new Date(app.arrivedAt).getTime()) / 60000))
        : null;

    return {
        ...app,
        statusHistory: parseJson(app.statusHistoryJson, []),
        rescheduleHistory: parseJson(app.rescheduleHistoryJson, []),
        waitMinutes,
        confirmToken: signAppointmentToken(tenantId, app.id)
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

        const userId = auth.tenantId;
        const date = searchParams.get('date');
        const dateFrom = searchParams.get('dateFrom');
        const dateTo = searchParams.get('dateTo');
        const professionalId = searchParams.get('professionalId');
        const patientId = searchParams.get('patientId');
        const status = searchParams.get('status');
        const locationId = searchParams.get('locationId');
        const waitingRoomOnly = searchParams.get('waitingRoom') === 'true';
        const search = (searchParams.get('search') || '').trim();
        const pageParam = searchParams.get('page');
        const limitParam = searchParams.get('limit');

        const dateClause = date
            ? { date }
            : (dateFrom || dateTo
                ? {
                    date: {
                        ...(dateFrom ? { gte: dateFrom } : {}),
                        ...(dateTo ? { lte: dateTo } : {})
                    }
                }
                : {});

        const where = {
            userId,
            ...dateClause,
            ...(professionalId ? { professionalId } : {}),
            ...(patientId ? { patientId } : {}),
            ...(locationId ? { locationId } : {}),
            ...(waitingRoomOnly ? { status: { in: ['en_espera', 'en_atencion'] } } : (status ? { status } : {})),
            ...(search ? {
                OR: [
                    { patientName: { contains: search } },
                    { patientPhone: { contains: search } },
                    { reason: { contains: search } },
                    { consultationType: { contains: search } },
                    { serviceName: { contains: search } }
                ]
            } : {})
        };

        const orderBy = waitingRoomOnly
            ? [{ arrivedAt: 'asc' }, { time: 'asc' }]
            : [{ date: 'asc' }, { time: 'asc' }];

        if (pageParam || limitParam) {
            const page = Math.max(1, parseInt(pageParam || '1', 10));
            const limit = Math.min(100, Math.max(1, parseInt(limitParam || '20', 10)));
            const skip = (page - 1) * limit;

            const [total, appointments] = await Promise.all([
                prisma.appointment.count({ where }),
                prisma.appointment.findMany({ where, orderBy, skip, take: limit })
            ]);

            return NextResponse.json({
                success: true,
                appointments: appointments.map(a => hydrateAppointment(userId, a)),
                total,
                totalPages: Math.ceil(total / limit) || 1,
                page,
                limit
            });
        }

        const appointments = await prisma.appointment.findMany({ where, orderBy });

        return NextResponse.json({
            success: true,
            appointments: appointments.map(a => hydrateAppointment(userId, a)),
            total: appointments.length,
            totalPages: 1,
            page: 1,
            limit: appointments.length
        });
    } catch (error) {
        console.error('Error in /api/vitacore/appointments GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, appointment } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'agenda_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!appointment || !String(appointment.patientName || '').trim() || !appointment.date || !appointment.time) {
            return NextResponse.json({ error: 'Faltan campos obligatorios (paciente, fecha, hora)' }, { status: 400 });
        }

        // Resolve duration from service catalog if serviceId provided
        let durationMinutes = Number(appointment.durationMinutes) || 30;
        let resolvedServiceName = appointment.serviceName || appointment.consultationType || 'Consulta General';
        let resolvedSpecialty = appointment.specialty || appointment.professionalSpecialty || '';

        if (appointment.serviceId) {
            const svc = await prisma.vitacoreServiceCatalog.findFirst({
                where: { id: String(appointment.serviceId), userId: tenantId }
            });
            if (svc) {
                durationMinutes = Number(appointment.durationMinutes) || svc.durationMinutes || 30;
                resolvedServiceName = svc.name;
                resolvedSpecialty = resolvedSpecialty || svc.specialty;
            }
        }

        // Resolve professional authoritative info if professionalId supplied
        let profId = appointment.professionalId ? String(appointment.professionalId) : null;
        let profName = appointment.professionalName || 'Director Clínico';
        let profSpec = appointment.professionalSpecialty || resolvedSpecialty || '';

        if (profId) {
            const profProfile = await prisma.vitacoreProfessionalProfile.findFirst({
                where: { userId: tenantId, OR: [{ accountId: profId }, { id: profId }] }
            });
            if (profProfile) {
                profId = profProfile.accountId;
                profName = profProfile.nombre;
                profSpec = profProfile.specialty || profSpec;
            }
        }

        // Validate schedule conflicts (overlaps, holidays, absences, shared resources)
        const conflictCheck = await detectAppointmentConflicts({
            tenantId,
            date: String(appointment.date),
            time: String(appointment.time),
            durationMinutes,
            professionalId: profId,
            resourceId: appointment.resourceId || null,
            ignoreScheduleRules: appointment.ignoreScheduleRules === true
        });

        if (conflictCheck.conflict) {
            return NextResponse.json({
                error: conflictCheck.message,
                conflictCode: conflictCheck.code,
                conflictingAppointmentId: conflictCheck.conflictingAppointmentId || null
            }, { status: 409 });
        }

        const initialStatus = VALID_APPOINTMENT_STATUSES.includes(appointment.status)
            ? appointment.status
            : 'reservado';

        const nowIso = new Date().toISOString();
        const initialHistory = [{
            from: null,
            to: initialStatus,
            changedAt: nowIso,
            actorId: session.id,
            actorName: session.nombre,
            actorRole: session.role,
            reason: 'Alta de turno'
        }];

        const newAppointment = await prisma.appointment.create({
            data: {
                userId: tenantId,
                patientId: appointment.patientId || null,
                patientName: String(appointment.patientName).trim(),
                patientPhone: String(appointment.patientPhone || appointment.patientDni || ''),
                professionalId: profId,
                professionalName: profName,
                professionalSpecialty: profSpec,
                date: String(appointment.date),
                time: String(appointment.time),
                durationMinutes,
                endTime: conflictCheck.endTime || computeEndTime(appointment.time, durationMinutes),
                consultationType: appointment.consultationType || resolvedServiceName,
                specialty: resolvedSpecialty || null,
                serviceId: appointment.serviceId || null,
                serviceName: resolvedServiceName,
                locationId: appointment.locationId || 'sede_principal',
                locationName: appointment.locationName || 'Sede Principal',
                resourceId: appointment.resourceId || null,
                resourceName: appointment.resourceName || null,
                reason: appointment.reason || '',
                status: initialStatus,
                statusHistoryJson: JSON.stringify(initialHistory),
                rescheduleHistoryJson: JSON.stringify([]),
                reminderStatus: 'sin_enviar',
                arrivedAt: initialStatus === 'en_espera' ? new Date() : null,
                notes: appointment.notes || null,
                createdBy: session.id,
                updatedBy: session.id
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'appointment.create',
            entityType: 'appointment',
            entityId: newAppointment.id,
            patientId: newAppointment.patientId,
            details: { date: newAppointment.date, time: newAppointment.time, durationMinutes, professionalId: profId },
            request
        });

        return NextResponse.json({
            success: true,
            appointment: hydrateAppointment(tenantId, newAppointment)
        }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/appointments POST:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId: requestedUserId, appointmentId, updatedData, action, reason } = body || {};

        const auth = authorizeVitacoreAccess(session, requestedUserId, 'agenda_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!appointmentId) {
            return NextResponse.json({ error: 'appointmentId es requerido' }, { status: 400 });
        }

        const existing = await prisma.appointment.findFirst({
            where: { id: String(appointmentId), userId: tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Turno no encontrado en esta organización' }, { status: 404 });
        }

        const now = new Date();
        const nowIso = now.toISOString();
        const statusHistory = parseJson(existing.statusHistoryJson, []);
        const rescheduleHistory = parseJson(existing.rescheduleHistoryJson, []);

        // Action 1: Record manual WhatsApp reminder link generation (HONEST: never claims delivered!)
        if (action === 'record_reminder_link') {
            const updated = await prisma.appointment.update({
                where: { id: existing.id },
                data: {
                    reminderStatus: 'enlace_generado',
                    reminderChannel: 'whatsapp_link_manual',
                    reminderLastActionAt: now,
                    updatedBy: session.id
                }
            });
            await logVitacoreAudit({
                tenantId,
                session,
                action: 'appointment.reminder_link_generated',
                entityType: 'appointment',
                entityId: existing.id,
                patientId: existing.patientId,
                details: { channel: 'whatsapp_link_manual', deliveryVerified: false },
                request
            });
            return NextResponse.json({
                success: true,
                deliveryVerified: false,
                notice: 'Se generó el enlace de WhatsApp. La entrega efectiva al paciente no puede confirmarse sin integración oficial de WhatsApp Business API.',
                appointment: hydrateAppointment(tenantId, updated)
            });
        }

        const data = updatedData || {};

        // Action 2: Reschedule preserving full history & checking new slot conflicts
        const isReschedule =
            action === 'reschedule' ||
            (data.date !== undefined && data.date !== existing.date) ||
            (data.time !== undefined && data.time !== existing.time) ||
            (data.durationMinutes !== undefined && Number(data.durationMinutes) !== existing.durationMinutes);

        let nextDate = existing.date;
        let nextTime = existing.time;
        let nextDuration = existing.durationMinutes || 30;
        let nextEndTime = existing.endTime || computeEndTime(existing.time, nextDuration);
        let nextProfId = data.professionalId !== undefined ? (data.professionalId || null) : existing.professionalId;
        let nextResourceId = data.resourceId !== undefined ? (data.resourceId || null) : existing.resourceId;

        if (isReschedule) {
            if (existing.status === 'atendido') {
                return NextResponse.json({ error: 'No se puede reprogramar un turno ya atendido.' }, { status: 409 });
            }
            nextDate = String(data.date ?? existing.date);
            nextTime = String(data.time ?? existing.time);
            nextDuration = Number(data.durationMinutes ?? existing.durationMinutes) || 30;

            const conflictCheck = await detectAppointmentConflicts({
                tenantId,
                date: nextDate,
                time: nextTime,
                durationMinutes: nextDuration,
                professionalId: nextProfId,
                resourceId: nextResourceId,
                excludeAppointmentId: existing.id,
                ignoreScheduleRules: data.ignoreScheduleRules === true
            });
            if (conflictCheck.conflict) {
                return NextResponse.json({
                    error: conflictCheck.message,
                    conflictCode: conflictCheck.code,
                    conflictingAppointmentId: conflictCheck.conflictingAppointmentId || null
                }, { status: 409 });
            }

            nextEndTime = conflictCheck.endTime || computeEndTime(nextTime, nextDuration);
            rescheduleHistory.push({
                fromDate: existing.date,
                fromTime: existing.time,
                toDate: nextDate,
                toTime: nextTime,
                fromDuration: existing.durationMinutes || 30,
                toDuration: nextDuration,
                reason: String(reason || data.rescheduleReason || 'Reprogramación solicitada'),
                actorId: session.id,
                actorName: session.nombre,
                actorRole: session.role,
                rescheduledAt: nowIso
            });
        }

        // Action 3: Validate status transitions and record actor + timestamp
        let nextStatus = existing.status;
        let arrivedAt = existing.arrivedAt;
        let startedAt = existing.startedAt;
        let finishedAt = existing.finishedAt;
        let cancelledAt = existing.cancelledAt;
        let cancelledReason = existing.cancelledReason;

        if (data.status !== undefined && data.status !== existing.status) {
            const targetStatus = String(data.status);
            // Rescheduling a cancelled/absent appointment resets it cleanly to 'reservado'
            const allowedViaReschedule = isReschedule && ['cancelado', 'ausente'].includes(existing.status) && targetStatus === 'reservado';

            if (!allowedViaReschedule && !canTransitionAppointmentStatus(existing.status, targetStatus)) {
                return NextResponse.json({
                    error: `Transición de estado inválida: no se puede pasar de "${existing.status}" a "${targetStatus}".`,
                    currentStatus: existing.status,
                    requestedStatus: targetStatus
                }, { status: 409 });
            }

            nextStatus = targetStatus;
            if (targetStatus === 'en_espera' && !arrivedAt) arrivedAt = now;
            if (targetStatus === 'en_atencion') {
                if (!arrivedAt) arrivedAt = now;
                if (!startedAt) startedAt = now;
            }
            if (targetStatus === 'atendido') {
                if (!finishedAt) finishedAt = now;
            }
            if (targetStatus === 'cancelado') {
                cancelledAt = now;
                cancelledReason = String(reason || data.cancelledReason || 'Cancelado por el consultorio');
            }

            statusHistory.push({
                from: existing.status,
                to: targetStatus,
                changedAt: nowIso,
                actorId: session.id,
                actorName: session.nombre,
                actorRole: session.role,
                reason: String(reason || data.statusReason || '')
            });
        } else if (isReschedule && ['cancelado', 'ausente'].includes(existing.status)) {
            nextStatus = 'reservado';
            statusHistory.push({
                from: existing.status,
                to: 'reservado',
                changedAt: nowIso,
                actorId: session.id,
                actorName: session.nombre,
                actorRole: session.role,
                reason: 'Reprogramado'
            });
        }

        const updated = await prisma.appointment.update({
            where: { id: existing.id },
            data: {
                ...(data.patientName !== undefined && { patientName: data.patientName }),
                ...(data.patientPhone !== undefined && { patientPhone: data.patientPhone }),
                date: nextDate,
                time: nextTime,
                durationMinutes: nextDuration,
                endTime: nextEndTime,
                status: nextStatus,
                statusHistoryJson: JSON.stringify(statusHistory),
                rescheduleHistoryJson: JSON.stringify(rescheduleHistory),
                arrivedAt,
                startedAt,
                finishedAt,
                cancelledAt,
                cancelledReason,
                professionalId: nextProfId,
                resourceId: nextResourceId,
                ...(data.resourceName !== undefined && { resourceName: data.resourceName }),
                ...(data.locationId !== undefined && { locationId: data.locationId }),
                ...(data.locationName !== undefined && { locationName: data.locationName }),
                ...(data.consultationType !== undefined && { consultationType: data.consultationType }),
                ...(data.serviceId !== undefined && { serviceId: data.serviceId }),
                ...(data.serviceName !== undefined && { serviceName: data.serviceName }),
                ...(data.reason !== undefined && { reason: data.reason }),
                ...(data.notes !== undefined && { notes: data.notes }),
                ...(data.professionalName !== undefined && { professionalName: data.professionalName }),
                ...(data.consultationId !== undefined && { consultationId: data.consultationId }),
                updatedBy: session.id
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: isReschedule ? 'appointment.reschedule' : 'appointment.update',
            entityType: 'appointment',
            entityId: existing.id,
            patientId: existing.patientId,
            details: {
                fromStatus: existing.status,
                toStatus: nextStatus,
                rescheduled: isReschedule
            },
            request
        });

        return NextResponse.json({
            success: true,
            appointment: hydrateAppointment(tenantId, updated)
        });
    } catch (error) {
        console.error('Error in /api/vitacore/appointments PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// DELETE: Logical cancellation preserving appointment audit history
export async function DELETE(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'agenda_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const appointmentId = searchParams.get('appointmentId');
        const reason = searchParams.get('reason') || 'Cancelado desde la agenda';
        if (!appointmentId) {
            return NextResponse.json({ error: 'appointmentId es requerido' }, { status: 400 });
        }

        const existing = await prisma.appointment.findFirst({
            where: { id: String(appointmentId), userId: auth.tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Turno no encontrado en esta organización' }, { status: 404 });
        }

        const statusHistory = parseJson(existing.statusHistoryJson, []);
        statusHistory.push({
            from: existing.status,
            to: 'cancelado',
            changedAt: new Date().toISOString(),
            actorId: session.id,
            actorName: session.nombre,
            actorRole: session.role,
            reason
        });

        await prisma.appointment.update({
            where: { id: existing.id },
            data: {
                status: 'cancelado',
                cancelledAt: new Date(),
                cancelledReason: reason,
                statusHistoryJson: JSON.stringify(statusHistory),
                updatedBy: session.id
            }
        });

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: 'appointment.cancel',
            entityType: 'appointment',
            entityId: existing.id,
            patientId: existing.patientId,
            details: { reason },
            request
        });

        return NextResponse.json({ success: true, cancelled: true, message: 'Turno cancelado preservando historial de agenda' });
    } catch (error) {
        console.error('Error in /api/vitacore/appointments DELETE:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
