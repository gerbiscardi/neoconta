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
import { withVitacoreLock } from '@/lib/vitacore/vitacoreLocker';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

const SCHEDULE_OVERRIDE_ROLES = new Set(['cliente', 'admin', 'user', 'vitacore-admin']);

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

        // Strict RBAC guard on ignoreScheduleRules: ONLY authorized clinic administration may bypass schedule rules
        const requestedIgnoreRules = body?.ignoreScheduleRules === true || appointment.ignoreScheduleRules === true;
        if (requestedIgnoreRules && !SCHEDULE_OVERRIDE_ROLES.has(session.role)) {
            return NextResponse.json({
                error: 'Solo personal administrativo autorizado o dirección del consultorio puede saltear las reglas horarias.'
            }, { status: 403 });
        }

        // Serialize conflict check + insertion per tenant+date to prevent concurrent double-booking
        const bookingResult = await withVitacoreLock(`agenda:${tenantId}:${String(appointment.date)}`, async () => {
            const conflictCheck = await detectAppointmentConflicts({
                tenantId,
                date: String(appointment.date),
                time: String(appointment.time),
                durationMinutes,
                professionalId: profId,
                resourceId: appointment.resourceId || null,
                ignoreScheduleRules: requestedIgnoreRules
            });

            if (conflictCheck.conflict) {
                return {
                    conflict: true,
                    payload: {
                        error: conflictCheck.message,
                        conflictCode: conflictCheck.code,
                        conflictingAppointmentId: conflictCheck.conflictingAppointmentId || null
                    }
                };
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
                reason: requestedIgnoreRules ? 'Alta de turno (excepción administrativa de regla horaria)' : 'Alta de turno'
            }];

            const created = await prisma.appointment.create({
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

            return { conflict: false, appointment: created };
        });

        if (bookingResult.conflict) {
            return NextResponse.json(bookingResult.payload, { status: 409 });
        }
        const newAppointment = bookingResult.appointment;

        await logVitacoreAudit({
            tenantId,
            session,
            action: requestedIgnoreRules ? 'appointment.create_schedule_override' : 'appointment.create',
            entityType: 'appointment',
            entityId: newAppointment.id,
            patientId: newAppointment.patientId,
            details: { date: newAppointment.date, time: newAppointment.time, durationMinutes, professionalId: profId, ignoreScheduleRules: requestedIgnoreRules },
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

        const requestedIgnoreRules = body?.ignoreScheduleRules === true || data.ignoreScheduleRules === true;
        if (requestedIgnoreRules && !SCHEDULE_OVERRIDE_ROLES.has(session.role)) {
            return NextResponse.json({
                error: 'Solo personal administrativo autorizado o dirección del consultorio puede saltear las reglas horarias al reprogramar.'
            }, { status: 403 });
        }

        const targetDateForLock = String(data.date ?? existing.date);
        const lockKey = `agenda:${tenantId}:${targetDateForLock}`;

        const putOutcome = await withVitacoreLock(lockKey, async () => {
            const freshExisting = await prisma.appointment.findFirst({
                where: { id: String(appointmentId), userId: tenantId }
            });
            if (!freshExisting) {
                return { status: 404, payload: { error: 'Turno no encontrado en esta organización' } };
            }

            const freshStatusHistory = parseJson(freshExisting.statusHistoryJson, []);
            const freshRescheduleHistory = parseJson(freshExisting.rescheduleHistoryJson, []);

            // Action 2: Reschedule preserving full history & checking new slot conflicts under lock
            const isReschedule =
                action === 'reschedule' ||
                (data.date !== undefined && data.date !== freshExisting.date) ||
                (data.time !== undefined && data.time !== freshExisting.time) ||
                (data.durationMinutes !== undefined && Number(data.durationMinutes) !== freshExisting.durationMinutes);

            let nextDate = freshExisting.date;
            let nextTime = freshExisting.time;
            let nextDuration = freshExisting.durationMinutes || 30;
            let nextEndTime = freshExisting.endTime || computeEndTime(freshExisting.time, nextDuration);
            let nextProfId = data.professionalId !== undefined ? (data.professionalId || null) : freshExisting.professionalId;
            let nextResourceId = data.resourceId !== undefined ? (data.resourceId || null) : freshExisting.resourceId;

            if (isReschedule) {
                if (freshExisting.status === 'atendido') {
                    return { status: 409, payload: { error: 'No se puede reprogramar un turno ya atendido.' } };
                }
                nextDate = String(data.date ?? freshExisting.date);
                nextTime = String(data.time ?? freshExisting.time);
                nextDuration = Number(data.durationMinutes ?? freshExisting.durationMinutes) || 30;

                const conflictCheck = await detectAppointmentConflicts({
                    tenantId,
                    date: nextDate,
                    time: nextTime,
                    durationMinutes: nextDuration,
                    professionalId: nextProfId,
                    resourceId: nextResourceId,
                    excludeAppointmentId: freshExisting.id,
                    ignoreScheduleRules: requestedIgnoreRules
                });
                if (conflictCheck.conflict) {
                    return {
                        status: 409,
                        payload: {
                            error: conflictCheck.message,
                            conflictCode: conflictCheck.code,
                            conflictingAppointmentId: conflictCheck.conflictingAppointmentId || null
                        }
                    };
                }

                nextEndTime = conflictCheck.endTime || computeEndTime(nextTime, nextDuration);
                freshRescheduleHistory.push({
                    fromDate: freshExisting.date,
                    fromTime: freshExisting.time,
                    toDate: nextDate,
                    toTime: nextTime,
                    fromDuration: freshExisting.durationMinutes || 30,
                    toDuration: nextDuration,
                    reason: String(reason || data.rescheduleReason || 'Reprogramación solicitada'),
                    actorId: session.id,
                    actorName: session.nombre,
                    actorRole: session.role,
                    rescheduledAt: nowIso
                });
            }

            // Action 3: Validate status transitions and record actor + timestamp
            let nextStatus = freshExisting.status;
            let arrivedAt = freshExisting.arrivedAt;
            let startedAt = freshExisting.startedAt;
            let finishedAt = freshExisting.finishedAt;
            let cancelledAt = freshExisting.cancelledAt;
            let cancelledReason = freshExisting.cancelledReason;

            if (data.status !== undefined && data.status !== freshExisting.status) {
                const targetStatus = String(data.status);
                const allowedViaReschedule = isReschedule && ['cancelado', 'ausente'].includes(freshExisting.status) && targetStatus === 'reservado';

                if (!allowedViaReschedule && !canTransitionAppointmentStatus(freshExisting.status, targetStatus)) {
                    return {
                        status: 409,
                        payload: {
                            error: `Transición de estado inválida: no se puede pasar de "${freshExisting.status}" a "${targetStatus}".`,
                            currentStatus: freshExisting.status,
                            requestedStatus: targetStatus
                        }
                    };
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

                freshStatusHistory.push({
                    from: freshExisting.status,
                    to: targetStatus,
                    changedAt: nowIso,
                    actorId: session.id,
                    actorName: session.nombre,
                    actorRole: session.role,
                    reason: String(reason || data.statusReason || '')
                });
            } else if (isReschedule && ['cancelado', 'ausente'].includes(freshExisting.status)) {
                nextStatus = 'reservado';
                freshStatusHistory.push({
                    from: freshExisting.status,
                    to: 'reservado',
                    changedAt: nowIso,
                    actorId: session.id,
                    actorName: session.nombre,
                    actorRole: session.role,
                    reason: 'Reprogramado'
                });
            }

            const updated = await prisma.appointment.update({
                where: { id: freshExisting.id },
                data: {
                    ...(data.patientName !== undefined && { patientName: data.patientName }),
                    ...(data.patientPhone !== undefined && { patientPhone: data.patientPhone }),
                    date: nextDate,
                    time: nextTime,
                    durationMinutes: nextDuration,
                    endTime: nextEndTime,
                    status: nextStatus,
                    statusHistoryJson: JSON.stringify(freshStatusHistory),
                    rescheduleHistoryJson: JSON.stringify(freshRescheduleHistory),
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

            return { status: 200, updated, fromStatus: freshExisting.status, toStatus: nextStatus, isReschedule };
        });

        if (putOutcome.status !== 200) {
            return NextResponse.json(putOutcome.payload, { status: putOutcome.status });
        }

        await logVitacoreAudit({
            tenantId,
            session,
            action: putOutcome.isReschedule ? 'appointment.reschedule' : 'appointment.update',
            entityType: 'appointment',
            entityId: putOutcome.updated.id,
            patientId: putOutcome.updated.patientId,
            details: {
                fromStatus: putOutcome.fromStatus,
                toStatus: putOutcome.toStatus,
                rescheduled: putOutcome.isReschedule,
                ignoreScheduleRules: requestedIgnoreRules
            },
            request
        });

        return NextResponse.json({
            success: true,
            appointment: hydrateAppointment(tenantId, putOutcome.updated)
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
