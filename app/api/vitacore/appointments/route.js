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
import { validateAppointmentCoherence } from '@/lib/vitacore/coherence';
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

        // Resolve duration & service from catalog if serviceId provided
        let durationMinutes = Number(appointment.durationMinutes) || 30;
        let resolvedServiceName = appointment.serviceName || appointment.consultationType || 'Consulta General';
        let resolvedSpecialty = appointment.specialty || appointment.professionalSpecialty || '';
        let resolvedService = null;

        if (appointment.serviceId) {
            resolvedService = await prisma.vitacoreServiceCatalog.findFirst({
                where: { id: String(appointment.serviceId), userId: tenantId }
            });
            if (resolvedService) {
                durationMinutes = Number(appointment.durationMinutes) || resolvedService.durationMinutes || 30;
                resolvedServiceName = resolvedService.name;
                resolvedSpecialty = resolvedService.specialty || resolvedSpecialty;
            }
        }

        // Resolve professional authoritative info if professionalId supplied
        let profId = appointment.professionalId ? String(appointment.professionalId) : null;
        let profName = appointment.professionalName || 'Director Clínico';
        let profSpec = appointment.professionalSpecialty || resolvedSpecialty || '';
        let resolvedProf = null;

        if (profId) {
            resolvedProf = await prisma.vitacoreProfessionalProfile.findFirst({
                where: { userId: tenantId, OR: [{ accountId: profId }, { id: profId }] }
            });
            if (resolvedProf) {
                profId = resolvedProf.accountId;
                profName = resolvedProf.nombre;
                profSpec = resolvedProf.specialty || profSpec;
                if (!resolvedSpecialty) resolvedSpecialty = resolvedProf.specialty || '';
            }
        }

        // Validate coherence between professional, service, resource & location
        const requestedCrossSpecialtyOverride = body?.allowCrossSpecialtyOverride === true || appointment.allowCrossSpecialtyOverride === true;
        if (requestedCrossSpecialtyOverride && !SCHEDULE_OVERRIDE_ROLES.has(session.role)) {
            return NextResponse.json({
                error: 'Solo administración o dirección puede autorizar excepciones entre especialidades y recursos.'
            }, { status: 403 });
        }

        let resolvedResource = null;
        let resolvedLocationId = appointment.locationId || 'sede_principal';
        let resolvedLocationName = appointment.locationName || 'Sede Principal';

        if (resolvedProf || resolvedService || appointment.resourceId) {
            const [clinicCfg, allProfs, allRules] = await Promise.all([
                prisma.vitacoreClinicConfig.findUnique({ where: { userId: tenantId } }),
                prisma.vitacoreProfessionalProfile.findMany({ where: { userId: tenantId, status: 'active' } }),
                prisma.vitacoreScheduleRule.findMany({ where: { userId: tenantId, active: true } })
            ]);
            const cfgResources = parseJson(clinicCfg?.resourcesJson, []);
            const cfgLocations = parseJson(clinicCfg?.locationsJson, []);

            if (appointment.resourceId) {
                resolvedResource = cfgResources.find(r => String(r.id) === String(appointment.resourceId)) || {
                    id: String(appointment.resourceId),
                    name: appointment.resourceName || String(appointment.resourceId),
                    locationId: null,
                    type: ''
                };
            }
            const matchedLoc = cfgLocations.find(l => String(l.id) === String(resolvedLocationId));
            if (matchedLoc) {
                resolvedLocationName = matchedLoc.name;
            }

            if (!requestedCrossSpecialtyOverride) {
                const coherence = validateAppointmentCoherence({
                    prof: resolvedProf,
                    service: resolvedService,
                    resource: resolvedResource,
                    locationId: appointment.locationId || null,
                    professionals: allProfs,
                    scheduleRules: allRules
                });
                if (!coherence.valid) {
                    return NextResponse.json({
                        error: coherence.error,
                        code: coherence.code
                    }, { status: 422 });
                }
            }
        }

        // Strict RBAC guard on ignoreScheduleRules: ONLY authorized clinic administration may bypass schedule rules
        const requestedIgnoreRules = body?.ignoreScheduleRules === true || appointment.ignoreScheduleRules === true;
        if (requestedIgnoreRules && !SCHEDULE_OVERRIDE_ROLES.has(session.role)) {
            return NextResponse.json({
                error: 'Solo personal administrativo autorizado o dirección del consultorio puede saltear las reglas horarias.'
            }, { status: 403 });
        }

        const clientRequestId = String(body?.clientRequestId || appointment.clientRequestId || '').trim().slice(0, 80) || null;
        const cleanPatientName = String(appointment.patientName).trim();

        // Serialize idempotency check + conflict check + insertion per tenant+date to prevent concurrent double-booking
        const bookingResult = await withVitacoreLock(`agenda:${tenantId}:${String(appointment.date)}`, async () => {
            // 1. Idempotency replay protection (same clientRequestId -> return existing appointment without duplicating!)
            if (clientRequestId) {
                const existingByKey = await prisma.appointment.findFirst({
                    where: {
                        userId: tenantId,
                        clientRequestId,
                        status: { not: 'cancelado' }
                    }
                });
                if (existingByKey) {
                    return { idempotentReplay: true, conflict: false, appointment: existingByKey };
                }
            }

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
                // Check if the conflicting appointment is actually the EXACT SAME booking (double-submit/retry)
                if (conflictCheck.conflictingAppointmentId) {
                    const existingConflict = await prisma.appointment.findFirst({
                        where: { id: conflictCheck.conflictingAppointmentId, userId: tenantId }
                    });
                    if (existingConflict) {
                        const samePatient = appointment.patientId && existingConflict.patientId
                            ? String(appointment.patientId) === String(existingConflict.patientId)
                            : cleanPatientName.toLowerCase() === String(existingConflict.patientName || '').trim().toLowerCase();
                        const sameSlot =
                            String(existingConflict.date) === String(appointment.date) &&
                            String(existingConflict.time) === String(appointment.time) &&
                            String(existingConflict.professionalId || '') === String(profId || '');

                        if (samePatient && sameSlot) {
                            return {
                                conflict: true,
                                payload: {
                                    error: 'Este turno ya se encuentra registrado para este paciente en ese horario.',
                                    conflictCode: 'ALREADY_REGISTERED_SAME_APPOINTMENT',
                                    alreadyRegistered: true,
                                    conflictingAppointmentId: existingConflict.id,
                                    existingAppointment: hydrateAppointment(tenantId, existingConflict)
                                }
                            };
                        }
                    }
                }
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
                    patientName: cleanPatientName,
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
                    serviceId: resolvedService?.id || appointment.serviceId || null,
                    serviceName: resolvedServiceName,
                    locationId: resolvedLocationId,
                    locationName: resolvedLocationName,
                    resourceId: appointment.resourceId || null,
                    resourceName: resolvedResource?.name || appointment.resourceName || null,
                    reason: appointment.reason || '',
                    status: initialStatus,
                    statusHistoryJson: JSON.stringify(initialHistory),
                    rescheduleHistoryJson: JSON.stringify([]),
                    reminderStatus: 'sin_enviar',
                    arrivedAt: initialStatus === 'en_espera' ? new Date() : null,
                    notes: appointment.notes || null,
                    clientRequestId,
                    createdBy: session.id,
                    updatedBy: session.id
                }
            });

            return { idempotentReplay: false, conflict: false, appointment: created };
        });

        if (bookingResult.conflict) {
            return NextResponse.json(bookingResult.payload, { status: 409 });
        }
        const newAppointment = bookingResult.appointment;

        if (bookingResult.idempotentReplay) {
            return NextResponse.json({
                success: true,
                alreadyRegistered: true,
                idempotentReplay: true,
                message: 'Este turno ya fue registrado correctamente.',
                appointment: hydrateAppointment(tenantId, newAppointment)
            }, { status: 200 });
        }

        await logVitacoreAudit({
            tenantId,
            session,
            action: requestedIgnoreRules
                ? 'appointment.create_schedule_override'
                : (requestedCrossSpecialtyOverride ? 'appointment.create_cross_specialty_override' : 'appointment.create'),
            entityType: 'appointment',
            entityId: newAppointment.id,
            patientId: newAppointment.patientId,
            details: {
                date: newAppointment.date,
                time: newAppointment.time,
                durationMinutes,
                professionalId: profId,
                serviceId: newAppointment.serviceId,
                resourceId: newAppointment.resourceId,
                ignoreScheduleRules: requestedIgnoreRules,
                crossSpecialtyOverride: requestedCrossSpecialtyOverride
            },
            request
        });

        return NextResponse.json({
            success: true,
            alreadyRegistered: false,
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
            const nextServiceId = data.serviceId !== undefined ? (data.serviceId || null) : freshExisting.serviceId;
            const nextLocationId = data.locationId !== undefined ? (data.locationId || null) : freshExisting.locationId;

            if (data.professionalId !== undefined || data.serviceId !== undefined || data.resourceId !== undefined || data.locationId !== undefined) {
                const allowCross = body?.allowCrossSpecialtyOverride === true || data.allowCrossSpecialtyOverride === true;
                if (allowCross && !SCHEDULE_OVERRIDE_ROLES.has(session.role)) {
                    return { status: 403, payload: { error: 'Solo administración o dirección puede autorizar excepciones entre especialidades y recursos.' } };
                }
                if (!allowCross) {
                    const [clinicCfg, allProfs, allRules, resolvedSvc] = await Promise.all([
                        prisma.vitacoreClinicConfig.findUnique({ where: { userId: tenantId } }),
                        prisma.vitacoreProfessionalProfile.findMany({ where: { userId: tenantId, status: 'active' } }),
                        prisma.vitacoreScheduleRule.findMany({ where: { userId: tenantId, active: true } }),
                        nextServiceId ? prisma.vitacoreServiceCatalog.findFirst({ where: { id: String(nextServiceId), userId: tenantId } }) : null
                    ]);
                    const resolvedProf = nextProfId
                        ? allProfs.find(p => String(p.accountId) === String(nextProfId) || String(p.id) === String(nextProfId)) || null
                        : null;
                    const cfgResources = parseJson(clinicCfg?.resourcesJson, []);
                    const resolvedRes = nextResourceId
                        ? cfgResources.find(r => String(r.id) === String(nextResourceId)) || null
                        : null;
                    const coherence = validateAppointmentCoherence({
                        prof: resolvedProf,
                        service: resolvedSvc,
                        resource: resolvedRes,
                        locationId: nextLocationId,
                        professionals: allProfs,
                        scheduleRules: allRules
                    });
                    if (!coherence.valid) {
                        return { status: 422, payload: { error: coherence.error, code: coherence.code } };
                    }
                }
            }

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
