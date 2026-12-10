import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import prisma from '../db.js';
import { getUsersRootDir, getUserDataDir, getUsersJsonPath, writeJsonAtomic } from '../dataPaths.js';
import { sanitizeUserId } from '../auth.js';
import { normalizeDni } from './permissions.js';

async function readJsonArraySafe(filePath) {
    try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function safeIso(val) {
    if (!val) return new Date().toISOString();
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/**
 * Idempotent, non-destructive, reversible migration from legacy Vitacore JSON files
 * (`patients.json`, `appointments.json`, `prescriptions.json`, `orders.json`, and `users.json`
 * professional metadata) into authoritative Prisma tables.
 *
 * Guarantees:
 * - Never deletes or modifies source JSON files.
 * - Creates a snapshot manifest of created record IDs so `--rollback` can cleanly revert
 *   only records created by a specific migration run.
 * - Reconciles counts, IDs, and reports all conflicts (e.g. duplicate DNI, orphaned patients).
 */
export async function migrateTenantVitacoreJsonToPrisma(tenantId, { dryRun = false } = {}) {
    const cleanTenant = sanitizeUserId(tenantId);
    if (!cleanTenant) {
        throw new Error(`Tenant ID inválido: ${tenantId}`);
    }

    const vitacoreDir = path.join(getUserDataDir(cleanTenant), 'vitacore');
    const [jsonPatients, jsonAppointments, jsonPrescriptions, jsonOrders, jsonUsers] = await Promise.all([
        readJsonArraySafe(path.join(vitacoreDir, 'patients.json')),
        readJsonArraySafe(path.join(vitacoreDir, 'appointments.json')),
        readJsonArraySafe(path.join(vitacoreDir, 'prescriptions.json')),
        readJsonArraySafe(path.join(vitacoreDir, 'orders.json')),
        readJsonArraySafe(getUsersJsonPath())
    ]);

    const report = {
        tenantId: cleanTenant,
        dryRun,
        startedAt: new Date().toISOString(),
        sources: {
            patients: jsonPatients.length,
            consultations: jsonPatients.reduce((acc, p) => acc + (Array.isArray(p?.consultations) ? p.consultations.length : 0), 0),
            appointments: jsonAppointments.length,
            prescriptions: jsonPrescriptions.length,
            orders: jsonOrders.length,
            professionals: jsonUsers.filter(u => u?.parentId === cleanTenant && ['vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'].includes(u?.role)).length
        },
        migrated: {
            patients: 0,
            consultations: 0,
            appointments: 0,
            prescriptions: 0,
            orders: 0,
            professionals: 0
        },
        skippedExisting: {
            patients: 0,
            consultations: 0,
            appointments: 0,
            prescriptions: 0,
            orders: 0,
            professionals: 0
        },
        createdIds: {
            patients: [],
            consultations: [],
            appointments: [],
            prescriptions: [],
            orders: [],
            professionals: []
        },
        conflicts: [],
        reconciliation: {}
    };

    // Map legacy patient ID -> authoritative Prisma patient ID
    const patientIdMap = new Map();
    const knownPatientIds = new Set();

    // 1. Migrate Patients + Embedded Consultations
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

        let targetPatientId = existing?.id || String(jp.id || crypto.randomUUID());

        if (existing) {
            report.skippedExisting.patients++;
        } else {
            if (!dryRun) {
                const created = await prisma.patient.create({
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
                        createdBy: 'migration_json_v4'
                    }
                });
                targetPatientId = created.id;
            }
            report.migrated.patients++;
            report.createdIds.patients.push(targetPatientId);
        }

        if (jp.id) patientIdMap.set(String(jp.id), targetPatientId);
        patientIdMap.set(targetPatientId, targetPatientId);
        knownPatientIds.add(targetPatientId);

        // Migrate embedded consultations for this patient
        const consultations = Array.isArray(jp.consultations) ? jp.consultations : [];
        for (const jc of consultations) {
            if (!jc) continue;
            const cId = String(jc.id || `cons_mig_${crypto.randomBytes(6).toString('hex')}`);
            const existingCons = await prisma.consultation.findUnique({ where: { id: cId } });
            if (existingCons) {
                report.skippedExisting.consultations++;
                continue;
            }

            if (!dryRun) {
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
                        closedBy: jc.professionalId || 'migration_json_v4',
                        closedByName: jc.professionalName || 'Migración histórica',
                        isError: jc.isError === true
                    }
                });
            }
            report.migrated.consultations++;
            report.createdIds.consultations.push(cId);
        }
    }

    // 2. Migrate Appointments
    for (const ja of jsonAppointments) {
        if (!ja || !ja.date || !ja.time) {
            report.conflicts.push({ entity: 'appointment', id: ja?.id || null, reason: 'Turno sin fecha u hora válida' });
            continue;
        }
        const aId = String(ja.id || `app_mig_${crypto.randomBytes(6).toString('hex')}`);
        const existingApp = await prisma.appointment.findUnique({ where: { id: aId } });
        if (existingApp) {
            report.skippedExisting.appointments++;
            continue;
        }

        const mappedPatientId = ja.patientId ? (patientIdMap.get(String(ja.patientId)) || String(ja.patientId)) : null;
        if (!dryRun) {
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
                    createdBy: 'migration_json_v4'
                }
            });
        }
        report.migrated.appointments++;
        report.createdIds.appointments.push(aId);
    }

    // 3. Migrate Prescriptions
    for (const jr of jsonPrescriptions) {
        if (!jr || !jr.id) {
            report.conflicts.push({ entity: 'prescription', id: jr?.id || null, reason: 'Receta sin identificador' });
            continue;
        }
        const existingRx = await prisma.prescription.findUnique({ where: { id: String(jr.id) } });
        if (existingRx) {
            report.skippedExisting.prescriptions++;
            continue;
        }

        let resolvedPatientId = jr.patientId ? (patientIdMap.get(String(jr.patientId)) || String(jr.patientId)) : null;
        if (resolvedPatientId) {
            const pExists = knownPatientIds.has(resolvedPatientId) || Boolean(await prisma.patient.findFirst({ where: { id: resolvedPatientId, userId: cleanTenant } }));
            if (!pExists) {
                // Ensure referential integrity by creating placeholder archived/active patient if orphaned in JSON
                if (!dryRun) {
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
                            createdBy: 'migration_json_v4_orphan_recovery'
                        }
                    });
                }
                knownPatientIds.add(resolvedPatientId);
                report.migrated.patients++;
                report.createdIds.patients.push(resolvedPatientId);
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

        if (!dryRun) {
            await prisma.prescription.create({
                data: {
                    id: String(jr.id),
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
        }
        report.migrated.prescriptions++;
        report.createdIds.prescriptions.push(String(jr.id));
    }

    // 4. Migrate Medical Orders
    for (const jo of jsonOrders) {
        if (!jo || !jo.id) {
            report.conflicts.push({ entity: 'order', id: jo?.id || null, reason: 'Orden médica sin identificador' });
            continue;
        }
        const existingOrd = await prisma.medicalOrder.findUnique({ where: { id: String(jo.id) } });
        if (existingOrd) {
            report.skippedExisting.orders++;
            continue;
        }

        let resolvedPatientId = jo.patientId ? (patientIdMap.get(String(jo.patientId)) || String(jo.patientId)) : null;
        if (resolvedPatientId) {
            const pExists = knownPatientIds.has(resolvedPatientId) || Boolean(await prisma.patient.findFirst({ where: { id: resolvedPatientId, userId: cleanTenant } }));
            if (!pExists) {
                if (!dryRun) {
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
                            createdBy: 'migration_json_v4_orphan_recovery'
                        }
                    });
                }
                knownPatientIds.add(resolvedPatientId);
                report.migrated.patients++;
                report.createdIds.patients.push(resolvedPatientId);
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

        if (!dryRun) {
            await prisma.medicalOrder.create({
                data: {
                    id: String(jo.id),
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
        }
        report.migrated.orders++;
        report.createdIds.orders.push(String(jo.id));
    }

    // 5. Migrate Professional Profiles from users.json
    const tenantSubUsers = jsonUsers.filter(
        u => u && u.parentId === cleanTenant && ['vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'].includes(u.role)
    );
    for (const su of tenantSubUsers) {
        const existingProf = await prisma.vitacoreProfessionalProfile.findUnique({ where: { accountId: String(su.id) } });
        if (existingProf) {
            report.skippedExisting.professionals++;
            continue;
        }
        if (!dryRun) {
            const createdProf = await prisma.vitacoreProfessionalProfile.create({
                data: {
                    userId: cleanTenant,
                    accountId: String(su.id),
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
                    canManageBilling: su.role === 'vitacore-admin' || su.role === 'vitacore-receptionist',
                    status: su.status || 'active'
                }
            });
            report.createdIds.professionals.push(createdProf.id);
        } else {
            report.createdIds.professionals.push(String(su.id));
        }
        report.migrated.professionals++;
    }

    // 6. Post-migration authoritative count reconciliation
    const [pCount, cCount, aCount, rxCount, ordCount, profCount] = await Promise.all([
        prisma.patient.count({ where: { userId: cleanTenant } }),
        prisma.consultation.count({ where: { patient: { userId: cleanTenant } } }),
        prisma.appointment.count({ where: { userId: cleanTenant } }),
        prisma.prescription.count({ where: { userId: cleanTenant } }),
        prisma.medicalOrder.count({ where: { userId: cleanTenant } }),
        prisma.vitacoreProfessionalProfile.count({ where: { userId: cleanTenant } })
    ]);

    report.reconciliation = {
        prismaTotalsAfter: {
            patients: pCount,
            consultations: cCount,
            appointments: aCount,
            prescriptions: rxCount,
            orders: ordCount,
            professionals: profCount
        },
        allJsonCovered:
            dryRun ||
            (pCount >= report.sources.patients &&
                cCount >= report.sources.consultations &&
                aCount >= report.sources.appointments &&
                rxCount >= report.sources.prescriptions &&
                ordCount >= report.sources.orders)
    };
    report.finishedAt = new Date().toISOString();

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
                    migrated: report.migrated,
                    skippedExisting: report.skippedExisting,
                    conflictsCount: report.conflicts.length
                })
            }
        }).catch(() => {});
    }

    return report;
}

/**
 * Migrates all tenants found in `data/users/` and writes a reversible rollback manifest.
 */
export async function migrateAllVitacoreJsonToPrisma({ dryRun = false, manifestPath = null } = {}) {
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
        const rep = await migrateTenantVitacoreJsonToPrisma(clean, { dryRun });
        tenantReports.push(rep);
    }

    const fullManifest = {
        version: '4.0.0',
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
 * Reversibly rolls back ONLY the exact records created during a previous migration run,
 * using the saved migration manifest. Leaves pre-existing Prisma records and legacy JSON intact.
 */
export async function rollbackVitacoreMigration(manifestPath) {
    const raw = await fs.readFile(manifestPath, 'utf-8');
    const manifest = JSON.parse(raw);
    const rolledBack = {
        prescriptions: 0,
        orders: 0,
        consultations: 0,
        appointments: 0,
        patients: 0,
        professionals: 0
    };

    for (const tenant of manifest.tenants || []) {
        const ids = tenant.createdIds || {};
        // Delete in strict reverse FK dependency order
        if (ids.prescriptions?.length) {
            const r = await prisma.prescription.deleteMany({ where: { id: { in: ids.prescriptions } } });
            rolledBack.prescriptions += r.count;
        }
        if (ids.orders?.length) {
            const r = await prisma.medicalOrder.deleteMany({ where: { id: { in: ids.orders } } });
            rolledBack.orders += r.count;
        }
        if (ids.consultations?.length) {
            const r = await prisma.consultation.deleteMany({ where: { id: { in: ids.consultations } } });
            rolledBack.consultations += r.count;
        }
        if (ids.appointments?.length) {
            const r = await prisma.appointment.deleteMany({ where: { id: { in: ids.appointments } } });
            rolledBack.appointments += r.count;
        }
        if (ids.patients?.length) {
            const r = await prisma.patient.deleteMany({ where: { id: { in: ids.patients } } });
            rolledBack.patients += r.count;
        }
        if (ids.professionals?.length) {
            const r = await prisma.vitacoreProfessionalProfile.deleteMany({ where: { id: { in: ids.professionals } } });
            rolledBack.professionals += r.count;
        }
    }

    return { success: true, rolledBack };
}
