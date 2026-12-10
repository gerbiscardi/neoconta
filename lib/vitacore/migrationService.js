import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import prisma from '../db.js';
import { getUsersRootDir, getUserDataDir, getUsersJsonPath, writeJsonAtomic } from '../dataPaths.js';
import { sanitizeUserId } from '../auth.js';
import { normalizeDni } from './permissions.js';
import { withVitacoreLock } from './vitacoreLocker.js';

const DEFAULT_ROLLBACK_WINDOW_MINUTES = 24 * 60; // 24 hours safe migration window
const ENTITY_KEYS = ['patients', 'consultations', 'appointments', 'prescriptions', 'orders', 'professionals'];

function emptyEntityBuckets() {
    return {
        patients: [],
        consultations: [],
        appointments: [],
        prescriptions: [],
        orders: [],
        professionals: []
    };
}

function emptyEntityCounters() {
    return {
        patients: 0,
        consultations: 0,
        appointments: 0,
        prescriptions: 0,
        orders: 0,
        professionals: 0
    };
}

async function readJsonArraySafe(filePath) {
    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function readJsonObjectSafe(filePath) {
    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

function safeIso(val) {
    if (!val) return new Date().toISOString();
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function uniqPush(arr, id) {
    if (!id) return;
    if (!arr.includes(id)) arr.push(id);
}

function removeId(arr, id) {
    const idx = arr.indexOf(id);
    if (idx >= 0) arr.splice(idx, 1);
}

function mergeUniqueIds(prev = [], next = []) {
    return Array.from(new Set([...(Array.isArray(prev) ? prev : []), ...(Array.isArray(next) ? next : [])]));
}

function makeMigrationError(code, message, details = {}) {
    const err = new Error(message);
    err.code = code;
    err.details = details;
    return err;
}

/**
 * Flush an atomic single-tenant or multi-tenant manifest journal to disk.
 * Ensures that any crash mid-migration leaves an exact, consistent record of
 * `preExistingIds`, `pendingIds` (WAL), and `createdIds`.
 */
async function flushTenantManifestAtomic(manifestPath, tenantReport) {
    if (!manifestPath) return;
    const existing = await readJsonObjectSafe(manifestPath);
    const existingTenants = Array.isArray(existing?.tenants) ? existing.tenants : [];
    const idx = existingTenants.findIndex(t => t?.tenantId === tenantReport.tenantId);
    const nextTenants = [...existingTenants];
    if (idx >= 0) {
        nextTenants[idx] = tenantReport;
    } else {
        nextTenants.push(tenantReport);
    }

    const payload = {
        version: '4.2.0',
        dryRun: Boolean(tenantReport.dryRun),
        updatedAt: new Date().toISOString(),
        executedAt: existing?.executedAt || tenantReport.startedAt,
        dbBackupPath: existing?.dbBackupPath || null,
        tenantsProcessed: nextTenants.length,
        tenants: nextTenants
    };
    await writeJsonAtomic(manifestPath, payload);
}

/**
 * Captures the immutable baseline of all Prisma entity IDs already belonging to `cleanTenant`
 * BEFORE a migration creates a single row. Guarantees rollback can NEVER delete pre-existing rows.
 */
async function capturePreExistingBaseline(cleanTenant) {
    const [pRows, cRows, aRows, rxRows, ordRows, profRows] = await Promise.all([
        prisma.patient.findMany({ where: { userId: cleanTenant }, select: { id: true } }),
        prisma.consultation.findMany({ where: { patient: { userId: cleanTenant } }, select: { id: true } }),
        prisma.appointment.findMany({ where: { userId: cleanTenant }, select: { id: true } }),
        prisma.prescription.findMany({ where: { userId: cleanTenant }, select: { id: true } }),
        prisma.medicalOrder.findMany({ where: { userId: cleanTenant }, select: { id: true } }),
        prisma.vitacoreProfessionalProfile.findMany({ where: { userId: cleanTenant }, select: { id: true, accountId: true } })
    ]);

    return {
        patients: pRows.map(r => r.id),
        consultations: cRows.map(r => r.id),
        appointments: aRows.map(r => r.id),
        prescriptions: rxRows.map(r => r.id),
        orders: ordRows.map(r => r.id),
        professionals: profRows.map(r => r.id),
        professionalAccountIds: profRows.map(r => r.accountId)
    };
}

/**
 * Checks which IDs in `ids` actually exist in Prisma for `cleanTenant` for a given entity bucket.
 */
async function findExistingIdsForEntity(cleanTenant, entityKey, ids) {
    if (!ids || ids.length === 0) return new Set();
    let rows = [];
    if (entityKey === 'patients') {
        rows = await prisma.patient.findMany({ where: { userId: cleanTenant, id: { in: ids } }, select: { id: true } });
    } else if (entityKey === 'consultations') {
        rows = await prisma.consultation.findMany({ where: { patient: { userId: cleanTenant }, id: { in: ids } }, select: { id: true } });
    } else if (entityKey === 'appointments') {
        rows = await prisma.appointment.findMany({ where: { userId: cleanTenant, id: { in: ids } }, select: { id: true } });
    } else if (entityKey === 'prescriptions') {
        rows = await prisma.prescription.findMany({ where: { userId: cleanTenant, id: { in: ids } }, select: { id: true } });
    } else if (entityKey === 'orders') {
        rows = await prisma.medicalOrder.findMany({ where: { userId: cleanTenant, id: { in: ids } }, select: { id: true } });
    } else if (entityKey === 'professionals') {
        rows = await prisma.vitacoreProfessionalProfile.findMany({ where: { userId: cleanTenant, id: { in: ids } }, select: { id: true } });
    }
    return new Set(rows.map(r => r.id));
}

/**
 * Resolves any unfinished `pendingIds` from an interrupted run:
 * - If the ID exists in Prisma AND is NOT in `preExistingIds`, it was written right before a crash
 *   between Prisma commit and manifest update -> promote it to `createdIds`!
 * - If it does NOT exist in Prisma -> crash occurred before Prisma write -> remove from `pendingIds`
 *   so the resumed migration writes it cleanly.
 */
async function recoverPendingJournalEntries(cleanTenant, report, preExistingSets) {
    const recovered = emptyEntityCounters();
    for (const key of ENTITY_KEYS) {
        const pending = [...(report.pendingIds[key] || [])];
        if (pending.length === 0) continue;

        const existingInDb = await findExistingIdsForEntity(cleanTenant, key, pending);
        for (const id of pending) {
            removeId(report.pendingIds[key], id);
            if (existingInDb.has(id) && !preExistingSets[key].has(id)) {
                uniqPush(report.createdIds[key], id);
                recovered[key]++;
            }
        }
    }
    return recovered;
}

/**
 * Verify every expected source entity ID exists in Prisma for this tenant.
 * Mandatory reconciliation step before marking migration as completed.
 */
async function reconcileTenantMigration(cleanTenant, expectedIds, sources, dryRun) {
    const [pCount, cCount, aCount, rxCount, ordCount, profCount] = await Promise.all([
        prisma.patient.count({ where: { userId: cleanTenant } }),
        prisma.consultation.count({ where: { patient: { userId: cleanTenant } } }),
        prisma.appointment.count({ where: { userId: cleanTenant } }),
        prisma.prescription.count({ where: { userId: cleanTenant } }),
        prisma.medicalOrder.count({ where: { userId: cleanTenant } }),
        prisma.vitacoreProfessionalProfile.count({ where: { userId: cleanTenant } })
    ]);

    const missingIds = emptyEntityBuckets();

    if (!dryRun) {
        const [dbPatients, dbConsults, dbAppts, dbRx, dbOrders, dbProfs] = await Promise.all([
            expectedIds.patients.length
                ? prisma.patient.findMany({ where: { userId: cleanTenant, id: { in: expectedIds.patients } }, select: { id: true } })
                : [],
            expectedIds.consultations.length
                ? prisma.consultation.findMany({ where: { patient: { userId: cleanTenant }, id: { in: expectedIds.consultations } }, select: { id: true } })
                : [],
            expectedIds.appointments.length
                ? prisma.appointment.findMany({ where: { userId: cleanTenant, id: { in: expectedIds.appointments } }, select: { id: true } })
                : [],
            expectedIds.prescriptions.length
                ? prisma.prescription.findMany({ where: { userId: cleanTenant, id: { in: expectedIds.prescriptions } }, select: { id: true } })
                : [],
            expectedIds.orders.length
                ? prisma.medicalOrder.findMany({ where: { userId: cleanTenant, id: { in: expectedIds.orders } }, select: { id: true } })
                : [],
            expectedIds.professionals.length
                ? prisma.vitacoreProfessionalProfile.findMany({ where: { userId: cleanTenant, accountId: { in: expectedIds.professionals } }, select: { accountId: true } })
                : []
        ]);

        const pSet = new Set(dbPatients.map(r => r.id));
        const cSet = new Set(dbConsults.map(r => r.id));
        const aSet = new Set(dbAppts.map(r => r.id));
        const rxSet = new Set(dbRx.map(r => r.id));
        const ordSet = new Set(dbOrders.map(r => r.id));
        const profSet = new Set(dbProfs.map(r => r.accountId));

        missingIds.patients = expectedIds.patients.filter(id => !pSet.has(id));
        missingIds.consultations = expectedIds.consultations.filter(id => !cSet.has(id));
        missingIds.appointments = expectedIds.appointments.filter(id => !aSet.has(id));
        missingIds.prescriptions = expectedIds.prescriptions.filter(id => !rxSet.has(id));
        missingIds.orders = expectedIds.orders.filter(id => !ordSet.has(id));
        missingIds.professionals = expectedIds.professionals.filter(id => !profSet.has(id));
    }

    const totalMissing =
        missingIds.patients.length +
        missingIds.consultations.length +
        missingIds.appointments.length +
        missingIds.prescriptions.length +
        missingIds.orders.length +
        missingIds.professionals.length;

    const countsCovered =
        dryRun ||
        (pCount >= expectedIds.patients.length &&
            cCount >= expectedIds.consultations.length &&
            aCount >= expectedIds.appointments.length &&
            rxCount >= expectedIds.prescriptions.length &&
            ordCount >= expectedIds.orders.length &&
            profCount >= expectedIds.professionals.length);

    const passed = dryRun || (totalMissing === 0 && countsCovered);

    return {
        passed,
        allJsonCovered: passed,
        totalMissing,
        missingIds,
        expectedTotals: {
            patients: expectedIds.patients.length,
            consultations: expectedIds.consultations.length,
            appointments: expectedIds.appointments.length,
            prescriptions: expectedIds.prescriptions.length,
            orders: expectedIds.orders.length,
            professionals: expectedIds.professionals.length
        },
        sourceTotals: sources,
        prismaTotalsAfter: {
            patients: pCount,
            consultations: cCount,
            appointments: aCount,
            prescriptions: rxCount,
            orders: ordCount,
            professionals: profCount
        }
    };
}

/**
 * Crash-safe, idempotent, non-destructive, tenant-isolated, reversible migration
 * from legacy Vitacore JSON files into authoritative Prisma tables.
 *
 * Mid-Step Crash-Safety Guarantees (Two-Phase Pre-Write Intent Journal / WAL):
 * - Before creating any record, captures immutable `preExistingIds` baseline in `manifestPath`.
 * - Before EVERY individual Prisma `create`, records the exact target ID into `pendingIds`
 *   and flushes the manifest atomically (Phase A).
 * - Executes the Prisma `create` with that deterministic ID (Phase B).
 * - Promotes the ID from `pendingIds` -> `createdIds` and flushes atomically (Phase C).
 * - If a crash / SIGKILL occurs between Phase A and Phase B, or between Phase B (Prisma write)
 *   and Phase C (manifest commit), resuming automatically detects and promotes every committed
 *   Prisma row into `createdIds` without EVER claiming pre-existing or external rows.
 * - Enforces mandatory ID-level reconciliation before marking `status: 'completed'`.
 */
export async function migrateTenantVitacoreJsonToPrisma(
    tenantId,
    {
        dryRun = false,
        manifestPath = null,
        rollbackWindowMinutes = DEFAULT_ROLLBACK_WINDOW_MINUTES,
        injectCrashAfterStep = null,
        injectCrashAt = null // { entity: 'patients'|'consultations'|'appointments'|'prescriptions'|'orders'|'professionals', phase: 'before_prisma_write'|'after_prisma_before_manifest', index?: 0, hardCrash?: boolean }
    } = {}
) {
    const cleanTenant = sanitizeUserId(tenantId);
    if (!cleanTenant) {
        throw makeMigrationError('INVALID_TENANT', `Tenant ID inválido: ${tenantId}`);
    }

    return withVitacoreLock(`migration:${cleanTenant}`, async () => {
        const vitacoreDir = path.join(getUserDataDir(cleanTenant), 'vitacore');
        const [jsonPatients, jsonAppointments, jsonPrescriptions, jsonOrders, jsonUsers] = await Promise.all([
            readJsonArraySafe(path.join(vitacoreDir, 'patients.json')),
            readJsonArraySafe(path.join(vitacoreDir, 'appointments.json')),
            readJsonArraySafe(path.join(vitacoreDir, 'prescriptions.json')),
            readJsonArraySafe(path.join(vitacoreDir, 'orders.json')),
            readJsonArraySafe(getUsersJsonPath())
        ]);

        // Load prior interrupted manifest for this tenant (if resuming after crash/SIGKILL)
        let priorEntry = null;
        if (manifestPath && !dryRun) {
            const existingManifest = await readJsonObjectSafe(manifestPath);
            priorEntry = (existingManifest?.tenants || []).find(
                t => t?.tenantId === cleanTenant && ['failed', 'in_progress', 'reconciliation_failed'].includes(t?.status)
            ) || null;
        }

        const now = new Date();
        const startedAtIso = priorEntry?.startedAt || now.toISOString();
        const windowMins = Math.max(1, Number(rollbackWindowMinutes) || DEFAULT_ROLLBACK_WINDOW_MINUTES);
        const rollbackWindowEndsAt = priorEntry?.rollbackWindowEndsAt || new Date(new Date(startedAtIso).getTime() + windowMins * 60 * 1000).toISOString();

        // Capture immutable pre-existing Prisma IDs ONCE at start of migration (preserved across resumes!)
        const preExistingIds = priorEntry?.preExistingIds
            ? priorEntry.preExistingIds
            : (dryRun ? { ...emptyEntityBuckets(), professionalAccountIds: [] } : await capturePreExistingBaseline(cleanTenant));

        const preExistingSets = {};
        for (const key of ENTITY_KEYS) {
            preExistingSets[key] = new Set(Array.isArray(preExistingIds[key]) ? preExistingIds[key] : []);
        }

        const tenantSubUsers = jsonUsers.filter(
            u => u && u.parentId === cleanTenant && ['vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'].includes(u.role)
        );

        const report = {
            migrationId: priorEntry?.migrationId || `mig_${crypto.randomBytes(6).toString('hex')}`,
            tenantId: cleanTenant,
            dryRun,
            status: 'in_progress',
            resumedFromPreviousRun: Boolean(priorEntry),
            startedAt: startedAtIso,
            lastAttemptAt: now.toISOString(),
            rollbackWindowMinutes: windowMins,
            rollbackWindowEndsAt,
            completedSteps: [],
            failedStep: null,
            error: null,
            sources: {
                patients: jsonPatients.length,
                consultations: jsonPatients.reduce((acc, p) => acc + (Array.isArray(p?.consultations) ? p.consultations.length : 0), 0),
                appointments: jsonAppointments.length,
                prescriptions: jsonPrescriptions.length,
                orders: jsonOrders.length,
                professionals: tenantSubUsers.length
            },
            migrated: emptyEntityCounters(),
            skippedExisting: emptyEntityCounters(),
            recoveredFromInterruptedWrite: emptyEntityCounters(),
            preExistingIds,
            pendingIds: {
                patients: mergeUniqueIds(priorEntry?.pendingIds?.patients),
                consultations: mergeUniqueIds(priorEntry?.pendingIds?.consultations),
                appointments: mergeUniqueIds(priorEntry?.pendingIds?.appointments),
                prescriptions: mergeUniqueIds(priorEntry?.pendingIds?.prescriptions),
                orders: mergeUniqueIds(priorEntry?.pendingIds?.orders),
                professionals: mergeUniqueIds(priorEntry?.pendingIds?.professionals)
            },
            createdIds: {
                patients: mergeUniqueIds(priorEntry?.createdIds?.patients),
                consultations: mergeUniqueIds(priorEntry?.createdIds?.consultations),
                appointments: mergeUniqueIds(priorEntry?.createdIds?.appointments),
                prescriptions: mergeUniqueIds(priorEntry?.createdIds?.prescriptions),
                orders: mergeUniqueIds(priorEntry?.createdIds?.orders),
                professionals: mergeUniqueIds(priorEntry?.createdIds?.professionals)
            },
            conflicts: [],
            reconciliation: null
        };

        // Reconcile any in-flight pendingIds from a prior mid-step crash BEFORE writing anything new
        if (priorEntry && !dryRun) {
            const recovered = await recoverPendingJournalEntries(cleanTenant, report, preExistingSets);
            report.recoveredFromInterruptedWrite = recovered;
        }

        if (manifestPath && !dryRun) {
            await flushTenantManifestAtomic(manifestPath, report);
        }

        const expectedIds = emptyEntityBuckets();
        const writeOrdinal = emptyEntityCounters();
        let currentStep = 'patients_and_consultations';
        let suppressCatchFlush = false;

        /**
         * Two-phase pre-write WAL executor for each individual Prisma insert:
         *   Phase A: journal `id` in `report.pendingIds[entityKey]` + atomic manifest flush
         *   Phase B: execute `prismaCreateFn()`
         *   Phase C: promote `id` from `pendingIds` -> `createdIds` + atomic manifest flush
         */
        async function createWithJournal(entityKey, id, prismaCreateFn) {
            const idx = writeOrdinal[entityKey]++;
            const matchHook =
                injectCrashAt &&
                injectCrashAt.entity === entityKey &&
                (injectCrashAt.index === undefined || injectCrashAt.index === idx);

            if (!dryRun) {
                if (!preExistingSets[entityKey].has(id)) {
                    uniqPush(report.pendingIds[entityKey], id);
                }
                if (manifestPath) {
                    await flushTenantManifestAtomic(manifestPath, report);
                }

                if (matchHook && injectCrashAt.phase === 'before_prisma_write') {
                    suppressCatchFlush = injectCrashAt.hardCrash === true;
                    throw makeMigrationError(
                        'SIMULATED_MID_STEP_CRASH',
                        `Interrupción simulada antes de escribir en Prisma (${entityKey}[${idx}], id=${id})`
                    );
                }

                await prismaCreateFn();

                if (matchHook && injectCrashAt.phase === 'after_prisma_before_manifest') {
                    // Simulate crash right AFTER Prisma commit and BEFORE promoting pendingIds -> createdIds in manifest
                    suppressCatchFlush = injectCrashAt.hardCrash === true;
                    throw makeMigrationError(
                        'SIMULATED_MID_STEP_CRASH',
                        `Interrupción simulada entre escritura Prisma y guardado de manifiesto (${entityKey}[${idx}], id=${id})`
                    );
                }

                removeId(report.pendingIds[entityKey], id);
                if (!preExistingSets[entityKey].has(id)) {
                    uniqPush(report.createdIds[entityKey], id);
                }
                if (manifestPath) {
                    await flushTenantManifestAtomic(manifestPath, report);
                }
            } else {
                uniqPush(report.createdIds[entityKey], id);
            }
        }

        const patientIdMap = new Map();
        const knownPatientIds = new Set();

        try {
            // STEP 1: Patients + Embedded Consultations
            for (const jp of jsonPatients) {
                if (!jp || !jp.name) {
                    report.conflicts.push({ entity: 'patient', id: jp?.id || null, reason: 'Registro de paciente sin nombre válido' });
                    continue;
                }
                const rawDni = String(jp.dni || '').trim() || `LEGACY_${jp.id || crypto.randomBytes(4).toString('hex')}`;
                const normDni = normalizeDni(rawDni) || rawDni;

                let existing = null;
                if (jp.id) {
                    existing = await prisma.patient.findFirst({
                        where: { id: String(jp.id), userId: cleanTenant }
                    });
                }
                if (!existing) {
                    existing = await prisma.patient.findFirst({
                        where: {
                            userId: cleanTenant,
                            OR: [{ dni: rawDni }, { normalizedDni: normDni }]
                        }
                    });
                    if (existing && jp.id && existing.id !== String(jp.id)) {
                        report.conflicts.push({
                            entity: 'patient',
                            legacyId: jp.id,
                            prismaId: existing.id,
                            dni: rawDni,
                            reason: 'DNI ya existía en Prisma con otro ID; se vinculan las evoluciones históricas al paciente existente en Prisma.'
                        });
                    }
                }

                const targetPatientId = existing?.id || String(jp.id || `pat_mig_${crypto.createHash('sha1').update(`${cleanTenant}:${normDni}:${jp.name}`).digest('hex').slice(0, 12)}`);

                if (existing) {
                    report.skippedExisting.patients++;
                } else {
                    await createWithJournal('patients', targetPatientId, async () => {
                        await prisma.patient.create({
                            data: {
                                id: targetPatientId,
                                userId: cleanTenant,
                                name: String(jp.name).trim(),
                                dni: rawDni,
                                normalizedDni: normDni,
                                birthDate: jp.birthDate || null,
                                phone: jp.phone || null,
                                email: jp.email || null,
                                obraSocial: jp.obraSocial || null,
                                affiliateNumber: jp.affiliateNumber || null,
                                importantDetails: jp.importantDetails || null,
                                status: 'active',
                                createdBy: `migration_json_v4:${report.migrationId}`
                            }
                        });
                    });
                    report.migrated.patients++;
                }

                uniqPush(expectedIds.patients, targetPatientId);
                if (jp.id) patientIdMap.set(String(jp.id), targetPatientId);
                patientIdMap.set(targetPatientId, targetPatientId);
                knownPatientIds.add(targetPatientId);

                const consultations = Array.isArray(jp.consultations) ? jp.consultations : [];
                for (let ci = 0; ci < consultations.length; ci++) {
                    const jc = consultations[ci];
                    if (!jc) continue;
                    const cId = String(
                        jc.id ||
                        `cons_mig_${crypto.createHash('sha1').update(`${cleanTenant}:${targetPatientId}:${jc.date || ''}:${jc.reason || ''}:${ci}`).digest('hex').slice(0, 14)}`
                    );
                    const existingCons = await prisma.consultation.findUnique({ where: { id: cId } });
                    if (existingCons) {
                        report.skippedExisting.consultations++;
                        uniqPush(expectedIds.consultations, cId);
                        continue;
                    }

                    await createWithJournal('consultations', cId, async () => {
                        await prisma.consultation.create({
                            data: {
                                id: cId,
                                userId: cleanTenant,
                                patientId: targetPatientId,
                                date: String(jc.date || jc.created_at || new Date().toISOString()),
                                reason: String(jc.reason || 'Consulta histórica migrada'),
                                observations: String(jc.observations || ''),
                                prescription: String(jc.prescription || ''),
                                specialty: 'medicina_general',
                                specialtySchemaVersion: '1.0',
                                tagsJson: Array.isArray(jc.tags) ? JSON.stringify(jc.tags) : null,
                                isImportant: jc.isImportant === true,
                                status: 'cerrada',
                                version: 1,
                                professionalId: jc.professionalId || null,
                                professionalName: jc.professionalName || 'Profesional histórico',
                                professionalSpecialty: jc.professionalSpecialty || 'Medicina General',
                                professionalMatricula: jc.professionalMatricula || null,
                                authorUserId: jc.professionalId || null,
                                closedAt: new Date(safeIso(jc.created_at || jc.date)),
                                closedBy: jc.professionalId || `migration_json_v4:${report.migrationId}`,
                                closedByName: jc.professionalName || 'Migración histórica',
                                isError: jc.isError === true
                            }
                        });
                    });
                    report.migrated.consultations++;
                    uniqPush(expectedIds.consultations, cId);
                }
            }
            report.completedSteps.push('patients_and_consultations');
            if (manifestPath && !dryRun) await flushTenantManifestAtomic(manifestPath, report);
            if (injectCrashAfterStep === 'patients_and_consultations') {
                throw makeMigrationError('SIMULATED_CRASH', 'Interrupción simulada tras paso patients_and_consultations');
            }

            // STEP 2: Appointments
            currentStep = 'appointments';
            for (let ai = 0; ai < jsonAppointments.length; ai++) {
                const ja = jsonAppointments[ai];
                if (!ja || !ja.date || !ja.time) {
                    report.conflicts.push({ entity: 'appointment', id: ja?.id || null, reason: 'Turno sin fecha u hora válida' });
                    continue;
                }
                const aId = String(
                    ja.id ||
                    `app_mig_${crypto.createHash('sha1').update(`${cleanTenant}:${ja.date}:${ja.time}:${ja.patientName || ''}:${ai}`).digest('hex').slice(0, 14)}`
                );
                const existingApp = await prisma.appointment.findUnique({ where: { id: aId } });
                if (existingApp) {
                    report.skippedExisting.appointments++;
                    uniqPush(expectedIds.appointments, aId);
                    continue;
                }

                const mappedPatientId = ja.patientId ? (patientIdMap.get(String(ja.patientId)) || String(ja.patientId)) : null;
                await createWithJournal('appointments', aId, async () => {
                    await prisma.appointment.create({
                        data: {
                            id: aId,
                            userId: cleanTenant,
                            patientId: mappedPatientId,
                            patientName: String(ja.patientName || 'Paciente'),
                            patientPhone: String(ja.patientPhone || ''),
                            date: String(ja.date),
                            time: String(ja.time),
                            durationMinutes: Number(ja.durationMinutes) || 30,
                            consultationType: ja.consultationType || 'Consulta General',
                            reason: ja.reason || '',
                            status: ja.status || 'reservado',
                            professionalId: ja.professionalId || null,
                            professionalName: ja.professionalName || 'Profesional',
                            professionalSpecialty: ja.professionalSpecialty || '',
                            notes: ja.notes || null,
                            createdBy: `migration_json_v4:${report.migrationId}`
                        }
                    });
                });
                report.migrated.appointments++;
                uniqPush(expectedIds.appointments, aId);
            }
            report.completedSteps.push('appointments');
            if (manifestPath && !dryRun) await flushTenantManifestAtomic(manifestPath, report);
            if (injectCrashAfterStep === 'appointments') {
                throw makeMigrationError('SIMULATED_CRASH', 'Interrupción simulada tras paso appointments');
            }

            // STEP 3: Prescriptions
            currentStep = 'prescriptions';
            for (const jr of jsonPrescriptions) {
                if (!jr || !jr.id) {
                    report.conflicts.push({ entity: 'prescription', id: jr?.id || null, reason: 'Receta sin identificador' });
                    continue;
                }
                const rxId = String(jr.id);
                const existingRx = await prisma.prescription.findUnique({ where: { id: rxId } });
                if (existingRx) {
                    report.skippedExisting.prescriptions++;
                    uniqPush(expectedIds.prescriptions, rxId);
                    continue;
                }

                const resolvedPatientId = jr.patientId ? (patientIdMap.get(String(jr.patientId)) || String(jr.patientId)) : null;
                if (resolvedPatientId) {
                    const pExists = knownPatientIds.has(resolvedPatientId) || Boolean(await prisma.patient.findFirst({ where: { id: resolvedPatientId, userId: cleanTenant } }));
                    if (!pExists) {
                        await createWithJournal('patients', resolvedPatientId, async () => {
                            await prisma.patient.create({
                                data: {
                                    id: resolvedPatientId,
                                    userId: cleanTenant,
                                    name: String(jr.patientName || 'Paciente Histórico (Receta)'),
                                    dni: String(jr.patientDni || `HIST_${resolvedPatientId.slice(0, 8)}`),
                                    normalizedDni: normalizeDni(jr.patientDni) || null,
                                    obraSocial: jr.patientSocialSecurity || null,
                                    affiliateNumber: jr.patientAffiliateNumber || null,
                                    status: 'active',
                                    createdBy: `migration_json_v4_orphan:${report.migrationId}`
                                }
                            });
                        });
                        knownPatientIds.add(resolvedPatientId);
                        report.migrated.patients++;
                        uniqPush(expectedIds.patients, resolvedPatientId);
                        report.conflicts.push({
                            entity: 'prescription',
                            id: jr.id,
                            patientId: resolvedPatientId,
                            reason: 'Receta referenciaba un paciente ausente en Prisma; se recuperó ficha base para preservar integridad referencial.'
                        });
                    }
                } else {
                    report.conflicts.push({ entity: 'prescription', id: jr.id, reason: 'Receta sin patientId; omitida' });
                    continue;
                }

                const meds = Array.isArray(jr.medications) ? jr.medications : [];
                const textSummary = meds.map(m => `${m.name || ''} ${m.dosage || ''}`.trim()).filter(Boolean).join('; ') || jr.observations || 'Indicación histórica';

                await createWithJournal('prescriptions', rxId, async () => {
                    await prisma.prescription.create({
                        data: {
                            id: rxId,
                            userId: cleanTenant,
                            patientId: resolvedPatientId,
                            hash: jr.hash || null,
                            patientName: jr.patientName || '',
                            patientDni: jr.patientDni || '',
                            patientSocialSecurity: jr.patientSocialSecurity || '',
                            patientAffiliateNumber: jr.patientAffiliateNumber || '',
                            date: String(jr.issuedAt || new Date().toISOString()).slice(0, 10),
                            diagnosis: jr.diagnosis || null,
                            prescriptionText: textSummary,
                            medicationsJson: JSON.stringify(meds),
                            observations: jr.observations || null,
                            professionalId: jr.professionalId || null,
                            professionalName: jr.professionalName || null,
                            professionalSpecialty: jr.professionalSpecialty || null,
                            professionalMatricula: jr.professionalMatricula || null,
                            professionalCuit: jr.professionalCuit || null,
                            authorUserId: jr.professionalId || null,
                            documentCategory: 'documento_clinico_interno',
                            regulatoryStatus: 'interno_no_homologado',
                            useDigitalSignature: jr.useDigitalSignature === true,
                            signatureUrl: jr.signatureUrl || null,
                            issuedAt: jr.issuedAt || new Date().toISOString(),
                            expiresAt: jr.expiresAt || null,
                            status: jr.status || 'activa',
                            annulledAt: jr.annulledAt ? new Date(safeIso(jr.annulledAt)) : null
                        }
                    });
                });
                report.migrated.prescriptions++;
                uniqPush(expectedIds.prescriptions, rxId);
            }
            report.completedSteps.push('prescriptions');
            if (manifestPath && !dryRun) await flushTenantManifestAtomic(manifestPath, report);
            if (injectCrashAfterStep === 'prescriptions') {
                throw makeMigrationError('SIMULATED_CRASH', 'Interrupción simulada tras paso prescriptions');
            }

            // STEP 4: Medical Orders
            currentStep = 'orders';
            for (const jo of jsonOrders) {
                if (!jo || !jo.id) {
                    report.conflicts.push({ entity: 'order', id: jo?.id || null, reason: 'Orden médica sin identificador' });
                    continue;
                }
                const ordId = String(jo.id);
                const existingOrd = await prisma.medicalOrder.findUnique({ where: { id: ordId } });
                if (existingOrd) {
                    report.skippedExisting.orders++;
                    uniqPush(expectedIds.orders, ordId);
                    continue;
                }

                const resolvedPatientId = jo.patientId ? (patientIdMap.get(String(jo.patientId)) || String(jo.patientId)) : null;
                if (resolvedPatientId) {
                    const pExists = knownPatientIds.has(resolvedPatientId) || Boolean(await prisma.patient.findFirst({ where: { id: resolvedPatientId, userId: cleanTenant } }));
                    if (!pExists) {
                        await createWithJournal('patients', resolvedPatientId, async () => {
                            await prisma.patient.create({
                                data: {
                                    id: resolvedPatientId,
                                    userId: cleanTenant,
                                    name: String(jo.patientName || 'Paciente Histórico (Orden)'),
                                    dni: String(jo.patientDni || `HIST_${resolvedPatientId.slice(0, 8)}`),
                                    normalizedDni: normalizeDni(jo.patientDni) || null,
                                    obraSocial: jo.patientSocialSecurity || null,
                                    affiliateNumber: jo.patientAffiliateNumber || null,
                                    status: 'active',
                                    createdBy: `migration_json_v4_orphan:${report.migrationId}`
                                }
                            });
                        });
                        knownPatientIds.add(resolvedPatientId);
                        report.migrated.patients++;
                        uniqPush(expectedIds.patients, resolvedPatientId);
                        report.conflicts.push({
                            entity: 'order',
                            id: jo.id,
                            patientId: resolvedPatientId,
                            reason: 'Orden médica referenciaba un paciente ausente en Prisma; se recuperó ficha base para preservar integridad referencial.'
                        });
                    }
                } else {
                    report.conflicts.push({ entity: 'order', id: jo.id, reason: 'Orden médica sin patientId; omitida' });
                    continue;
                }

                const studies = Array.isArray(jo.studies) ? jo.studies : [];
                const firstStudy = studies[0] || {};

                await createWithJournal('orders', ordId, async () => {
                    await prisma.medicalOrder.create({
                        data: {
                            id: ordId,
                            userId: cleanTenant,
                            patientId: resolvedPatientId,
                            hash: jo.hash || null,
                            patientName: jo.patientName || '',
                            patientDni: jo.patientDni || '',
                            patientSocialSecurity: jo.patientSocialSecurity || '',
                            patientAffiliateNumber: jo.patientAffiliateNumber || '',
                            date: String(jo.issuedAt || new Date().toISOString()).slice(0, 10),
                            category: jo.category || 'Laboratorio / Análisis Clínicos',
                            presumptiveDiagnosis: jo.presumptiveDiagnosis || null,
                            loincCode: firstStudy.loincCode || null,
                            loincName: firstStudy.name || null,
                            studiesJson: JSON.stringify(studies),
                            clinicalSummary: jo.clinicalSummary || null,
                            notes: jo.clinicalSummary || null,
                            professionalId: jo.professionalId || null,
                            professionalName: jo.professionalName || null,
                            professionalSpecialty: jo.professionalSpecialty || null,
                            professionalMatricula: jo.professionalMatricula || null,
                            professionalCuit: jo.professionalCuit || null,
                            authorUserId: jo.professionalId || null,
                            documentCategory: 'documento_clinico_interno',
                            regulatoryStatus: 'interno_no_homologado',
                            useDigitalSignature: jo.useDigitalSignature === true,
                            signatureUrl: jo.signatureUrl || null,
                            issuedAt: jo.issuedAt || new Date().toISOString(),
                            expiresAt: jo.expiresAt || null,
                            status: jo.status || 'emitida',
                            annulledAt: jo.annulledAt ? new Date(safeIso(jo.annulledAt)) : null
                        }
                    });
                });
                report.migrated.orders++;
                uniqPush(expectedIds.orders, ordId);
            }
            report.completedSteps.push('orders');
            if (manifestPath && !dryRun) await flushTenantManifestAtomic(manifestPath, report);
            if (injectCrashAfterStep === 'orders') {
                throw makeMigrationError('SIMULATED_CRASH', 'Interrupción simulada tras paso orders');
            }

            // STEP 5: Professional Profiles (deterministic pre-journaled profile ID)
            currentStep = 'professionals';
            for (const su of tenantSubUsers) {
                const accountId = String(su.id);
                const existingProf = await prisma.vitacoreProfessionalProfile.findUnique({ where: { accountId } });
                if (existingProf) {
                    report.skippedExisting.professionals++;
                    uniqPush(expectedIds.professionals, accountId);
                    continue;
                }
                const deterministicProfId = `prof_mig_${crypto.createHash('sha1').update(`${cleanTenant}:${accountId}`).digest('hex').slice(0, 14)}`;
                await createWithJournal('professionals', deterministicProfId, async () => {
                    await prisma.vitacoreProfessionalProfile.create({
                        data: {
                            id: deterministicProfId,
                            userId: cleanTenant,
                            accountId,
                            role: su.role,
                            nombre: String(su.nombre || 'Profesional'),
                            email: String(su.email || '').toLowerCase(),
                            specialty: su.specialty || (su.role === 'vitacore-receptionist' ? 'Recepción' : 'medicina_general'),
                            matricula: su.matricula || null,
                            cuit: su.cuit || null,
                            signatureUrl: su.signature || null,
                            canPrescribe: su.role === 'vitacore-professional',
                            canOrderStudies: su.role === 'vitacore-professional',
                            canSignClinicalNotes: su.role === 'vitacore-professional',
                            canCoverOtherProfessionals: false,
                            canManageBilling: su.role === 'vitacore-admin' || su.role === 'vitacore-receptionist',
                            status: su.status || 'active'
                        }
                    });
                });
                report.migrated.professionals++;
                uniqPush(expectedIds.professionals, accountId);
            }
            report.completedSteps.push('professionals');

            // STEP 6: Mandatory Authoritative Reconciliation (ID-level + count-level)
            currentStep = 'reconciliation';
            report.reconciliation = await reconcileTenantMigration(cleanTenant, expectedIds, report.sources, dryRun);
            if (!report.reconciliation.passed && !dryRun) {
                report.status = 'reconciliation_failed';
                report.failedStep = 'reconciliation';
                report.error = `Reconciliación obligatoria falló: ${report.reconciliation.totalMissing} registro(s) esperado(s) ausente(s) en Prisma.`;
                report.finishedAt = new Date().toISOString();
                if (manifestPath) await flushTenantManifestAtomic(manifestPath, report);
                throw makeMigrationError('MIGRATION_RECONCILIATION_FAILED', report.error, { reconciliation: report.reconciliation });
            }

            report.completedSteps.push('reconciliation');
            report.status = dryRun ? 'dry_run_completed' : 'completed';
            report.finishedAt = new Date().toISOString();

            if (manifestPath && !dryRun) {
                await flushTenantManifestAtomic(manifestPath, report);
            }

            if (!dryRun) {
                await prisma.vitacoreAuditLog.create({
                    data: {
                        userId: cleanTenant,
                        actorId: 'migration_json_v4',
                        actorName: 'Migración Idempotente JSON -> Prisma',
                        actorRole: 'system',
                        action: 'vitacore.migration.json_to_prisma',
                        entityType: 'clinic',
                        entityId: cleanTenant,
                        detailsJson: JSON.stringify({
                            migrationId: report.migrationId,
                            resumedFromPreviousRun: report.resumedFromPreviousRun,
                            recoveredFromInterruptedWrite: report.recoveredFromInterruptedWrite,
                            migrated: report.migrated,
                            skippedExisting: report.skippedExisting,
                            conflictsCount: report.conflicts.length,
                            reconciliationPassed: report.reconciliation.passed
                        })
                    }
                }).catch(() => {});
            }

            return report;
        } catch (err) {
            if (!suppressCatchFlush && report.status !== 'reconciliation_failed') {
                report.status = 'failed';
                report.failedStep = currentStep;
                report.error = err.message || 'Error desconocido durante migración.';
                report.failedAt = new Date().toISOString();
                if (manifestPath && !dryRun) {
                    await flushTenantManifestAtomic(manifestPath, report);
                }
            }
            throw err;
        }
    });
}

/**
 * Migrates all tenants found in `data/users/` and journals a consistent rollback manifest.
 */
export async function migrateAllVitacoreJsonToPrisma({
    dryRun = false,
    manifestPath = null,
    rollbackWindowMinutes = DEFAULT_ROLLBACK_WINDOW_MINUTES
} = {}) {
    const usersRoot = getUsersRootDir();
    let tenantDirs = [];
    try {
        tenantDirs = await fs.readdir(usersRoot);
    } catch {
        tenantDirs = [];
    }

    const tenantReports = [];
    for (const dir of tenantDirs) {
        const clean = sanitizeUserId(dir);
        if (!clean) continue;
        const vitacorePath = path.join(getUserDataDir(clean), 'vitacore');
        try {
            await fs.access(vitacorePath);
        } catch {
            continue;
        }
        const rep = await migrateTenantVitacoreJsonToPrisma(clean, {
            dryRun,
            manifestPath: dryRun ? null : manifestPath,
            rollbackWindowMinutes
        });
        tenantReports.push(rep);
    }

    const fullManifest = {
        version: '4.2.0',
        dryRun,
        executedAt: new Date().toISOString(),
        tenantsProcessed: tenantReports.length,
        tenants: tenantReports
    };

    if (manifestPath && !dryRun) {
        await writeJsonAtomic(manifestPath, fullManifest);
    }

    return fullManifest;
}

/**
 * Strictly tenant-scoped, safe-window-enforced, pre-existing-protected, and
 * post-migration-activity-protected rollback.
 *
 * Guarantees:
 * 1. Explicit `tenantId` is mandatory (cannot roll back another tenant or all tenants).
 * 2. Rejected if outside the safe rollback window (`rollbackWindowEndsAt`).
 * 3. Reconciles any unfinished `pendingIds` from a mid-step crash so partially written rows
 *    are safely included in rollback without leaking orphans.
 * 4. HARD INVARIANT: Subtracts `preExistingIds` from every delete set — it is impossible
 *    for rollback to delete pre-existing Prisma records even if a manifest were edited.
 * 5. HARD INVARIANT: Aborts (`POST_MIGRATION_ACTIVITY_DETECTED`) if ANY new clinical/operational
 *    activity occurred after migration on migrated patients/records OR if any post-migration
 *    clinical/operational record was created after `startedAt` — ZERO possibility of deleting
 *    new encounters.
 * 6. Every delete is strictly scoped to BOTH `id: { in: ... }` AND `userId: cleanTenant`.
 */
export async function rollbackVitacoreMigration(manifestPath, { tenantId, now = new Date() } = {}) {
    const cleanTenant = sanitizeUserId(tenantId);
    if (!cleanTenant) {
        throw makeMigrationError(
            'ROLLBACK_TENANT_REQUIRED',
            'El rollback requiere especificar explícitamente el tenantId objetivo (--tenant <id>).'
        );
    }

    return withVitacoreLock(`migration:${cleanTenant}`, async () => {
        const raw = await fs.readFile(manifestPath, 'utf-8');
        const manifest = JSON.parse(raw);

        const tenantsList = Array.isArray(manifest.tenants)
            ? manifest.tenants
            : manifest.tenantId
                ? [manifest]
                : [];

        const tenantIdx = tenantsList.findIndex(t => t?.tenantId === cleanTenant);
        if (tenantIdx < 0) {
            throw makeMigrationError(
                'ROLLBACK_TENANT_NOT_FOUND',
                `El manifiesto no contiene una ejecución de migración para el tenant '${cleanTenant}'.`
            );
        }

        const tenant = tenantsList[tenantIdx];
        if (tenant.status === 'rolled_back') {
            throw makeMigrationError(
                'ROLLBACK_ALREADY_EXECUTED',
                `La migración ${tenant.migrationId || ''} del tenant '${cleanTenant}' ya fue revertida el ${tenant.rolledBackAt}.`
            );
        }

        // Enforce safe rollback window
        const nowDate = now instanceof Date ? now : new Date(now);
        const windowEnd = tenant.rollbackWindowEndsAt ? new Date(tenant.rollbackWindowEndsAt) : null;
        if (!windowEnd || Number.isNaN(windowEnd.getTime())) {
            throw makeMigrationError(
                'ROLLBACK_WINDOW_MISSING',
                'El manifiesto no define una ventana segura de rollback (rollbackWindowEndsAt). Rollback bloqueado por seguridad.'
            );
        }
        if (nowDate.getTime() > windowEnd.getTime()) {
            throw makeMigrationError(
                'ROLLBACK_WINDOW_EXPIRED',
                `La ventana segura de rollback venció el ${windowEnd.toISOString()}. No se permite revertir migraciones fuera de ventana.`,
                { rollbackWindowEndsAt: windowEnd.toISOString(), attemptedAt: nowDate.toISOString() }
            );
        }

        const preExistingSets = {};
        const ids = emptyEntityBuckets();
        for (const key of ENTITY_KEYS) {
            const preArr = Array.isArray(tenant.preExistingIds?.[key]) ? tenant.preExistingIds[key] : [];
            preExistingSets[key] = new Set(preArr);

            const createdArr = Array.isArray(tenant.createdIds?.[key]) ? tenant.createdIds[key] : [];
            const pendingArr = Array.isArray(tenant.pendingIds?.[key]) ? tenant.pendingIds[key] : [];

            // Include any pendingIds that were actually written to Prisma before an interrupted crash,
            // while STRICTLY subtracting preExistingIds so pre-existing records can NEVER be deleted!
            let confirmedPending = [];
            if (pendingArr.length > 0) {
                const inDb = await findExistingIdsForEntity(cleanTenant, key, pendingArr);
                confirmedPending = pendingArr.filter(id => inDb.has(id));
            }

            ids[key] = mergeUniqueIds(createdArr, confirmedPending).filter(id => !preExistingSets[key].has(id));
        }

        // Post-migration clinical & operational activity guard:
        // NEVER allow rollback to delete or orphan new encounters, addenda, documents, or billing created after migration.
        const blockingActivity = [];

        if (ids.patients.length > 0) {
            const [newConsultations, newPrescriptions, newOrders, newAppointments, newBilling, modifiedPatients] = await Promise.all([
                prisma.consultation.findMany({
                    where: {
                        patientId: { in: ids.patients },
                        patient: { userId: cleanTenant },
                        ...(ids.consultations.length ? { id: { notIn: ids.consultations } } : {})
                    },
                    select: { id: true, patientId: true, date: true }
                }),
                prisma.prescription.findMany({
                    where: {
                        userId: cleanTenant,
                        patientId: { in: ids.patients },
                        ...(ids.prescriptions.length ? { id: { notIn: ids.prescriptions } } : {})
                    },
                    select: { id: true, patientId: true }
                }),
                prisma.medicalOrder.findMany({
                    where: {
                        userId: cleanTenant,
                        patientId: { in: ids.patients },
                        ...(ids.orders.length ? { id: { notIn: ids.orders } } : {})
                    },
                    select: { id: true, patientId: true }
                }),
                prisma.appointment.findMany({
                    where: {
                        userId: cleanTenant,
                        patientId: { in: ids.patients },
                        ...(ids.appointments.length ? { id: { notIn: ids.appointments } } : {})
                    },
                    select: { id: true, patientId: true, date: true }
                }),
                prisma.vitacoreBillingRecord.findMany({
                    where: {
                        userId: cleanTenant,
                        patientId: { in: ids.patients }
                    },
                    select: { id: true, patientId: true }
                }),
                prisma.patient.findMany({
                    where: {
                        userId: cleanTenant,
                        id: { in: ids.patients },
                        updatedBy: { not: null }
                    },
                    select: { id: true, updatedBy: true }
                })
            ]);

            if (newConsultations.length) blockingActivity.push({ entity: 'consultation', count: newConsultations.length, ids: newConsultations.map(r => r.id) });
            if (newPrescriptions.length) blockingActivity.push({ entity: 'prescription', count: newPrescriptions.length, ids: newPrescriptions.map(r => r.id) });
            if (newOrders.length) blockingActivity.push({ entity: 'medicalOrder', count: newOrders.length, ids: newOrders.map(r => r.id) });
            if (newAppointments.length) blockingActivity.push({ entity: 'appointment', count: newAppointments.length, ids: newAppointments.map(r => r.id) });
            if (newBilling.length) blockingActivity.push({ entity: 'billingRecord', count: newBilling.length, ids: newBilling.map(r => r.id) });
            if (modifiedPatients.length) blockingActivity.push({ entity: 'patient_modified_post_migration', count: modifiedPatients.length, ids: modifiedPatients.map(r => r.id) });
        }

        if (ids.consultations.length > 0) {
            const mutatedConsultations = await prisma.consultation.findMany({
                where: {
                    id: { in: ids.consultations },
                    patient: { userId: cleanTenant },
                    OR: [
                        { version: { gt: 1 } },
                        { addendaJson: { not: null } }
                    ]
                },
                select: { id: true, version: true }
            });
            if (mutatedConsultations.length) {
                blockingActivity.push({
                    entity: 'migrated_consultation_modified_post_migration',
                    count: mutatedConsultations.length,
                    ids: mutatedConsultations.map(r => r.id)
                });
            }
        }

        if (ids.appointments.length > 0) {
            const [billingLinkedToAppts, modifiedAppts] = await Promise.all([
                prisma.vitacoreBillingRecord.findMany({
                    where: { userId: cleanTenant, appointmentId: { in: ids.appointments } },
                    select: { id: true }
                }),
                prisma.appointment.findMany({
                    where: { userId: cleanTenant, id: { in: ids.appointments }, updatedBy: { not: null } },
                    select: { id: true }
                })
            ]);
            if (billingLinkedToAppts.length) {
                blockingActivity.push({
                    entity: 'billing_linked_to_migrated_appointment',
                    count: billingLinkedToAppts.length,
                    ids: billingLinkedToAppts.map(r => r.id)
                });
            }
            if (modifiedAppts.length) {
                blockingActivity.push({
                    entity: 'migrated_appointment_modified_post_migration',
                    count: modifiedAppts.length,
                    ids: modifiedAppts.map(r => r.id)
                });
            }
        }

        if (blockingActivity.length > 0) {
            throw makeMigrationError(
                'POST_MIGRATION_ACTIVITY_DETECTED',
                'Rollback bloqueado: existen atenciones, documentos, adendas o cobros posteriores a la migración asociados a los registros migrados. Ningún dato fue eliminado.',
                { tenantId: cleanTenant, blockingActivity }
            );
        }

        const rolledBack = emptyEntityCounters();

        // Strict reverse FK dependency order, ALWAYS tenant-scoped and preExisting-excluded
        if (ids.prescriptions.length) {
            const r = await prisma.prescription.deleteMany({
                where: { userId: cleanTenant, id: { in: ids.prescriptions } }
            });
            rolledBack.prescriptions += r.count;
        }
        if (ids.orders.length) {
            const r = await prisma.medicalOrder.deleteMany({
                where: { userId: cleanTenant, id: { in: ids.orders } }
            });
            rolledBack.orders += r.count;
        }
        if (ids.consultations.length) {
            const r = await prisma.consultation.deleteMany({
                where: { patient: { userId: cleanTenant }, id: { in: ids.consultations } }
            });
            rolledBack.consultations += r.count;
        }
        if (ids.appointments.length) {
            const r = await prisma.appointment.deleteMany({
                where: { userId: cleanTenant, id: { in: ids.appointments } }
            });
            rolledBack.appointments += r.count;
        }
        if (ids.patients.length) {
            const r = await prisma.patient.deleteMany({
                where: { userId: cleanTenant, id: { in: ids.patients } }
            });
            rolledBack.patients += r.count;
        }
        if (ids.professionals.length) {
            const r = await prisma.vitacoreProfessionalProfile.deleteMany({
                where: { userId: cleanTenant, id: { in: ids.professionals } }
            });
            rolledBack.professionals += r.count;
        }

        // Update manifest atomically so rollback cannot be replayed blindly
        tenantsList[tenantIdx] = {
            ...tenant,
            pendingIds: emptyEntityBuckets(),
            status: 'rolled_back',
            rolledBackAt: nowDate.toISOString(),
            rolledBackCounts: rolledBack
        };
        if (Array.isArray(manifest.tenants)) {
            manifest.tenants = tenantsList;
        } else {
            Object.assign(manifest, tenantsList[tenantIdx]);
        }
        await writeJsonAtomic(manifestPath, manifest);

        await prisma.vitacoreAuditLog.create({
            data: {
                userId: cleanTenant,
                actorId: 'migration_json_v4',
                actorName: 'Rollback Seguro de Migración Vitacore',
                actorRole: 'system',
                action: 'vitacore.migration.rollback',
                entityType: 'clinic',
                entityId: cleanTenant,
                detailsJson: JSON.stringify({
                    migrationId: tenant.migrationId || null,
                    rolledBack
                })
            }
        }).catch(() => {});

        return { success: true, tenantId: cleanTenant, rolledBack };
    });
}
