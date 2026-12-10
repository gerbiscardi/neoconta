import prisma from '../db.js';

export const VALID_APPOINTMENT_STATUSES = [
    'reservado',
    'confirmado',
    'en_espera',
    'en_atencion',
    'atendido',
    'ausente',
    'cancelado'
];

export const VALID_STATUS_TRANSITIONS = {
    pendiente: ['reservado', 'confirmado', 'en_espera', 'cancelado', 'ausente'], // Legacy compatibility
    reservado: ['confirmado', 'en_espera', 'en_atencion', 'cancelado', 'ausente'],
    confirmado: ['en_espera', 'en_atencion', 'cancelado', 'ausente'],
    en_espera: ['en_atencion', 'ausente', 'cancelado'],
    en_atencion: ['atendido', 'en_espera', 'cancelado'],
    atendido: [],
    ausente: [],
    cancelado: []
};

export const ACTIVE_OCCUPYING_STATUSES = ['reservado', 'confirmado', 'en_espera', 'en_atencion', 'pendiente'];

export function timeToMinutes(timeStr) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '').trim());
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
}

export function minutesToTime(totalMinutes) {
    const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(totalMinutes)));
    const h = Math.floor(clamped / 60);
    const min = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function computeEndTime(startTime, durationMinutes = 30) {
    const start = timeToMinutes(startTime);
    if (start === null) return null;
    return minutesToTime(start + Math.max(5, Math.min(480, Number(durationMinutes) || 30)));
}

export function intervalsOverlap(startA, endA, startB, endB) {
    return startA < endB && startB < endA;
}

export function getDayOfWeekFromIsoDate(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCDay(); // 0=Sun..6=Sat
}

export function canTransitionAppointmentStatus(fromStatus, toStatus) {
    if (!VALID_APPOINTMENT_STATUSES.includes(toStatus)) return false;
    if (fromStatus === toStatus) return true;
    const allowed = VALID_STATUS_TRANSITIONS[fromStatus];
    if (!allowed) return false;
    return allowed.includes(toStatus);
}

/**
 * Checks whether a proposed appointment slot conflicts with:
 * 1. Clinic-wide holidays or professional absences / resource blocks (`VitacoreScheduleException`)
 * 2. Overlapping active appointments for the same professional
 * 3. Overlapping active appointments for the same shared resource (consulting room / equipment)
 */
export async function detectAppointmentConflicts({
    tenantId,
    date,
    time,
    durationMinutes = 30,
    professionalId = null,
    resourceId = null,
    excludeAppointmentId = null,
    ignoreScheduleRules = false
}) {
    const startMin = timeToMinutes(time);
    if (startMin === null) {
        return { conflict: true, code: 'INVALID_TIME', message: 'Horario inválido (use formato HH:MM).' };
    }
    const dur = Math.max(5, Math.min(480, Number(durationMinutes) || 30));
    const endMin = startMin + dur;
    const endTime = minutesToTime(endMin);

    // 1. Check Schedule Exceptions (holidays, professional absence, resource blocks)
    const exceptions = await prisma.vitacoreScheduleException.findMany({
        where: {
            userId: String(tenantId),
            date: String(date)
        }
    });

    for (const ex of exceptions) {
        const appliesToAll = !ex.professionalId && !ex.resourceId;
        const appliesToProf = professionalId && ex.professionalId === String(professionalId);
        const appliesToRes = resourceId && ex.resourceId === String(resourceId);

        if (ex.type === 'feriado' && appliesToAll) {
            return {
                conflict: true,
                code: 'CLINIC_HOLIDAY',
                message: `El día ${date} figura como feriado / cierre del consultorio (${ex.reason || 'Sin atención'}).`,
                exception: ex
            };
        }

        if (ex.type === 'ausencia' && (appliesToProf || appliesToAll)) {
            if (!ex.startTime || !ex.endTime) {
                return {
                    conflict: true,
                    code: 'PROFESSIONAL_ABSENT',
                    message: `El profesional tiene registrada una ausencia el ${date} (${ex.reason || 'Ausencia'}).`,
                    exception: ex
                };
            }
            const exStart = timeToMinutes(ex.startTime);
            const exEnd = timeToMinutes(ex.endTime);
            if (exStart !== null && exEnd !== null && intervalsOverlap(startMin, endMin, exStart, exEnd)) {
                return {
                    conflict: true,
                    code: 'PROFESSIONAL_ABSENT_PARTIAL',
                    message: `El profesional no atiende entre ${ex.startTime} y ${ex.endTime} (${ex.reason || 'Ausencia'}).`,
                    exception: ex
                };
            }
        }

        if (ex.type === 'bloqueo_recurso' && appliesToRes) {
            const exStart = ex.startTime ? timeToMinutes(ex.startTime) : 0;
            const exEnd = ex.endTime ? timeToMinutes(ex.endTime) : 24 * 60;
            if (intervalsOverlap(startMin, endMin, exStart, exEnd)) {
                return {
                    conflict: true,
                    code: 'RESOURCE_BLOCKED',
                    message: `El recurso compartido se encuentra bloqueado en esa franja (${ex.reason || 'Mantenimiento'}).`,
                    exception: ex
                };
            }
        }
    }

    // 2. If schedule rules exist for this professional on this weekday (or override exists), validate bounds
    if (!ignoreScheduleRules && professionalId) {
        const overrideEx = exceptions.find(
            ex => ex.type === 'cambio_horario' && ex.professionalId === String(professionalId)
        );
        if (overrideEx && overrideEx.startTime && overrideEx.endTime) {
            const ovStart = timeToMinutes(overrideEx.startTime);
            const ovEnd = timeToMinutes(overrideEx.endTime);
            if (ovStart !== null && ovEnd !== null && (startMin < ovStart || endMin > ovEnd)) {
                return {
                    conflict: true,
                    code: 'OUTSIDE_OVERRIDE_SCHEDULE',
                    message: `El horario especial del profesional para ${date} es de ${overrideEx.startTime} a ${overrideEx.endTime}.`
                };
            }
        } else {
            const allProfRules = await prisma.vitacoreScheduleRule.findMany({
                where: { userId: String(tenantId), professionalId: String(professionalId), active: true }
            });
            if (allProfRules.length > 0) {
                const dow = getDayOfWeekFromIsoDate(date);
                const dayRules = allProfRules.filter(r => r.dayOfWeek === dow);
                if (dayRules.length === 0) {
                    return {
                        conflict: true,
                        code: 'OUTSIDE_SCHEDULE_DAY',
                        message: `El profesional no posee horarios habilitados para el día ${date}.`
                    };
                }
                const fitsAnyRule = dayRules.some(r => {
                    const rStart = timeToMinutes(r.startTime);
                    const rEnd = timeToMinutes(r.endTime);
                    return rStart !== null && rEnd !== null && startMin >= rStart && endMin <= rEnd;
                });
                if (!fitsAnyRule) {
                    const ranges = dayRules.map(r => `${r.startTime}-${r.endTime}`).join(', ');
                    return {
                        conflict: true,
                        code: 'OUTSIDE_SCHEDULE_HOURS',
                        message: `Horario fuera de la agenda del profesional (${ranges}).`
                    };
                }
            }
        }
    }

    // 3. Check overlapping active appointments for professional OR shared resource
    const sameDayAppointments = await prisma.appointment.findMany({
        where: {
            userId: String(tenantId),
            date: String(date),
            status: { in: ACTIVE_OCCUPYING_STATUSES },
            ...(excludeAppointmentId ? { id: { not: String(excludeAppointmentId) } } : {})
        }
    });

    for (const app of sameDayAppointments) {
        const appStart = timeToMinutes(app.time);
        if (appStart === null) continue;
        const appDur = Number(app.durationMinutes) || 30;
        const appEnd = app.endTime ? (timeToMinutes(app.endTime) ?? (appStart + appDur)) : (appStart + appDur);

        if (!intervalsOverlap(startMin, endMin, appStart, appEnd)) continue;

        // Overlap on same professional (or both unassigned when clinic single-doctor)
        const sameProfessional =
            (professionalId && app.professionalId && String(app.professionalId) === String(professionalId)) ||
            (!professionalId && !app.professionalId);

        if (sameProfessional) {
            return {
                conflict: true,
                code: 'PROFESSIONAL_OVERLAP',
                message: `Solapamiento detectado: el profesional ya tiene un turno con ${app.patientName} de ${app.time} a ${minutesToTime(appEnd)}.`,
                conflictingAppointmentId: app.id
            };
        }

        // Overlap on same shared resource (e.g., consultorio, equipo oftalmológico, sillón odontológico)
        if (resourceId && app.resourceId && String(app.resourceId) === String(resourceId)) {
            return {
                conflict: true,
                code: 'RESOURCE_OVERLAP',
                message: `Conflicto de recurso compartido (${app.resourceName || resourceId}): ocupado de ${app.time} a ${minutesToTime(appEnd)} por ${app.professionalName || 'otro profesional'}.`,
                conflictingAppointmentId: app.id
            };
        }
    }

    return { conflict: false, endTime, durationMinutes: dur };
}

/**
 * Generates available time slots for a date & professional considering rules, exceptions, and existing bookings.
 */
export async function computeAvailableSlots({
    tenantId,
    date,
    professionalId = null,
    locationId = null,
    resourceId = null,
    durationMinutes = null
}) {
    const dow = getDayOfWeekFromIsoDate(date);
    if (dow === null) {
        return { date, available: false, reason: 'Fecha inválida (use YYYY-MM-DD)', slots: [] };
    }

    const [exceptions, rules, existingApps, clinicConfig] = await Promise.all([
        prisma.vitacoreScheduleException.findMany({
            where: { userId: String(tenantId), date: String(date) }
        }),
        prisma.vitacoreScheduleRule.findMany({
            where: {
                userId: String(tenantId),
                ...(professionalId ? { professionalId: String(professionalId) } : {}),
                ...(locationId ? { locationId: String(locationId) } : {}),
                dayOfWeek: dow,
                active: true
            },
            orderBy: { startTime: 'asc' }
        }),
        prisma.appointment.findMany({
            where: {
                userId: String(tenantId),
                date: String(date),
                status: { in: ACTIVE_OCCUPYING_STATUSES }
            }
        }),
        prisma.vitacoreClinicConfig.findUnique({ where: { userId: String(tenantId) } }).catch(() => null)
    ]);

    const holiday = exceptions.find(e => e.type === 'feriado' && !e.professionalId);
    if (holiday) {
        return {
            date,
            available: false,
            reason: `Feriado / Cierre: ${holiday.reason || 'Sin atención'}`,
            slots: []
        };
    }

    if (professionalId) {
        const fullAbsence = exceptions.find(
            e => e.type === 'ausencia' && e.professionalId === String(professionalId) && !e.startTime
        );
        if (fullAbsence) {
            return {
                date,
                available: false,
                reason: `Ausencia del profesional: ${fullAbsence.reason || 'No disponible'}`,
                slots: []
            };
        }
    }

    const defaultSlotDur = Number(durationMinutes) || clinicConfig?.defaultSlotDuration || 30;

    // Build effective windows (override replaces weekday rules for that professional)
    let windows = [];
    const override = professionalId
        ? exceptions.find(e => e.type === 'cambio_horario' && e.professionalId === String(professionalId) && e.startTime && e.endTime)
        : null;

    if (override) {
        windows.push({
            startTime: override.startTime,
            endTime: override.endTime,
            slotDuration: defaultSlotDur,
            locationId: override.locationId || locationId || 'sede_principal',
            resourceId: override.resourceId || resourceId || null
        });
    } else if (rules.length > 0) {
        windows = rules.map(r => ({
            startTime: r.startTime,
            endTime: r.endTime,
            slotDuration: Number(durationMinutes) || r.slotDurationMinutes || defaultSlotDur,
            locationId: r.locationId,
            locationName: r.locationName,
            resourceId: r.resourceId || resourceId || null,
            resourceName: r.resourceName || null
        }));
    } else {
        // Sensible default business window (08:00-20:00) if clinic hasn't configured explicit rules yet
        windows.push({
            startTime: '08:00',
            endTime: '20:00',
            slotDuration: defaultSlotDur,
            locationId: locationId || 'sede_principal',
            locationName: 'Sede Principal',
            resourceId: resourceId || null
        });
    }

    const partialAbsences = exceptions.filter(
        e => e.type === 'ausencia' && (!e.professionalId || e.professionalId === String(professionalId)) && e.startTime && e.endTime
    );
    const resourceBlocks = exceptions.filter(e => e.type === 'bloqueo_recurso');

    const slots = [];
    const seenStarts = new Set();

    for (const w of windows) {
        const wStart = timeToMinutes(w.startTime);
        const wEnd = timeToMinutes(w.endTime);
        if (wStart === null || wEnd === null || wStart >= wEnd) continue;

        for (let t = wStart; t + w.slotDuration <= wEnd; t += w.slotDuration) {
            const slotStartStr = minutesToTime(t);
            const slotEndMin = t + w.slotDuration;
            const slotEndStr = minutesToTime(slotEndMin);
            if (seenStarts.has(slotStartStr)) continue;
            seenStarts.add(slotStartStr);

            let status = 'available';
            let blockReason = null;

            for (const pa of partialAbsences) {
                const aS = timeToMinutes(pa.startTime);
                const aE = timeToMinutes(pa.endTime);
                if (aS !== null && aE !== null && intervalsOverlap(t, slotEndMin, aS, aE)) {
                    status = 'blocked';
                    blockReason = pa.reason || 'Ausencia parcial';
                    break;
                }
            }

            if (status === 'available' && w.resourceId) {
                for (const rb of resourceBlocks) {
                    if (rb.resourceId === w.resourceId) {
                        const rS = rb.startTime ? timeToMinutes(rb.startTime) : 0;
                        const rE = rb.endTime ? timeToMinutes(rb.endTime) : 24 * 60;
                        if (intervalsOverlap(t, slotEndMin, rS, rE)) {
                            status = 'blocked';
                            blockReason = rb.reason || 'Recurso bloqueado';
                            break;
                        }
                    }
                }
            }

            if (status === 'available') {
                for (const app of existingApps) {
                    const aStart = timeToMinutes(app.time);
                    if (aStart === null) continue;
                    const aEnd = app.endTime ? (timeToMinutes(app.endTime) ?? (aStart + (app.durationMinutes || 30))) : (aStart + (app.durationMinutes || 30));
                    if (!intervalsOverlap(t, slotEndMin, aStart, aEnd)) continue;

                    const sameProf = professionalId
                        ? String(app.professionalId || '') === String(professionalId)
                        : !app.professionalId;
                    const sameRes = w.resourceId && app.resourceId && String(app.resourceId) === String(w.resourceId);

                    if (sameProf || sameRes) {
                        status = 'occupied';
                        blockReason = sameRes && !sameProf ? 'Recurso ocupado' : 'Turno asignado';
                        break;
                    }
                }
            }

            slots.push({
                time: slotStartStr,
                endTime: slotEndStr,
                durationMinutes: w.slotDuration,
                locationId: w.locationId,
                locationName: w.locationName || 'Sede Principal',
                resourceId: w.resourceId || null,
                status,
                blockReason
            });
        }
    }

    return {
        date,
        available: slots.some(s => s.status === 'available'),
        usedCustomRules: rules.length > 0 || Boolean(override),
        slots
    };
}
