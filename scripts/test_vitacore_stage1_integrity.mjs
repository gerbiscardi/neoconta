import assert from 'assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { SignJWT } from 'jose';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitacore-stage1-'));
const dbFile = path.join(tmpDir, 'test_vitacore.db');
const dataDir = path.join(tmpDir, 'data');
const usersJsonPath = path.join(dataDir, 'users.json');
const jwtSecret = 'test-vitacore-stage1-super-secret-jwt-key-32-chars-minimum';

process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;
process.env.NEOCONTA_DATA_DIR = dataDir;
process.env.USERS_JSON_PATH = usersJsonPath;
process.env.JWT_SECRET = jwtSecret;

// Push Prisma schema to isolated test DB (NEVER touches workspace DB)
execSync('npx prisma db push --skip-generate --accept-data-loss', {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe'
});

const { default: prisma } = await import('../lib/db.js');
const { hashPassword } = await import('../lib/auth.js');
const {
    migrateTenantVitacoreJsonToPrisma,
    rollbackVitacoreMigration
} = await import('../lib/vitacore/migrationService.js');

const patientsRoute = await import('../app/api/vitacore/patients/route.js');
const consultationsRoute = await import('../app/api/vitacore/consultations/route.js');
const prescriptionsRoute = await import('../app/api/vitacore/prescriptions/route.js');
const ordersRoute = await import('../app/api/vitacore/orders/route.js');
const validateRoute = await import('../app/api/vitacore/prescriptions/validate/route.js');

async function makeSessionCookie(user) {
    const token = await new SignJWT({ id: user.id, role: user.role, email: user.email, nombre: user.nombre })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(new TextEncoder().encode(jwtSecret));
    return `neoconta_session=${token}`;
}

function makeReq(urlPath, { method = 'GET', cookie = '', body = undefined } = {}) {
    const headers = new Headers();
    if (cookie) headers.set('cookie', cookie);
    if (body !== undefined) headers.set('content-type', 'application/json');
    return new Request(`http://localhost:3000${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
}

let passed = 0;
function ok(label) {
    passed++;
    console.log(`  ✓ PASS: ${label}`);
}

try {
    console.log('==========================================================');
    console.log(' NEOCONTA FASE 4 — ETAPA 1: INTEGRIDAD CLÍNICA Y MIGRACIÓN');
    console.log('==========================================================\n');

    const pwHash = await hashPassword('TestPass#2026');
    const clinicA = await prisma.user.create({
        data: { id: 'clinic_a', nombre: 'Clínica Alpha', email: 'alpha@test.local', password: pwHash, role: 'cliente', status: 'active' }
    });
    const clinicB = await prisma.user.create({
        data: { id: 'clinic_b', nombre: 'Clínica Beta', email: 'beta@test.local', password: pwHash, role: 'cliente', status: 'active' }
    });
    const profA = await prisma.user.create({
        data: { id: 'prof_a', nombre: 'Dra. Ana Pérez', email: 'ana@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'clinic_a', status: 'active' }
    });
    const profA2 = await prisma.user.create({
        data: { id: 'prof_a2', nombre: 'Dr. Luis Gómez', email: 'luis@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'clinic_a', status: 'active' }
    });
    const recepA = await prisma.user.create({
        data: { id: 'recep_a', nombre: 'Sofía Recepción', email: 'recep@test.local', password: pwHash, role: 'vitacore-receptionist', parentId: 'clinic_a', status: 'active' }
    });
    const adminA = await prisma.user.create({
        data: { id: 'admin_a', nombre: 'Carlos Administración', email: 'admin@test.local', password: pwHash, role: 'vitacore-admin', parentId: 'clinic_a', status: 'active' }
    });
    const saasOwner = await prisma.user.create({
        data: { id: 'saas_owner', nombre: 'Owner Comercial', email: 'owner@test.local', password: pwHash, role: 'owner', status: 'active' }
    });

    await prisma.vitacoreProfessionalProfile.create({
        data: {
            userId: 'clinic_a',
            accountId: 'prof_a',
            role: 'vitacore-professional',
            nombre: 'Dra. Ana Pérez',
            email: 'ana@test.local',
            specialty: 'medicina_general',
            matricula: 'MN-98765',
            matriculaTipo: 'MN',
            matriculaVerified: true,
            canPrescribe: true,
            canOrderStudies: true,
            canSignClinicalNotes: true,
            status: 'active'
        }
    });
    await prisma.vitacoreProfessionalProfile.create({
        data: {
            userId: 'clinic_a',
            accountId: 'prof_a2',
            role: 'vitacore-professional',
            nombre: 'Dr. Luis Gómez',
            email: 'luis@test.local',
            specialty: 'kinesiologia',
            matricula: 'MP-54321',
            canPrescribe: false,
            canOrderStudies: false,
            canSignClinicalNotes: true,
            status: 'active'
        }
    });

    const cookies = {
        clinicA: await makeSessionCookie(clinicA),
        clinicB: await makeSessionCookie(clinicB),
        profA: await makeSessionCookie(profA),
        profA2: await makeSessionCookie(profA2),
        recepA: await makeSessionCookie(recepA),
        adminA: await makeSessionCookie(adminA),
        owner: await makeSessionCookie(saasOwner)
    };

    // --- 1. Legacy JSON -> Prisma Migration, Idempotency & Rollback ---
    console.log('1. Migración JSON -> Prisma idempotente, con conflictos y rollback reversible:');
    const legacyDir = path.join(dataDir, 'users', 'clinic_a', 'vitacore');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'patients.json'), JSON.stringify([
        {
            id: 'leg_pat_1',
            name: 'Juan Histórico',
            dni: '28.111.222',
            phone: '1155550001',
            obraSocial: 'OSDE',
            consultations: [
                { id: 'leg_cons_1', date: '2025-10-01T10:00:00Z', reason: 'Control anual', observations: 'PA 120/80', professionalId: 'prof_a', professionalName: 'Dra. Ana Pérez' }
            ]
        }
    ], null, 2));
    await fs.writeFile(path.join(legacyDir, 'appointments.json'), JSON.stringify([
        { id: 'leg_app_1', patientId: 'leg_pat_1', patientName: 'Juan Histórico', patientPhone: '1155550001', date: '2025-10-01', time: '10:00', status: 'atendido' }
    ], null, 2));
    await fs.writeFile(path.join(legacyDir, 'prescriptions.json'), JSON.stringify([
        { id: 'leg_rx_1', hash: 'a'.repeat(64), patientId: 'leg_pat_1', patientName: 'Juan Histórico', patientDni: '28.111.222', medications: [{ name: 'Enalapril 10mg', dosage: '1/día' }], issuedAt: '2025-10-01T10:30:00Z', status: 'activa' }
    ], null, 2));
    await fs.writeFile(path.join(legacyDir, 'orders.json'), JSON.stringify([
        { id: 'leg_ord_1', hash: 'b'.repeat(64), patientId: 'leg_pat_1', patientName: 'Juan Histórico', patientDni: '28.111.222', studies: [{ name: 'Hemograma completo', loincCode: '58410-2' }], issuedAt: '2025-10-01T10:35:00Z', status: 'emitida' }
    ], null, 2));

    const dryRep = await migrateTenantVitacoreJsonToPrisma('clinic_a', { dryRun: true });
    assert.equal(dryRep.migrated.patients, 1);
    assert.equal(dryRep.migrated.consultations, 1);
    assert.equal(await prisma.patient.count({ where: { userId: 'clinic_a' } }), 0);
    ok('Dry-run simula migración completa sin escribir en SQLite');

    const run1 = await migrateTenantVitacoreJsonToPrisma('clinic_a', { dryRun: false });
    assert.equal(run1.migrated.patients, 1);
    assert.equal(run1.migrated.consultations, 1);
    assert.equal(run1.migrated.appointments, 1);
    assert.equal(run1.migrated.prescriptions, 1);
    assert.equal(run1.migrated.orders, 1);
    assert.equal(run1.reconciliation.allJsonCovered, true);
    ok('Migración real transfiere pacientes, evoluciones, turnos, recetas y órdenes a Prisma');

    const run2 = await migrateTenantVitacoreJsonToPrisma('clinic_a', { dryRun: false });
    assert.equal(run2.migrated.patients, 0);
    assert.equal(run2.migrated.consultations, 0);
    assert.equal(run2.skippedExisting.patients, 1);
    assert.equal(run2.skippedExisting.consultations, 1);
    ok('Re-ejecución de migración es estrictamente idempotente (0 duplicados)');

    const manifestPath = path.join(tmpDir, 'manifest.json');
    await fs.writeFile(manifestPath, JSON.stringify({ tenants: [run1] }, null, 2));
    const rb = await rollbackVitacoreMigration(manifestPath);
    assert.equal(rb.success, true);
    assert.equal(rb.rolledBack.patients, 1);
    assert.equal(rb.rolledBack.consultations, 1);
    assert.equal(await prisma.patient.count({ where: { userId: 'clinic_a' } }), 0);
    // Verify legacy JSON still intact after migration & rollback
    const legacyStillExists = JSON.parse(await fs.readFile(path.join(legacyDir, 'patients.json'), 'utf-8'));
    assert.equal(legacyStillExists.length, 1);
    ok('Rollback revierte únicamente registros migrados preservando archivos históricos JSON');

    // Re-run migration so historical data is present for subsequent tests
    await migrateTenantVitacoreJsonToPrisma('clinic_a', { dryRun: false });

    // --- 2. Patients CRUD, Duplicate DNI, Dual PUT compatibility & Logical Archive ---
    console.log('\n2. Pacientes: deduplicación por DNI normalizado, PUT dual y archivado lógico:');
    const pCreate = await patientsRoute.POST(makeReq('/api/vitacore/patients', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            patient: {
                name: 'María Clínica',
                dni: '35.123.456',
                birthDate: '1988-04-12',
                phone: '1155559999',
                obraSocial: 'Swiss Medical',
                importantDetails: 'Alergia a penicilina',
                allergies: [{ substance: 'Penicilina', severity: 'alta' }]
            }
        }
    }));
    const pCreateJson = await pCreate.json();
    assert.equal(pCreate.status, 200);
    const patId = pCreateJson.patient.id;
    ok('Alta de paciente en Prisma con alergias estructuradas');

    const dupCreate = await patientsRoute.POST(makeReq('/api/vitacore/patients', {
        method: 'POST',
        cookie: cookies.recepA,
        body: { patient: { name: 'Duplicado', dni: '35123456' } }
    }));
    assert.equal(dupCreate.status, 409);
    ok('Prevención de duplicados por DNI normalizado (35.123.456 vs 35123456 -> 409)');

    // Test PUT with `{ patientId, updatedData }` (the exact shape the detail form sent!)
    const putFlat = await patientsRoute.PUT(makeReq('/api/vitacore/patients', {
        method: 'PUT',
        cookie: cookies.recepA,
        body: {
            patientId: patId,
            updatedData: { phone: '1144448888', importantDetails: 'INTENTO RECEPCION BORRAR ALERGIA' }
        }
    }));
    assert.equal(putFlat.status, 200);
    const dbPatAfterRecep = await prisma.patient.findUnique({ where: { id: patId } });
    assert.equal(dbPatAfterRecep.phone, '1144448888');
    assert.equal(dbPatAfterRecep.importantDetails, 'Alergia a penicilina');
    ok('PUT soporta { patientId, updatedData } y protege campos clínicos frente a recepción');

    // Test PUT with `{ patient: { id, ... } }`
    const putNested = await patientsRoute.PUT(makeReq('/api/vitacore/patients', {
        method: 'PUT',
        cookie: cookies.profA,
        body: { patient: { id: patId, obraSocial: 'OSDE 310' } }
    }));
    assert.equal(putNested.status, 200);
    assert.equal((await putNested.json()).patient.obraSocial, 'OSDE 310');
    ok('PUT mantiene compatibilidad con { patient: { id, ... } }');

    // --- 3. Consultations in Prisma, Versioning, Closed Immutability, Addenda & Logical Annulment ---
    console.log('\n3. Evoluciones clínicas en Prisma, versiones, cierre inmutable y adendas:');
    const draftRes = await consultationsRoute.POST(makeReq('/api/vitacore/consultations', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            patientId: patId,
            consultation: {
                reason: 'Control hipertensión',
                observations: 'Borrador inicial TA 135/85',
                status: 'borrador',
                vitals: { systolic: 135, diastolic: 85, heartRate: 72 },
                professionalId: 'prof_a'
            }
        }
    }));
    const draftJson = await draftRes.json();
    assert.equal(draftRes.status, 201);
    assert.equal(draftJson.consultation.status, 'borrador');
    assert.equal(draftJson.consultation.professionalMatricula, 'MN-98765');
    const consId = draftJson.consultation.id;
    ok('Creación de evolución en borrador con matrícula resuelta desde servidor');

    // Confirm it appears immediately inside patient ficha
    const fichaRes = await patientsRoute.GET(makeReq(`/api/vitacore/patients?patientId=${patId}`, { cookie: cookies.profA }));
    const fichaJson = await fichaRes.json();
    assert.equal(fichaRes.status, 200);
    assert.equal(fichaJson.patient.consultations.length, 1);
    assert.equal(fichaJson.patient.consultations[0].id, consId);
    ok('Evolución creada en Prisma aparece inmediatamente en la ficha del paciente');

    // Update draft & close -> version increments to 2 and snapshot stored
    const closeRes = await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT',
        cookie: cookies.profA,
        body: {
            patientId: patId,
            consultationId: consId,
            action: 'close',
            updatedData: { observations: 'TA controlada 130/80, continuar losartán 50mg' }
        }
    }));
    const closeJson = await closeRes.json();
    assert.equal(closeRes.status, 200);
    assert.equal(closeJson.consultation.status, 'cerrada');
    assert.equal(closeJson.consultation.version, 2);
    assert.equal(closeJson.consultation.versionHistory.length, 1);
    assert.equal(closeJson.consultation.versionHistory[0].snapshot.observations, 'Borrador inicial TA 135/85');
    ok('Cierre de evolución guarda snapshot de versión previa y fija closedAt/closedBy');

    // Attempt direct edit of closed consultation -> MUST fail 409!
    const tamperClosed = await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT',
        cookie: cookies.profA,
        body: {
            patientId: patId,
            consultationId: consId,
            updatedData: { observations: 'Texto adulterado post-cierre' }
        }
    }));
    assert.equal(tamperClosed.status, 409);
    ok('Evolución cerrada bloquea sobrescritura directa (409 Conflict)');

    // Append addendum -> succeeds while preserving original text
    const addRes = await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT',
        cookie: cookies.profA,
        body: {
            patientId: patId,
            consultationId: consId,
            action: 'add_addendum',
            addendum: { type: 'resultado_estudio', text: 'Laboratorio recibido: glucemia 92 mg/dL.' }
        }
    }));
    const addJson = await addRes.json();
    assert.equal(addRes.status, 200);
    assert.equal(addJson.consultation.observations, 'TA controlada 130/80, continuar losartán 50mg');
    assert.equal(addJson.consultation.addenda.length, 1);
    assert.equal(addJson.consultation.addenda[0].authorMatricula, 'MN-98765');
    ok('Adenda clínica se agrega de forma inmutable sin alterar texto original');

    // DELETE consultation -> logical annulment, NEVER physical deletion
    const delCons = await consultationsRoute.DELETE(makeReq(`/api/vitacore/consultations?patientId=${patId}&consultationId=${consId}&reason=Error+de+paciente`, {
        method: 'DELETE',
        cookie: cookies.profA
    }));
    assert.equal(delCons.status, 200);
    const stillInDb = await prisma.consultation.findUnique({ where: { id: consId } });
    assert.ok(stillInDb);
    assert.equal(stillInDb.status, 'anulada');
    assert.equal(stillInDb.observations, 'TA controlada 130/80, continuar losartán 50mg');
    ok('DELETE de evolución realiza anulación lógica preservando historia clínica');

    // DELETE patient -> logical archive, NEVER physical deletion
    const delPat = await patientsRoute.DELETE(makeReq(`/api/vitacore/patients?patientId=${patId}`, {
        method: 'DELETE',
        cookie: cookies.profA
    }));
    assert.equal(delPat.status, 200);
    const archivedInDb = await prisma.patient.findUnique({ where: { id: patId } });
    assert.equal(archivedInDb.status, 'archived');
    const restoredPat = await patientsRoute.PUT(makeReq('/api/vitacore/patients', {
        method: 'PUT',
        cookie: cookies.profA,
        body: { patientId: patId, action: 'restore' }
    }));
    assert.equal(restoredPat.status, 200);
    assert.equal((await restoredPat.json()).patient.status, 'active');
    ok('DELETE de paciente archiva lógicamente sin destruir datos y permite reactivación');

    // --- 4. Prescriber Spoofing Prevention, Granular Permissions & Role Separation ---
    console.log('\n4. Atribución verificada de documentos, permisos clínicos y separación de roles:');
    // Spoofing another professionalId MUST be rejected with 403
    const spoofRx = await prescriptionsRoute.POST(makeReq('/api/vitacore/prescriptions', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            prescription: {
                patientId: patId,
                professionalId: 'prof_a2',
                professionalName: 'Dr. Falso Inventado',
                professionalMatricula: 'MN-00000',
                medications: [{ name: 'Amoxicilina 500mg', dosage: 'c/8h', quantity: '1' }]
            }
        }
    }));
    assert.equal(spoofRx.status, 403);
    ok('Rechaza suplantación de identidad de prescriptor enviada desde el navegador (403)');

    // Professional without prescribing rights (`canPrescribe: false`) MUST be rejected
    const noPrescRights = await prescriptionsRoute.POST(makeReq('/api/vitacore/prescriptions', {
        method: 'POST',
        cookie: cookies.profA2,
        body: {
            prescription: {
                patientId: patId,
                medications: [{ name: 'Ibuprofeno 600mg', dosage: 'c/8h', quantity: '1' }]
            }
        }
    }));
    assert.equal(noPrescRights.status, 403);
    ok('Bloquea emisión de receta a profesional sin permiso efectivo canPrescribe (403)');

    // Valid prescription ignores fake name/matricula from client and stores authoritative DB values
    const validRx = await prescriptionsRoute.POST(makeReq('/api/vitacore/prescriptions', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            prescription: {
                patientId: patId,
                professionalName: 'Dr. Trucho',
                professionalMatricula: 'FAKE-999',
                medications: [{ name: 'Paracetamol 500mg', dosage: 'c/8h', quantity: '1' }]
            }
        }
    }));
    const validRxJson = await validRx.json();
    assert.equal(validRx.status, 201);
    assert.equal(validRxJson.prescription.professionalName, 'Dra. Ana Pérez');
    assert.equal(validRxJson.prescription.professionalMatricula, 'MN-98765');
    assert.equal(validRxJson.prescription.documentCategory, 'documento_clinico_interno');
    assert.equal(validRxJson.prescription.regulatoryStatus, 'interno_no_homologado');
    ok('Receta en Prisma usa identidad/matrícula verificada en BD y declara categoría interna no homologada');

    // Public validation resolves Prisma prescription and includes regulatory disclaimer
    const valRes = await validateRoute.GET(makeReq(`/api/vitacore/prescriptions/validate?id=${validRxJson.prescription.id}&token=${encodeURIComponent(validRxJson.prescription.validateToken)}`));
    const valJson = await valRes.json();
    assert.equal(valRes.status, 200);
    assert.equal(valJson.isValid, true);
    assert.equal(valJson.documentCategory, 'documento_clinico_interno');
    assert.ok(valJson.regulatoryDisclaimer.includes('NO sustituye'));
    ok('Validación QR lee desde Prisma y aclara explícitamente alcance interno no homologado');

    // Commercial SaaS Owner blocked from Vitacore health data
    assert.equal((await patientsRoute.GET(makeReq('/api/vitacore/patients?userId=clinic_a', { cookie: cookies.owner }))).status, 403);
    assert.equal((await consultationsRoute.GET(makeReq('/api/vitacore/consultations?userId=clinic_a', { cookie: cookies.owner }))).status, 403);
    assert.equal((await prescriptionsRoute.GET(makeReq('/api/vitacore/prescriptions?userId=clinic_a', { cookie: cookies.owner }))).status, 403);
    ok('Owner comercial de NeoConta bloqueado (403) en rutas sanitarias');

    // Vitacore Admin blocked from private clinical notes/prescriptions/orders, receives sanitized patient demographics
    assert.equal((await consultationsRoute.GET(makeReq('/api/vitacore/consultations', { cookie: cookies.adminA }))).status, 403);
    assert.equal((await prescriptionsRoute.GET(makeReq('/api/vitacore/prescriptions', { cookie: cookies.adminA }))).status, 403);
    assert.equal((await ordersRoute.GET(makeReq('/api/vitacore/orders', { cookie: cookies.adminA }))).status, 403);
    const adminPatView = await (await patientsRoute.GET(makeReq(`/api/vitacore/patients?patientId=${patId}`, { cookie: cookies.adminA }))).json();
    assert.equal(adminPatView.patient.clinicalAccessRestricted, true);
    assert.equal(adminPatView.patient.importantDetails, undefined);
    assert.deepEqual(adminPatView.patient.consultations, []);
    ok('Rol administración (vitacore-admin) sin acceso a evoluciones ni datos clínicos privados');

    // Audit trail verification
    const auditCount = await prisma.vitacoreAuditLog.count({ where: { userId: 'clinic_a' } });
    assert.ok(auditCount >= 8, `Expected >= 8 audit entries, got ${auditCount}`);
    ok(`Auditoría clínica registrada en VitacoreAuditLog (${auditCount} eventos inmutables)`);

    console.log(`\n==========================================================`);
    console.log(`ETAPA 1 VERIFICADA: ${passed} PRUEBAS APROBADAS | 0 FALLIDAS`);
    console.log(`==========================================================\n`);
} finally {
    await prisma.$disconnect();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
