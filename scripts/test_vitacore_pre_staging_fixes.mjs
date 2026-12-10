/**
 * NEOCONTA — FASE 4 VITACORE: PRE-STAGING TARGETED VERIFICATION SUITE
 * Verifies the 3 final pre-staging requirements on strictly isolated temp DB & data dirs:
 *   1. Locks: real >30s operation (32s) + 2 concurrent OS child processes + heartbeat lease renewal + dead-PID recovery
 *   2. ARCA Verification: positive stored fiscal evidence required (NO bare-CAE default 'aprobado', NO history default 'arca')
 *      + safe documentary compatibility for authentic legacy vouchers
 *   3. Migrations: mid-step crash BETWEEN Prisma write and manifest save (WAL recovery),
 *      full identification of created records on resume, direct rollback from crashed state,
 *      and absolute protection of pre-existing and post-migration records.
 */
import assert from 'assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn, execSync } from 'child_process';
import { SignJWT } from 'jose';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitacore-pre-staging-'));
const dbFile = path.join(tmpDir, 'pre_staging.db');
const dataDir = path.join(tmpDir, 'data');
const usersJsonPath = path.join(dataDir, 'users.json');
const jwtSecret = 'test-vitacore-pre-staging-secret-key-min-32-chars-long';

await fs.mkdir(dataDir, { recursive: true });
await fs.writeFile(usersJsonPath, '[]', 'utf-8');

process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;
process.env.NEOCONTA_DATA_DIR = dataDir;
process.env.USERS_JSON_PATH = usersJsonPath;
process.env.JWT_SECRET = jwtSecret;

execSync('npx prisma db push --skip-generate --accept-data-loss', {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe'
});

const { default: prisma } = await import('../lib/db.js');
const { hashPassword } = await import('../lib/auth.js');
const { withVitacoreLock, isPidAlive } = await import('../lib/vitacore/vitacoreLocker.js');
const { getInvoiceHistoryPath } = await import('../lib/dataPaths.js');
const {
    migrateTenantVitacoreJsonToPrisma,
    rollbackVitacoreMigration
} = await import('../lib/vitacore/migrationService.js');

const billingRoute = await import('../app/api/vitacore/billing/route.js');
const patientsRoute = await import('../app/api/vitacore/patients/route.js');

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

function runWorker(workerScriptPath, workerEnv) {
    return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [workerScriptPath], {
            cwd: process.cwd(),
            env: { ...process.env, ...workerEnv },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', d => { stdout += d.toString(); });
        proc.stderr.on('data', d => { stderr += d.toString(); });
        proc.on('close', code => {
            if (code === 0) resolve({ stdout, stderr, pid: proc.pid });
            else reject(new Error(`Worker exited ${code}: ${stderr || stdout}`));
        });
    });
}

let passed = 0;
function ok(label) {
    passed++;
    console.log(`  ✓ PASS: ${label}`);
}

try {
    console.log('==================================================================');
    console.log(' NEOCONTA FASE 4 — VITACORE PRE-STAGING HARDENING VERIFICATION');
    console.log('==================================================================\n');

    // =========================================================================
    // 1. LOCKS: >30s LIVE OPERATION, 2 CONCURRENT OS PROCESSES, HEARTBEAT & DEAD-PID RECOVERY
    // =========================================================================
    console.log('1. Bloqueos: operación >30s con heartbeat, 2 procesos concurrentes y recuperación por PID inactivo:');

    const lockerModuleUrl = new URL('../lib/vitacore/vitacoreLocker.js', import.meta.url).href;

    // 1A. Real >30s operation (32 seconds!) with 2 OS processes:
    //     Process A holds lock for 32s (leaseMs=8s, heartbeat=1s); Process B starts at t=1s and waits.
    //     Process B MUST NEVER steal the lock at 8s or 30s; it may only enter AFTER Process A finishes at >=32s!
    const longWorkerPath = path.join(tmpDir, 'worker_long_lock.mjs');
    await fs.writeFile(longWorkerPath, `
import fs from 'fs/promises';
import { withVitacoreLock } from ${JSON.stringify(lockerModuleUrl)};

const role = process.env.WORKER_ROLE;
const holdMs = Number(process.env.HOLD_MS || 0);
const resultFile = process.env.RESULT_FILE;
const lockKey = process.env.LOCK_KEY;

if (role === 'waiter') {
    await new Promise(r => setTimeout(r, 1000));
}

const attemptStart = Date.now();
await withVitacoreLock(lockKey, async () => {
    const enteredAt = Date.now();
    if (holdMs > 0) {
        await new Promise(r => setTimeout(r, holdMs));
    }
    const exitedAt = Date.now();
    await fs.writeFile(resultFile, JSON.stringify({ role, pid: process.pid, attemptStart, enteredAt, exitedAt }), 'utf-8');
}, { timeoutMs: 45000, leaseMs: 8000, heartbeatIntervalMs: 1000 });
`, 'utf-8');

    const lockKeyLong = 'pre_staging_long_32s_lock';
    const resAFile = path.join(tmpDir, 'long_a.json');
    const resBFile = path.join(tmpDir, 'long_b.json');
    const expectedLockHash = crypto.createHash('sha256').update(lockKeyLong).digest('hex').slice(0, 32);
    const expectedLockPath = path.join(dataDir, '.vitacore_locks', `${expectedLockHash}.lock`);

    const pA = runWorker(longWorkerPath, {
        NEOCONTA_DATA_DIR: dataDir,
        WORKER_ROLE: 'holder',
        HOLD_MS: '32000',
        RESULT_FILE: resAFile,
        LOCK_KEY: lockKeyLong
    });
    const pB = runWorker(longWorkerPath, {
        NEOCONTA_DATA_DIR: dataDir,
        WORKER_ROLE: 'waiter',
        HOLD_MS: '500',
        RESULT_FILE: resBFile,
        LOCK_KEY: lockKeyLong
    });

    // Sample lockfile at t=3s and t=20s and t=31s to verify heartbeat actively renewed lease past 30s
    await new Promise(r => setTimeout(r, 3000));
    const sample1 = JSON.parse(await fs.readFile(expectedLockPath, 'utf-8'));
    await new Promise(r => setTimeout(r, 28000)); // t=31s! (>30s threshold!)
    const sample2 = JSON.parse(await fs.readFile(expectedLockPath, 'utf-8'));
    assert.equal(sample2.pid, sample1.pid, 'Holder PID must STILL own the lock past 30s');
    assert.equal(sample2.token, sample1.token, 'Lock token must NOT have been stolen past 30s');
    assert.ok(sample2.heartbeatMs > sample1.heartbeatMs + 20000, `Heartbeat must renew lease continuously (${sample2.heartbeatMs - sample1.heartbeatMs}ms)`);
    assert.ok(sample2.expiresAt > Date.now(), 'Renewed lease must still be valid past 30s');

    await Promise.all([pA, pB]);
    const rA = JSON.parse(await fs.readFile(resAFile, 'utf-8'));
    const rB = JSON.parse(await fs.readFile(resBFile, 'utf-8'));
    assert.ok(rA.exitedAt - rA.enteredAt >= 31500, `Holder ran ${rA.exitedAt - rA.enteredAt}ms (expected >= 31500ms)`);
    assert.ok(rB.enteredAt >= rA.exitedAt, `Waiter entered at ${rB.enteredAt} BEFORE holder exited at ${rA.exitedAt}!`);
    ok(`Operación >30s (${Math.round((rA.exitedAt - rA.enteredAt) / 1000)}s) renueva vigencia por heartbeat y bloquea proceso concurrente sin robo de lock`);

    // 1B. Two concurrent OS processes racing across 6 critical sections each -> 12 disjoint intervals, 0 lost updates
    const raceWorkerPath = path.join(tmpDir, 'worker_race_lock.mjs');
    const sharedCounterPath = path.join(tmpDir, 'shared_counter.json');
    await fs.writeFile(sharedCounterPath, JSON.stringify({ count: 0, intervals: [] }), 'utf-8');
    await fs.writeFile(raceWorkerPath, `
import fs from 'fs/promises';
import { withVitacoreLock } from ${JSON.stringify(lockerModuleUrl)};

const workerId = process.env.WORKER_ID;
const counterPath = process.env.COUNTER_PATH;
const lockKey = process.env.LOCK_KEY;

for (let i = 0; i < 6; i++) {
    await withVitacoreLock(lockKey, async () => {
        const start = Date.now();
        const cur = JSON.parse(await fs.readFile(counterPath, 'utf-8'));
        await new Promise(r => setTimeout(r, 80));
        cur.count += 1;
        const end = Date.now();
        cur.intervals.push({ workerId, pid: process.pid, start, end });
        await fs.writeFile(counterPath, JSON.stringify(cur), 'utf-8');
    }, { timeoutMs: 20000, leaseMs: 10000, heartbeatIntervalMs: 1000 });
}
`, 'utf-8');

    await Promise.all([
        runWorker(raceWorkerPath, { NEOCONTA_DATA_DIR: dataDir, WORKER_ID: 'W1', COUNTER_PATH: sharedCounterPath, LOCK_KEY: 'race_two_procs' }),
        runWorker(raceWorkerPath, { NEOCONTA_DATA_DIR: dataDir, WORKER_ID: 'W2', COUNTER_PATH: sharedCounterPath, LOCK_KEY: 'race_two_procs' })
    ]);
    const raceResult = JSON.parse(await fs.readFile(sharedCounterPath, 'utf-8'));
    assert.equal(raceResult.count, 12, `Expected 12 atomic increments across 2 OS processes, got ${raceResult.count}`);
    const sortedIntervals = [...raceResult.intervals].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sortedIntervals.length; i++) {
        assert.ok(sortedIntervals[i].start >= sortedIntervals[i - 1].end, 'Detected overlapping critical sections across 2 OS processes!');
    }
    ok('Dos procesos OS concurrentes ejecutan 12 secciones críticas mutuamente excluyentes sin pérdidas ni solapamientos');

    // 1C. Dead-PID crash recovery: create lockfile owned by a confirmed-dead PID -> safely reclaimed
    const deadChildPath = path.join(tmpDir, 'dead_child.mjs');
    await fs.writeFile(deadChildPath, 'process.exit(0);', 'utf-8');
    const deadInfo = await runWorker(deadChildPath, {});
    const deadPid = deadInfo.pid;
    assert.equal(isPidAlive(deadPid), false, 'Exited child PID must not be alive');

    const deadLockKey = 'dead_pid_recovery_key';
    const deadHash = crypto.createHash('sha256').update(deadLockKey).digest('hex').slice(0, 32);
    const deadLockFile = path.join(dataDir, '.vitacore_locks', `${deadHash}.lock`);
    await fs.mkdir(path.dirname(deadLockFile), { recursive: true });
    await fs.writeFile(deadLockFile, JSON.stringify({
        token: 'crashed-token',
        pid: deadPid,
        hostname: os.hostname(),
        key: deadLockKey,
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        heartbeatMs: Date.now(),
        expiresAt: Date.now() + 60000
    }), 'utf-8');

    let reclaimedOk = false;
    await withVitacoreLock(deadLockKey, async () => {
        reclaimedOk = true;
    }, { timeoutMs: 5000 });
    assert.equal(reclaimedOk, true);
    ok('Lock abandonado por proceso caído (PID inactivo) se recupera de forma segura e inmediata');

    // =========================================================================
    // 2. ARCA VERIFICATION: POSITIVE FISCAL EVIDENCE + SAFE LEGACY COMPATIBILITY
    // =========================================================================
    console.log('\n2. Verificación ARCA: evidencia fiscal positiva obligatoria y compatibilidad documental legada:');
    const pwHash = await hashPassword('PreStaging#2026');
    const tenantId = 'ps_clinic_a';
    await prisma.user.create({
        data: { id: tenantId, nombre: 'Clínica Pre-Staging', email: 'ps@test.local', password: pwHash, role: 'cliente', status: 'active' }
    });
    const adminUser = await prisma.user.create({
        data: { id: 'ps_admin', nombre: 'Admin PS', email: 'psadmin@test.local', password: pwHash, role: 'vitacore-admin', parentId: tenantId, status: 'active' }
    });
    const adminCookie = await makeSessionCookie(adminUser);

    const patRes = await patientsRoute.POST(makeReq('/api/vitacore/patients', {
        method: 'POST',
        cookie: await makeSessionCookie({ id: tenantId, role: 'cliente', email: 'ps@test.local', nombre: 'Clínica Pre-Staging' }),
        body: { patient: { name: 'Lucía Fiscal', dni: '33.222.111' } }
    }));
    const pat = (await patRes.json()).patient;

    const createCharge = async (name = 'Consulta Fiscal') => {
        const r = await billingRoute.POST(makeReq('/api/vitacore/billing', {
            method: 'POST',
            cookie: adminCookie,
            body: { charge: { patientId: pat.id, serviceName: name, coverageType: 'particular', totalAmount: 15000 } }
        }));
        assert.equal(r.status, 201);
        return (await r.json()).record;
    };

    const charge1 = await createCharge('Consulta ARCA Validación');

    // 2A. Prisma Invoice with valid 14d CAE but NO positive authorization evidence -> MUST FAIL 422!
    await prisma.invoice.createMany({
        data: [
            // Bare CAE with null afipResponse (previously defaulted to 'aprobado'!)
            { userId: tenantId, cbteTipo: 11, cbteDesde: 101, cbteHasta: 101, impTotal: 15000, docTipo: 96, docNro: '33222111', cae: '70000000000101', caeVto: '20261231', afipResponse: null },
            // Bare CAE with empty {} afipResponse
            { userId: tenantId, cbteTipo: 11, cbteDesde: 102, cbteHasta: 102, impTotal: 15000, docTipo: 96, docNro: '33222111', cae: '70000000000102', caeVto: '20261231', afipResponse: '{}' },
            // afipResponse with approval string but missing valid caeVto
            { userId: tenantId, cbteTipo: 11, cbteDesde: 103, cbteHasta: 103, impTotal: 15000, docTipo: 96, docNro: '33222111', cae: '70000000000103', caeVto: null, afipResponse: JSON.stringify({ resultado: 'A', cae: '70000000000103' }) },
            // afipResponse with mismatched CAE inside JSON
            { userId: tenantId, cbteTipo: 11, cbteDesde: 104, cbteHasta: 104, impTotal: 15000, docTipo: 96, docNro: '33222111', cae: '70000000000104', caeVto: '20261231', afipResponse: JSON.stringify({ resultado: 'A', cae: '79999999999999', caeVto: '20261231' }) }
        ]
    });

    for (const [cae, num, desc] of [
        ['70000000000101', '00001-00000101', 'Prisma sin afipResponse'],
        ['70000000000102', '00001-00000102', 'Prisma con afipResponse vacío'],
        ['70000000000103', '00001-00000103', 'Prisma sin caeVto válido'],
        ['70000000000104', '00001-00000104', 'Prisma con CAE discordante en afipResponse']
    ]) {
        const res = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
            method: 'PUT',
            cookie: adminCookie,
            body: { recordId: charge1.id, action: 'link_arca_invoice', invoice: { cae, invoiceNumber: num } }
        }));
        const j = await res.json();
        assert.equal(res.status, 422, `Expected 422 for ${desc}, got ${res.status}`);
        assert.equal(j.record.invoiceStatus, 'pendiente_conciliacion');
    }
    ok('Registros Prisma con CAE pero sin evidencia fiscal positiva (afipResponse/caeVto) son rechazados (422 -> pendiente_conciliacion)');

    // 2B & 2C. History JSON without explicit source & without afip_response (previously defaulted to 'arca'!)
    //          AND history JSON with bare source:'arca' without authorization evidence -> MUST FAIL 422!
    const historyPath = getInvoiceHistoryPath(tenantId);
    await fs.mkdir(path.dirname(historyPath), { recursive: true });
    await fs.writeFile(historyPath, JSON.stringify([
        // Unattributed history record without source and without afip_response -> MUST FAIL!
        {
            PtoVta: 1, CbteTipo: 11, CbteDesde: 201, CbteFch: 20261201,
            DocTipo: 96, DocNro: 33222111, ImpTotal: 15000,
            status: 'aprobado', cae: '70000000000201', caeVto: '20261211'
        },
        // Explicit source:'arca' but NO afip_response and NO syncedFromAfip -> MUST FAIL!
        {
            source: 'arca',
            PtoVta: 1, CbteTipo: 11, CbteDesde: 202, CbteFch: 20261201,
            DocTipo: 96, DocNro: 33222111, ImpTotal: 15000,
            status: 'aprobado', cae: '70000000000202', caeVto: '20261211'
        },
        // Legacy authentic voucher emitted by NeoConta facturar (no source field, HAS afip_response + complete documentary metadata) -> MUST PASS!
        {
            PtoVta: 1, CbteTipo: 11, CbteDesde: 203, CbteFch: 20250615,
            DocTipo: 96, DocNro: 33222111, ImpTotal: 15000,
            status: 'aprobado', cae: '70000000000203', caeVto: '20250625',
            created_at: '2025-06-15T14:22:00.000Z',
            afip_response: { cae: '70000000000203', caeFchVto: '20250625' }
        },
        // Legacy authentic voucher from historical AFIP sync (syncedFromAfip: true + complete documentary tuple, no raw afip_response) -> MUST PASS!
        {
            syncedFromAfip: true,
            PtoVta: 2, CbteTipo: 11, CbteDesde: 204, CbteFch: 20250310,
            DocTipo: 96, DocNro: 33222111, ImpTotal: 15000,
            status: 'aprobado', cae: '70000000000204', caeVto: '20250320'
        }
    ], null, 2), 'utf-8');

    const histNoOrigin = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT', cookie: adminCookie,
        body: { recordId: charge1.id, action: 'link_arca_invoice', invoice: { cae: '70000000000201', invoiceNumber: '00001-00000201' } }
    }));
    assert.equal(histNoOrigin.status, 422);
    assert.equal((await histNoOrigin.json()).code, 'UNVERIFIED_HISTORY_ORIGIN');

    const histBareArca = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT', cookie: adminCookie,
        body: { recordId: charge1.id, action: 'link_arca_invoice', invoice: { cae: '70000000000202', invoiceNumber: '00001-00000202' } }
    }));
    assert.equal(histBareArca.status, 422);
    assert.equal((await histBareArca.json()).code, 'INSUFFICIENT_FISCAL_EVIDENCE');
    ok('Registros históricos sin origen verificable o sin evidencia almacenada son rechazados (sin asumir "arca" por defecto)');

    // 2D. Legacy authentic voucher with afip_response (no source field) -> 200
    const legOk1 = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT', cookie: adminCookie,
        body: { recordId: charge1.id, action: 'link_arca_invoice', invoice: { cae: '70000000000203', invoiceNumber: '00001-00000203' } }
    }));
    const legOk1Json = await legOk1.json();
    assert.equal(legOk1.status, 200);
    assert.equal(legOk1Json.record.invoiceStatus, 'facturado_arca');
    assert.equal(legOk1Json.evidenceLevel, 'legacy_stored_arca_response_verified');

    // Legacy authentic AFIP-synced voucher with complete documentary tuple -> 200
    const charge2 = await createCharge('Consulta Legada Sync');
    const legOk2 = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT', cookie: adminCookie,
        body: { recordId: charge2.id, action: 'link_arca_invoice', invoice: { cae: '70000000000204', invoiceNumber: '00002-00000204' } }
    }));
    const legOk2Json = await legOk2.json();
    assert.equal(legOk2.status, 200);
    assert.equal(legOk2Json.evidenceLevel, 'legacy_afip_sync_documentary_verified');

    // 2E. Full WSFE response in Prisma Invoice -> 200 wsfe_response_verified
    const charge3 = await createCharge('Consulta WSFE Full');
    await prisma.invoice.create({
        data: {
            userId: tenantId, cbteTipo: 11, cbteDesde: 305, cbteHasta: 305, impTotal: 15000,
            docTipo: 96, docNro: '33222111', cae: '70000000000305', caeVto: '20261231',
            afipResponse: JSON.stringify({
                cae: '70000000000305',
                caeFchVto: '20261231',
                response: {
                    FeCabResp: { Resultado: 'A', PtoVta: 1, CbteTipo: 11 },
                    FeDetResp: { FECAEDetResponse: [{ Resultado: 'A', CAE: '70000000000305', CAEFchVto: '20261231' }] }
                }
            })
        }
    });
    const wsfeOk = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT', cookie: adminCookie,
        body: { recordId: charge3.id, action: 'link_arca_invoice', invoice: { cae: '70000000000305', invoiceNumber: '00001-00000305' } }
    }));
    const wsfeOkJson = await wsfeOk.json();
    assert.equal(wsfeOk.status, 200);
    assert.equal(wsfeOkJson.evidenceLevel, 'wsfe_response_verified');
    ok('Comprobantes auténticos antiguos (con afip_response o sync documental completo) y WSFE completo validan correctamente');

    // =========================================================================
    // 3. MIGRATIONS: MID-STEP CRASH (PRISMA WRITE -> BEFORE MANIFEST SAVE),
    //    WAL RECOVERY, PRE-EXISTING & POST-MIGRATION PROTECTION
    // =========================================================================
    console.log('\n3. Migraciones: interrupción dentro de una etapa (entre Prisma y manifiesto) y protección de preexistentes/posteriores:');
    const migTenant = 'ps_mig_tenant';
    await prisma.user.create({
        data: { id: migTenant, nombre: 'Clínica Migración WAL', email: 'wal@test.local', password: pwHash, role: 'cliente', status: 'active' }
    });

    // Seed PRE-EXISTING Prisma records BEFORE migration starts!
    await prisma.patient.create({
        data: { id: 'pre_pat_0', userId: migTenant, name: 'Paciente Preexistente Prisma', dni: '20.111.000', normalizedDni: '20111000', status: 'active' }
    });
    await prisma.consultation.create({
        data: { id: 'pre_cons_0', userId: migTenant, patientId: 'pre_pat_0', date: '2026-01-10', reason: 'Atención previa en Prisma', observations: 'No tocar', status: 'cerrada' }
    });
    await prisma.appointment.create({
        data: { id: 'pre_app_0', userId: migTenant, patientId: 'pre_pat_0', patientName: 'Paciente Preexistente Prisma', patientPhone: '1155550000', date: '2026-01-10', time: '09:00', status: 'atendido' }
    });

    // Seed Legacy JSON including:
    // - 1 patient colliding by DNI with pre_pat_0 (carrying 1 new historical consultation mig_c_on_pre)
    // - 2 brand-new legacy patients (mig_p1, mig_p2) with consultations, appointments, prescriptions & order
    const migDir = path.join(dataDir, 'users', migTenant, 'vitacore');
    await fs.mkdir(migDir, { recursive: true });
    await fs.writeFile(path.join(migDir, 'patients.json'), JSON.stringify([
        {
            id: 'legacy_dup_pre', name: 'Paciente Preexistente Prisma', dni: '20.111.000',
            consultations: [{ id: 'mig_c_on_pre', date: '2024-08-01', reason: 'Histórica sobre preexistente', observations: 'OK' }]
        },
        {
            id: 'mig_p1', name: 'Paciente Migrado Uno', dni: '25.000.001',
            consultations: [{ id: 'mig_c1', date: '2025-01-15', reason: 'Control Uno', observations: 'OK' }]
        },
        {
            id: 'mig_p2', name: 'Paciente Migrado Dos', dni: '25.000.002',
            consultations: [{ id: 'mig_c2', date: '2025-02-20', reason: 'Control Dos', observations: 'OK' }]
        }
    ], null, 2));
    await fs.writeFile(path.join(migDir, 'appointments.json'), JSON.stringify([
        { id: 'mig_a1', patientId: 'mig_p1', patientName: 'Paciente Migrado Uno', date: '2025-01-15', time: '10:00', status: 'atendido' },
        { id: 'mig_a2', patientId: 'mig_p2', patientName: 'Paciente Migrado Dos', date: '2025-02-20', time: '11:00', status: 'atendido' }
    ], null, 2));
    await fs.writeFile(path.join(migDir, 'prescriptions.json'), JSON.stringify([
        { id: 'mig_rx1', hash: 'a'.repeat(64), patientId: 'mig_p1', patientName: 'Paciente Migrado Uno', patientDni: '25.000.001', medications: [{ name: 'Ibuprofeno' }], issuedAt: '2025-01-15T10:30:00Z' },
        { id: 'mig_rx2', hash: 'b'.repeat(64), patientId: 'mig_p2', patientName: 'Paciente Migrado Dos', patientDni: '25.000.002', medications: [{ name: 'Amoxicilina' }], issuedAt: '2025-02-20T11:30:00Z' }
    ], null, 2));
    await fs.writeFile(path.join(migDir, 'orders.json'), JSON.stringify([
        { id: 'mig_ord1', hash: 'c'.repeat(64), patientId: 'mig_p1', patientName: 'Paciente Migrado Uno', patientDni: '25.000.001', studies: [{ name: 'ECG' }], issuedAt: '2025-01-15T10:35:00Z' }
    ], null, 2));

    const walManifestPath = path.join(tmpDir, 'wal_manifest.json');

    // 3A. Hard crash EXACTLY between prisma.patient.create('mig_p1') and manifest createdIds update!
    await assert.rejects(
        () => migrateTenantVitacoreJsonToPrisma(migTenant, {
            dryRun: false,
            manifestPath: walManifestPath,
            injectCrashAt: { entity: 'patients', phase: 'after_prisma_before_manifest', index: 0, hardCrash: true }
        }),
        (err) => err.code === 'SIMULATED_MID_STEP_CRASH'
    );

    // Inspect Prisma & manifest right after hard crash:
    assert.ok(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }), 'mig_p1 MUST already exist in Prisma');
    const afterCrash1 = JSON.parse(await fs.readFile(walManifestPath, 'utf-8'));
    const entry1 = afterCrash1.tenants[0];
    assert.equal(entry1.status, 'in_progress', 'Hard crash leaves status in_progress just like SIGKILL');
    assert.deepEqual(entry1.pendingIds.patients, ['mig_p1'], 'WAL pendingIds MUST contain uncommitted mig_p1');
    assert.deepEqual(entry1.createdIds.patients, [], 'createdIds does not yet contain mig_p1 before manifest commit');
    assert.ok(entry1.preExistingIds.patients.includes('pre_pat_0'), 'Immutable baseline MUST record pre_pat_0');
    ok('Hard crash exacto entre escritura Prisma y manifiesto deja registro en pendingIds (WAL) con baseline preexistente');

    // 3B. Resume with a second crash BEFORE prisma write on prescriptions[1], then a third hard crash AFTER prisma write on appointments[0], then final resume!
    await assert.rejects(
        () => migrateTenantVitacoreJsonToPrisma(migTenant, {
            dryRun: false,
            manifestPath: walManifestPath,
            injectCrashAt: { entity: 'appointments', phase: 'after_prisma_before_manifest', index: 0, hardCrash: true }
        }),
        (err) => err.code === 'SIMULATED_MID_STEP_CRASH'
    );
    assert.ok(await prisma.appointment.findUnique({ where: { id: 'mig_a1' } }));

    await assert.rejects(
        () => migrateTenantVitacoreJsonToPrisma(migTenant, {
            dryRun: false,
            manifestPath: walManifestPath,
            injectCrashAt: { entity: 'prescriptions', phase: 'before_prisma_write', index: 1 }
        }),
        (err) => err.code === 'SIMULATED_MID_STEP_CRASH'
    );
    assert.equal(await prisma.prescription.findUnique({ where: { id: 'mig_rx2' } }), null);

    // Final resume completes everything!
    const finalRep = await migrateTenantVitacoreJsonToPrisma(migTenant, {
        dryRun: false,
        manifestPath: walManifestPath
    });
    assert.equal(finalRep.status, 'completed');
    assert.equal(finalRep.reconciliation.passed, true);
    assert.equal(finalRep.reconciliation.totalMissing, 0);
    // All pendingIds cleared!
    for (const k of ['patients', 'consultations', 'appointments', 'prescriptions', 'orders', 'professionals']) {
        assert.deepEqual(finalRep.pendingIds[k], [], `pendingIds.${k} must be empty after completion`);
    }
    // ALL created IDs (including mig_p1 & mig_a1 from hard crashes!) accurately tracked, and ZERO pre-existing IDs in createdIds!
    assert.deepEqual([...finalRep.createdIds.patients].sort(), ['mig_p1', 'mig_p2']);
    assert.deepEqual([...finalRep.createdIds.consultations].sort(), ['mig_c1', 'mig_c2', 'mig_c_on_pre']);
    assert.deepEqual([...finalRep.createdIds.appointments].sort(), ['mig_a1', 'mig_a2']);
    assert.deepEqual([...finalRep.createdIds.prescriptions].sort(), ['mig_rx1', 'mig_rx2']);
    assert.deepEqual([...finalRep.createdIds.orders].sort(), ['mig_ord1']);
    assert.ok(!finalRep.createdIds.patients.includes('pre_pat_0'));
    assert.ok(!finalRep.createdIds.consultations.includes('pre_cons_0'));
    assert.ok(!finalRep.createdIds.appointments.includes('pre_app_0'));
    ok('Reanudación tras 3 fallos intra-etapa promueve todos los registros escritos en Prisma a createdIds sin mezclar preexistentes');

    // 3C. Post-migration clinical activity blocks rollback + pre-existing & post-migration records NEVER deleted!
    await prisma.patient.create({
        data: { id: 'post_pat_new', userId: migTenant, name: 'Paciente Nuevo Post-Migración', dni: '40.999.888', normalizedDni: '40999888', status: 'active' }
    });
    await prisma.consultation.create({
        data: { id: 'post_cons_on_mig', userId: migTenant, patientId: 'mig_p1', date: '2026-12-28', reason: 'Atención nueva', observations: 'No borrar', status: 'cerrada' }
    });

    await assert.rejects(
        () => rollbackVitacoreMigration(walManifestPath, { tenantId: migTenant }),
        (err) => err.code === 'POST_MIGRATION_ACTIVITY_DETECTED'
    );
    assert.ok(await prisma.consultation.findUnique({ where: { id: 'post_cons_on_mig' } }));
    assert.ok(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }));

    // Even if someone tampers manifest createdIds to include pre_pat_0, rollback MUST NEVER delete pre_pat_0 or post_pat_new!
    await prisma.consultation.delete({ where: { id: 'post_cons_on_mig' } });
    const tampered = JSON.parse(await fs.readFile(walManifestPath, 'utf-8'));
    tampered.tenants[0].createdIds.patients.push('pre_pat_0');
    await fs.writeFile(walManifestPath, JSON.stringify(tampered, null, 2), 'utf-8');

    const rb1 = await rollbackVitacoreMigration(walManifestPath, { tenantId: migTenant });
    assert.equal(rb1.success, true);
    assert.equal(rb1.rolledBack.patients, 2); // strictly mig_p1 & mig_p2!
    assert.equal(rb1.rolledBack.consultations, 3); // strictly mig_c_on_pre, mig_c1, mig_c2!
    assert.ok(await prisma.patient.findUnique({ where: { id: 'pre_pat_0' } }), 'Pre-existing patient MUST survive rollback!');
    assert.ok(await prisma.consultation.findUnique({ where: { id: 'pre_cons_0' } }), 'Pre-existing consultation MUST survive rollback!');
    assert.ok(await prisma.appointment.findUnique({ where: { id: 'pre_app_0' } }), 'Pre-existing appointment MUST survive rollback!');
    assert.ok(await prisma.patient.findUnique({ where: { id: 'post_pat_new' } }), 'Post-migration patient MUST survive rollback!');
    assert.equal(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }), null);
    assert.equal(await prisma.patient.findUnique({ where: { id: 'mig_p2' } }), null);
    ok('Rollback respeta invariante preExistingIds y preserva 100% los registros preexistentes y posteriores');

    // 3D. Direct rollback immediately from a mid-step hard crash WITHOUT resuming first!
    const directRbManifest = path.join(tmpDir, 'direct_rb_manifest.json');
    await assert.rejects(
        () => migrateTenantVitacoreJsonToPrisma(migTenant, {
            dryRun: false,
            manifestPath: directRbManifest,
            injectCrashAt: { entity: 'patients', phase: 'after_prisma_before_manifest', index: 0, hardCrash: true }
        }),
        (err) => err.code === 'SIMULATED_MID_STEP_CRASH'
    );
    assert.ok(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }), 'mig_p1 exists right after hard crash');

    const directRb = await rollbackVitacoreMigration(directRbManifest, { tenantId: migTenant });
    assert.equal(directRb.success, true);
    assert.equal(directRb.rolledBack.patients, 1); // cleanly reverted mig_p1 from WAL pendingIds!
    assert.equal(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }), null);
    assert.ok(await prisma.patient.findUnique({ where: { id: 'pre_pat_0' } }));
    assert.ok(await prisma.patient.findUnique({ where: { id: 'post_pat_new' } }));
    ok('Rollback directo desde estado tras crash intra-etapa limpia el registro WAL sin dejar huérfanos ni tocar preexistentes');

    console.log('\n==================================================================');
    console.log(`PRE-STAGING HARDENING VERIFICADO: ${passed} PRUEBAS APROBADAS | 0 FALLIDAS`);
    console.log('==================================================================\n');
} finally {
    await prisma.$disconnect();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
