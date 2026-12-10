/**
 * NEOCONTA — VITACORE FASE 4: PLAYWRIGHT UAT REGRESSION SUITE
 * Reproduces and verifies all 8 real-user UAT scenarios against an isolated
 * Next.js server with temporary SQLite DB and temporary NEOCONTA_DATA_DIR
 * (NEVER touches workspace DB or production data):
 *
 *  1. Alta de turno desde la ficha del paciente (?new=1&patientId=...).
 *  2. Confirmación verde visible y persistente tras guardar (sin reabrir modal ni parpadeo).
 *  3. Reintento del mismo turno sin duplicación (idempotencia por clientRequestId + aviso amigable).
 *  4. Coherencia profesional/servicio/recurso (filtrado dinámico UI, limpieza automática y 422 en servidor).
 *  5. Paciente con obra social que elige pagar como Particular (sin sobreescritura a Mixto).
 *  6. Cambio Mixto -> Particular sin conservar importes anteriores + obra_social sin regla = pendiente_determinar.
 *  7. Prestación particular de $18.000 con cobro inmediato de $18.000 -> OS $0, cobrado $18.000, saldo $0, ARCA separada.
 *  8. Recepción sin acceso a información clínica (ni en UI ni en API).
 */
import assert from 'assert/strict';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { spawn, execSync } from 'child_process';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import { chromium } from 'playwright-core';

const PORT = 3109;
const BASE_URL = `http://localhost:${PORT}`;
const JWT_SECRET = 'vitacore-uat-regressions-isolated-secret-key-min-32-chars';

function findBrowserExecutable() {
    const candidates = [
        process.env.PLAYWRIGHT_CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
    ].filter(Boolean);
    for (const c of candidates) {
        if (fsSync.existsSync(c)) return c;
    }
    throw new Error('No local Chromium/Chrome/Edge executable found.');
}

async function waitForServer(url, timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${url}/login`);
            if (res.ok) return;
        } catch {
            // booting
        }
        await new Promise(r => setTimeout(r, 400));
    }
    throw new Error(`Next.js server did not become ready at ${url} within ${timeoutMs}ms`);
}

async function killProcTree(proc) {
    if (!proc || !proc.pid) return;
    try {
        if (process.platform === 'win32') {
            execSync(`taskkill /PID ${proc.pid} /T /F`, { stdio: 'ignore' });
        } else {
            proc.kill('SIGKILL');
        }
    } catch {
        // already exited
    }
}

function getNextWeekdayIso() {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    while (d.getDay() === 0) {
        d.setDate(d.getDate() + 1);
    }
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

let passed = 0;
function ok(msg) {
    passed++;
    console.log(`  ✓ PASS: ${msg}`);
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitacore-uat-reg-'));
const dbFile = path.join(tmpDir, 'uat_reg.db');
const dbUrl = `file:${dbFile.replace(/\\/g, '/')}`;
const dataDir = path.join(tmpDir, 'data');
const usersJsonPath = path.join(dataDir, 'users.json');
await fs.mkdir(dataDir, { recursive: true });

execSync('npx prisma db push --skip-generate --accept-data-loss', {
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: 'pipe'
});

const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
let serverProc = null;
let browser = null;
let serverErr = '';
const pageErrors = [];

try {
    console.log('==================================================================');
    console.log(' NEOCONTA — VITACORE UAT REGRESSION PLAYWRIGHT SUITE (8 ESCENARIOS)');
    console.log('==================================================================\n');

    const pwPlain = 'UatReg#2026!';
    const pwHash = await bcrypt.hash(pwPlain, 10);
    const tenantId = 'uat_clinic';

    const seedUsers = [
        { id: tenantId, nombre: 'Dra. Mariana Dirección', email: 'direccion@uat.test', password: pwHash, role: 'cliente', parentId: null, status: 'active' },
        { id: 'uat_recep', nombre: 'Sofía Recepción', email: 'recep@uat.test', password: pwHash, role: 'vitacore-receptionist', parentId: tenantId, status: 'active' },
        { id: 'uat_admin', nombre: 'Julián Administración', email: 'admin@uat.test', password: pwHash, role: 'vitacore-admin', parentId: tenantId, status: 'active' },
        { id: 'uat_odonto', nombre: 'Dra. Carolina Odontología', email: 'odonto@uat.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' },
        { id: 'uat_kine', nombre: 'Lic. Valeria Kinesiología', email: 'kine@uat.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' },
        { id: 'uat_med', nombre: 'Dr. Alejandro Clínica', email: 'med@uat.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' }
    ];

    for (const u of seedUsers) {
        await prisma.user.create({ data: u });
    }
    await fs.writeFile(
        usersJsonPath,
        JSON.stringify(seedUsers.map(u => ({ ...u, tipoUsuario: 'empresa', isInternal: true, createdAt: new Date().toISOString() })), null, 2)
    );

    await prisma.userConfig.create({
        data: {
            userId: tenantId,
            razonSocial: 'Centro UAT Sintético',
            cuit: '30000000000',
            featuresJson: JSON.stringify({ moduloVitacore: true, moduloFacturacion: true, onboardingCompleted: true })
        }
    });

    await prisma.vitacoreClinicConfig.create({
        data: {
            userId: tenantId,
            clinicName: 'Centro UAT Sintético',
            enabledSpecialtiesJson: JSON.stringify(['medicina_general', 'odontologia', 'oftalmologia', 'kinesiologia']),
            locationsJson: JSON.stringify([
                { id: 'sede_central', name: 'Sede Central', address: 'Av. Demo 100' },
                { id: 'anexo_rehab', name: 'Anexo Rehabilitación', address: 'Calle Demo 200' }
            ]),
            resourcesJson: JSON.stringify([
                { id: 'cons_1', name: 'Consultorio 1 (Clínica)', locationId: 'sede_central', type: 'consultorio' },
                { id: 'sillon_a', name: 'Sillón Odontológico A', locationId: 'sede_central', type: 'sillon' },
                { id: 'box_kine_1', name: 'Box Kinesiología 1', locationId: 'anexo_rehab', type: 'box' }
            ]),
            defaultSlotDuration: 30
        }
    });

    await prisma.vitacoreProfessionalProfile.createMany({
        data: [
            { userId: tenantId, accountId: 'uat_recep', role: 'vitacore-receptionist', nombre: 'Sofía Recepción', email: 'recep@uat.test', specialty: 'Recepción', status: 'active' },
            { userId: tenantId, accountId: 'uat_admin', role: 'vitacore-admin', nombre: 'Julián Administración', email: 'admin@uat.test', specialty: 'Administración', canManageBilling: true, status: 'active' },
            { userId: tenantId, accountId: 'uat_odonto', role: 'vitacore-professional', nombre: 'Dra. Carolina Odontología', email: 'odonto@uat.test', specialty: 'odontologia', matricula: 'MP-209341', matriculaVerified: true, canPrescribe: true, canSignClinicalNotes: true, status: 'active' },
            { userId: tenantId, accountId: 'uat_kine', role: 'vitacore-professional', nombre: 'Lic. Valeria Kinesiología', email: 'kine@uat.test', specialty: 'kinesiologia', matricula: 'MP-412098', matriculaVerified: true, canPrescribe: false, canSignClinicalNotes: true, status: 'active' },
            { userId: tenantId, accountId: 'uat_med', role: 'vitacore-professional', nombre: 'Dr. Alejandro Clínica', email: 'med@uat.test', specialty: 'medicina_general', matricula: 'MN-104820', matriculaVerified: true, canPrescribe: true, canSignClinicalNotes: true, status: 'active' }
        ]
    });

    for (const ps of [
        { id: 'uat_odonto', locId: 'sede_central', locName: 'Sede Central', resId: 'sillon_a', resName: 'Sillón Odontológico A' },
        { id: 'uat_kine', locId: 'anexo_rehab', locName: 'Anexo Rehabilitación', resId: 'box_kine_1', resName: 'Box Kinesiología 1' },
        { id: 'uat_med', locId: 'sede_central', locName: 'Sede Central', resId: 'cons_1', resName: 'Consultorio 1 (Clínica)' }
    ]) {
        for (const dow of [1, 2, 3, 4, 5, 6]) {
            await prisma.vitacoreScheduleRule.create({
                data: {
                    userId: tenantId,
                    professionalId: ps.id,
                    locationId: ps.locId,
                    locationName: ps.locName,
                    dayOfWeek: dow,
                    startTime: '08:00',
                    endTime: '20:00',
                    slotDurationMinutes: 30,
                    resourceId: ps.resId,
                    resourceName: ps.resName,
                    active: true
                }
            });
        }
    }

    const svcOdonto = await prisma.vitacoreServiceCatalog.create({
        data: {
            userId: tenantId,
            code: 'ODO-CONS',
            name: 'Consulta Odontológica',
            specialty: 'odontologia',
            durationMinutes: 30,
            basePrice: 18000,
            coverageRulesJson: JSON.stringify([]),
            active: true
        }
    });

    const svcKine = await prisma.vitacoreServiceCatalog.create({
        data: {
            userId: tenantId,
            code: 'KIN-SES',
            name: 'Sesión de Kinesiología',
            specialty: 'kinesiologia',
            durationMinutes: 45,
            basePrice: 15000,
            coverageRulesJson: JSON.stringify([]),
            active: true
        }
    });

    const svcMed = await prisma.vitacoreServiceCatalog.create({
        data: {
            userId: tenantId,
            code: 'MED-CONS',
            name: 'Consulta Clínica Médica',
            specialty: 'medicina_general',
            durationMinutes: 30,
            basePrice: 18000,
            coverageRulesJson: JSON.stringify([{ obraSocial: 'OSDE 310', coveragePercent: 70 }]),
            active: true
        }
    });

    const patientWithOS = await prisma.patient.create({
        data: {
            userId: tenantId,
            name: 'Camila Navarro',
            dni: '35.444.222',
            normalizedDni: '35444222',
            birthDate: '1991-04-12',
            phone: '1166778899',
            email: 'camila.navarro@uat.test',
            obraSocial: 'IOMA',
            affiliateNumber: 'IOMA-112233',
            importantDetails: 'CONFIDENCIAL_DIAGNOSTICO_SENSIBLE_UAT'
        }
    });

    const patientOther = await prisma.patient.create({
        data: {
            userId: tenantId,
            name: 'Lucas Pereyra',
            dni: '33.111.222',
            normalizedDni: '33111222',
            phone: '1144556677',
            obraSocial: 'OSDE 310'
        }
    });

    // Seed an existing private clinical consultation for Camila (to verify receptionist CANNOT see it)
    await prisma.consultation.create({
        data: {
            patientId: patientWithOS.id,
            userId: tenantId,
            date: '2026-12-01',
            specialty: 'medicina_general',
            reason: 'Control clínico privado confidencial',
            observations: 'EVOLUCION_PRIVADA_SECRETA_12345',
            status: 'cerrada',
            authorUserId: 'uat_med',
            professionalId: 'uat_med',
            professionalName: 'Dr. Alejandro Clínica',
            professionalSpecialty: 'medicina_general',
            professionalMatricula: 'MN-104820',
            closedBy: 'uat_med',
            closedByName: 'Dr. Alejandro Clínica',
            closedAt: new Date()
        }
    });

    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    serverProc = spawn(npxCmd, ['next', 'start', '-p', String(PORT)], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            DATABASE_URL: dbUrl,
            USERS_JSON_PATH: usersJsonPath,
            NEOCONTA_DATA_DIR: dataDir,
            JWT_SECRET
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32'
    });
    serverProc.stderr.on('data', d => { serverErr += d.toString(); });

    await waitForServer(BASE_URL);
    ok(`Servidor Next.js aislado iniciado en ${BASE_URL}`);

    const executablePath = findBrowserExecutable();
    browser = await chromium.launch({ executablePath, headless: true });

    async function newLoggedInPage(email) {
        const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
        const page = await context.newPage();
        page.on('pageerror', err => pageErrors.push(`[${email}] ${err.message}`));
        await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
        await page.fill('#email', email);
        await page.fill('#password', pwPlain);
        await Promise.all([
            page.waitForURL(u => !u.pathname.endsWith('/login'), { timeout: 15000 }),
            page.click('button[type="submit"]')
        ]);
        await page.waitForLoadState('networkidle');
        return { context, page };
    }

    const bookingDate = getNextWeekdayIso();

    // =========================================================================
    // SCENARIOS 1, 2, 3, 4 & 8: RECEPCIÓN — FICHA -> TURNO -> CONFIRMACIÓN ->
    // REINTENTO SIN DUPLICADO -> COHERENCIA -> PRIVACIDAD CLÍNICA
    // =========================================================================
    console.log('\n[Escenarios 1, 2, 3, 4 y 8] Recepción: ficha, agenda, confirmación, reintento, coherencia y privacidad:');
    {
        const { context, page } = await newLoggedInPage('recep@uat.test');

        // --- SCENARIO 8: Receptionist has ZERO access to clinical info (UI & API) ---
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientWithOS.id}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Camila Navarro', { timeout: 10000 });
        assert.equal(await page.locator('text=EVOLUCION_PRIVADA_SECRETA_12345').count(), 0, 'Receptionist must NOT see private consultation observations');
        assert.equal(await page.getByRole('button', { name: /Nueva Evolución/i }).count(), 0, 'Receptionist must NOT see Nueva Evolución button');

        const apiChecks = await page.evaluate(async (pid) => {
            const c = await fetch(`/api/vitacore/consultations?patientId=${pid}`);
            const p = await fetch(`/api/vitacore/prescriptions?patientId=${pid}`);
            const o = await fetch(`/api/vitacore/orders?patientId=${pid}`);
            const a = await fetch('/api/vitacore/ai', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'soep', draftText: 'test' })
            });
            return { c: c.status, p: p.status, o: o.status, a: a.status };
        }, patientWithOS.id);
        assert.deepEqual(apiChecks, { c: 403, p: 403, o: 403, a: 403 });
        ok('Escenario 8: Recepción bloqueada para acceder a evoluciones, recetas, órdenes e IA clínica (UI y API 403)');

        // --- SCENARIO 1: Start booking from patient ficha (?new=1&patientId=...) ---
        const segLink = page.getByRole('link', { name: /Seguimiento \/ Turno/i });
        await segLink.click();
        await page.waitForURL(/\/dashboard\/vitacore\/turnos/, { timeout: 10000 });

        const appModal = page.locator('form').filter({ hasText: 'Agendar Nuevo Turno' });
        await appModal.waitFor({ state: 'visible', timeout: 10000 });
        assert.equal(await appModal.locator('select').nth(0).inputValue(), patientWithOS.id, 'Patient should be preselected from ficha');
        ok('Escenario 1: Alta de turno iniciada desde la ficha del paciente con precarga correcta');

        // --- SCENARIO 4 (UI): Incompatible professional/service/resource filtering & auto-clear ---
        const profSelect = appModal.locator('select[aria-label="Profesional del turno"]');
        const svcSelect = appModal.locator('select[aria-label="Prestación del turno"]');
        const resSelect = appModal.locator('select[aria-label="Recurso del turno"]');

        // First select Kinesiología + Sesión de Kinesiología + Box Kinesiología 1
        await profSelect.selectOption('uat_kine');
        await svcSelect.selectOption(svcKine.id);
        await resSelect.selectOption('box_kine_1');
        assert.equal(await svcSelect.inputValue(), svcKine.id);
        assert.equal(await resSelect.inputValue(), 'box_kine_1');

        // Now switch to Odontología -> must auto-clear Kinesiología service & Box Kinesiología 1 and filter them out!
        await profSelect.selectOption('uat_odonto');
        assert.equal(await svcSelect.inputValue(), '', 'Switching to Odontología must clear incompatible Kinesiología service');
        assert.equal(await resSelect.inputValue(), '', 'Switching to Odontología must clear incompatible Box Kinesiología 1');

        const odontoServiceOptions = await svcSelect.locator('option').allTextContents();
        const odontoResourceOptions = await resSelect.locator('option').allTextContents();
        assert.equal(odontoServiceOptions.some(t => t.includes('Sesión de Kinesiología')), false, 'Odontología dropdown must NOT show Sesión de Kinesiología');
        assert.equal(odontoResourceOptions.some(t => t.includes('Box Kinesiología 1')), false, 'Odontología dropdown must NOT show Box Kinesiología 1');
        assert.equal(odontoServiceOptions.some(t => t.includes('Consulta Odontológica')), true, 'Odontología dropdown MUST show Consulta Odontológica');
        assert.equal(odontoResourceOptions.some(t => t.includes('Sillón Odontológico A')), true, 'Odontología dropdown MUST show Sillón Odontológico A');

        // Also test server-side 422 coherence rejection via direct API call
        const coherenceApi = await page.evaluate(async ({ pid, kineSvcId, date }) => {
            const badSvc = await fetch('/api/vitacore/appointments', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    appointment: {
                        patientId: pid,
                        patientName: 'Camila Navarro',
                        professionalId: 'uat_odonto',
                        serviceId: kineSvcId,
                        date,
                        time: '11:00',
                        durationMinutes: 45
                    }
                })
            });
            const badRes = await fetch('/api/vitacore/appointments', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    appointment: {
                        patientId: pid,
                        patientName: 'Camila Navarro',
                        professionalId: 'uat_odonto',
                        resourceId: 'box_kine_1',
                        date,
                        time: '11:00',
                        durationMinutes: 30
                    }
                })
            });
            return {
                badSvcStatus: badSvc.status,
                badSvcCode: (await badSvc.json()).code,
                badResStatus: badRes.status,
                badResCode: (await badRes.json()).code
            };
        }, { pid: patientWithOS.id, kineSvcId: svcKine.id, date: bookingDate });

        assert.equal(coherenceApi.badSvcStatus, 422);
        assert.equal(coherenceApi.badSvcCode, 'INCOMPATIBLE_PROFESSIONAL_SERVICE');
        assert.equal(coherenceApi.badResStatus, 422);
        assert.equal(coherenceApi.badResCode, 'INCOMPATIBLE_PROFESSIONAL_RESOURCE');
        ok('Escenario 4: Filtrado dinámico UI, limpieza automática al cambiar profesional y rechazo 422 en servidor ante combinaciones incompatibles');

        // --- SCENARIO 2: Complete booking -> visible persistent green confirmation & modal stays CLOSED ---
        await svcSelect.selectOption(svcOdonto.id);
        await resSelect.selectOption('sillon_a');
        await appModal.locator('input[type="date"]').fill(bookingDate);
        await appModal.locator('input[type="time"]').fill('10:00');
        await appModal.getByRole('button', { name: 'Confirmar Turno' }).click();

        const banner = page.locator('[data-testid="appointment-confirmed-banner"]');
        await banner.waitFor({ state: 'visible', timeout: 10000 });
        const bannerText = await banner.textContent();
        assert.ok(bannerText.includes('Camila Navarro'), 'Confirmation banner must show patient name');
        assert.ok(bannerText.includes('Dra. Carolina Odontología'), 'Confirmation banner must show professional name');
        assert.ok(bannerText.includes(bookingDate) && bannerText.includes('10:00'), 'Confirmation banner must show date and time');

        // Wait 1.5s to ensure background refresh does NOT reopen modal or dismiss the confirmation banner!
        await page.waitForTimeout(1500);
        assert.equal(await appModal.count(), 0, 'Create modal MUST remain closed after saving (no ?new=1 reopen bug)');
        assert.equal(await banner.isVisible(), true, 'Green confirmation banner must persist after refresh');
        assert.equal(page.url().includes('new=1'), false, 'URL query ?new=1 should be cleaned after consumption');
        ok('Escenario 2: Confirmación verde visible y persistente con paciente/profesional/fecha/hora sin reabrir modal');

        // --- SCENARIO 3: Retry same appointment without duplication (API idempotency + UI friendly already-registered card) ---
        // 3a. Idempotent API replay with identical clientRequestId -> 201 then 200, strictly 1 DB row
        const idemRes = await page.evaluate(async ({ pid, odontoSvcId, date }) => {
            const payload = {
                clientRequestId: 'uat-idem-key-001',
                appointment: {
                    patientId: pid,
                    patientName: 'Camila Navarro',
                    professionalId: 'uat_odonto',
                    serviceId: odontoSvcId,
                    resourceId: 'sillon_a',
                    date,
                    time: '12:00',
                    durationMinutes: 30
                }
            };
            const r1 = await fetch('/api/vitacore/appointments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const j1 = await r1.json();
            const r2 = await fetch('/api/vitacore/appointments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const j2 = await r2.json();
            return { s1: r1.status, id1: j1.appointment?.id, s2: r2.status, id2: j2.appointment?.id, replay: j2.idempotentReplay, already: j2.alreadyRegistered };
        }, { pid: patientWithOS.id, odontoSvcId: svcOdonto.id, date: bookingDate });

        assert.equal(idemRes.s1, 201);
        assert.equal(idemRes.s2, 200);
        assert.equal(idemRes.id1, idemRes.id2, 'Idempotent retry must return the exact same appointment ID');
        assert.equal(idemRes.replay, true);
        assert.equal(idemRes.already, true);

        // 3b. UI retry of the exact same 10:00 appointment (new modal, new clientRequestId) -> friendly card + zero duplication
        await page.getByRole('button', { name: 'Agendar Turno' }).click();
        await appModal.waitFor({ state: 'visible', timeout: 10000 });
        await appModal.locator('select').nth(0).selectOption(patientWithOS.id);
        await profSelect.selectOption('uat_odonto');
        await svcSelect.selectOption(svcOdonto.id);
        await resSelect.selectOption('sillon_a');
        await appModal.locator('input[type="date"]').fill(bookingDate);
        await appModal.locator('input[type="time"]').fill('10:00');
        await appModal.getByRole('button', { name: 'Confirmar Turno' }).click();

        const alreadyCard = page.locator('[data-testid="already-registered-card"]');
        await alreadyCard.waitFor({ state: 'visible', timeout: 10000 });
        assert.ok((await alreadyCard.textContent()).includes('Este turno ya se encuentra registrado en la agenda'));
        await alreadyCard.getByRole('button', { name: 'Ver turno en agenda' }).click();
        await appModal.waitFor({ state: 'detached', timeout: 5000 });

        // 3c. Different patient on same 10:00 slot -> genuine 409 overlap block
        const realOverlap = await page.evaluate(async ({ otherPid, date }) => {
            const r = await fetch('/api/vitacore/appointments', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    appointment: {
                        patientId: otherPid,
                        patientName: 'Lucas Pereyra',
                        professionalId: 'uat_odonto',
                        date,
                        time: '10:00',
                        durationMinutes: 30
                    }
                })
            });
            return { status: r.status, code: (await r.json()).conflictCode };
        }, { otherPid: patientOther.id, date: bookingDate });
        assert.equal(realOverlap.status, 409);
        assert.equal(realOverlap.code, 'PROFESSIONAL_OVERLAP');

        // Confirm DB has strictly 2 appointments total (10:00 and 12:00) — zero duplicates!
        const dbApptCount = await prisma.appointment.count({ where: { userId: tenantId } });
        assert.equal(dbApptCount, 2, `Expected strictly 2 appointments without duplicates, got ${dbApptCount}`);
        ok('Escenario 3: Reintento idempotente (200), tarjeta amigable "ya registrado" en UI y bloqueo real de solapamiento para terceros (409), 0 duplicados');

        await context.close();
    }

    // =========================================================================
    // SCENARIOS 5, 6 & 7: CAJA — PARTICULAR CON OBRA SOCIAL, MIXTO -> PARTICULAR,
    // PRESTACIÓN $18.000 + COBRO INMEDIATO $18.000 = SALDO $0
    // =========================================================================
    console.log('\n[Escenarios 5, 6 y 7] Administración / Caja: Particular con OS, cambio Mixto->Particular y cobro inmediato $18.000:');
    {
        const { context, page } = await newLoggedInPage('admin@uat.test');

        // Open Caja with ?patientId=<patientWithOS> (Camila has IOMA on file!)
        await page.goto(`${BASE_URL}/dashboard/vitacore/administracion?patientId=${encodeURIComponent(patientWithOS.id)}`, { waitUntil: 'networkidle' });

        const chModal = page.locator('form').filter({ hasText: 'Registrar Prestación en Caja / Cuenta Corriente' });
        await chModal.waitFor({ state: 'visible', timeout: 10000 });

        const covSelect = chModal.locator('select[aria-label="Modalidad de cobertura"]');
        // --- SCENARIO 5: Patient with IOMA opens Caja -> defaults to Particular (NEVER forced to Mixto!) ---
        assert.equal(await covSelect.inputValue(), 'particular', 'Patient with Obra Social MUST NOT be forced to Mixto');
        assert.ok((await chModal.textContent()).includes('Obra social en ficha (informativo): IOMA'));

        // Select service $18.000 -> coverageType must STILL stay Particular!
        await chModal.locator('select[aria-label="Prestación del catálogo"]').selectOption(svcOdonto.id);
        assert.equal(await covSelect.inputValue(), 'particular', 'Selecting service must keep Particular');
        ok('Escenario 5: Paciente con Obra Social (IOMA) mantiene modalidad Particular sin sobreescritura a Mixto');

        // --- SCENARIO 6: Switch Mixto (fill amounts) -> Particular clears prior coverage amounts ---
        await covSelect.selectOption('mixto');
        await chModal.locator('input[placeholder="Obra Social / Prepaga"]').fill('IOMA');
        await chModal.locator('input[placeholder="Monto Obra Social ($)"]').fill('10000');
        await chModal.locator('input[placeholder="Copago Paciente ($)"]').fill('8000');

        // Switch back to Particular -> prior amounts & OS must be cleared!
        await covSelect.selectOption('particular');
        assert.equal(await chModal.locator('input[placeholder="Monto Obra Social ($)"]').count(), 0);
        const modalSummary = await chModal.textContent();
        assert.ok(modalSummary.includes('Cobertura OS') && modalSummary.includes('$0,00'), 'Particular summary must show OS $0,00');
        assert.ok(modalSummary.includes('A cargo Paciente') && modalSummary.includes('$18.000,00'), 'Particular summary must show Paciente $18.000,00');

        // --- SCENARIO 7: Register $18.000 Particular + immediate $18.000 payment -> OS $0, Cobrado $18.000, Saldo $0 ---
        await chModal.locator('input[placeholder="Cobro en el acto (opcional $)"]').fill('18000');
        await chModal.getByRole('button', { name: 'Registrar', exact: true }).click();

        const chargeBanner = page.locator('[data-testid="charge-confirmed-banner"]');
        await chargeBanner.waitFor({ state: 'visible', timeout: 10000 });
        const cbText = await chargeBanner.textContent();
        assert.ok(cbText.includes('Prestación registrada correctamente'), 'Charge confirmation banner must appear');
        assert.ok(cbText.includes('Camila Navarro'), 'Banner must show patient name');
        assert.ok(cbText.includes('Cobertura OS: $0,00'), 'Banner must show OS $0,00');
        assert.ok(cbText.includes('Cobrado: $18.000,00'), 'Banner must show $18.000,00 collected');
        assert.ok(cbText.includes('Saldo: $0,00'), 'Banner must show $0,00 balance');
        assert.ok(cbText.includes('Comprobante fiscal ARCA: sin emitir'), 'Banner must keep ARCA invoicing separate');

        // Wait 1.2s to verify modal does NOT reopen after refresh (searchParams consumed once)
        await page.waitForTimeout(1200);
        assert.equal(await chModal.count(), 0, 'Charge modal must stay closed after saving');

        const dbCharge = await prisma.vitacoreBillingRecord.findFirst({
            where: { userId: tenantId, patientId: patientWithOS.id },
            orderBy: { createdAt: 'desc' }
        });
        assert.ok(dbCharge, 'Billing record must be stored in Prisma');
        assert.equal(dbCharge.coverageType, 'particular');
        assert.equal(dbCharge.obraSocial, null, 'Particular charge must NOT retain prior Mixto obraSocial');
        assert.equal(dbCharge.totalAmount, 18000);
        assert.equal(dbCharge.coverageAmount, 0, 'Particular charge must have coverageAmount = 0');
        assert.equal(dbCharge.patientCopay, 18000, 'Particular charge must have patientCopay = 18000');
        assert.equal(dbCharge.paidAmount, 18000, 'Immediate payment must yield paidAmount = 18000');
        assert.equal(dbCharge.balanceAmount, 0, 'Immediate full payment must yield balanceAmount = 0');
        assert.equal(dbCharge.paymentStatus, 'pagado');
        assert.equal(dbCharge.invoiceStatus, 'sin_facturar');
        ok('Escenario 6 y 7: Cambio Mixto -> Particular limpia importes previos; prestación $18.000 + cobro inmediato $18.000 = OS $0, cobrado $18.000, saldo $0 y ARCA separada');

        // Bonus check for Rule 3: obra_social WITHOUT configured rule/explicit split MUST NOT assume 100% OS
        const osPendingCheck = await page.evaluate(async ({ pid, svcId, date }) => {
            const r = await fetch('/api/vitacore/billing', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    charge: {
                        patientId: pid,
                        serviceId: svcId,
                        serviceName: 'Consulta Odontológica',
                        date,
                        coverageType: 'obra_social',
                        obraSocial: 'IOMA',
                        totalAmount: 18000
                    }
                })
            });
            return { status: r.status, body: await r.json() };
        }, { pid: patientWithOS.id, svcId: svcOdonto.id, date: bookingDate });

        assert.equal(osPendingCheck.status, 201);
        assert.equal(osPendingCheck.body.record.coverageStatus, 'pendiente_determinar', 'Obra Social without rule/explicit split must NOT auto-assign 100%');
        assert.equal(osPendingCheck.body.record.coverageAmount, 0);
        assert.equal(osPendingCheck.body.record.patientCopay, 0);
        ok('Regla Obra Social verificada: sin convenio ni asignación explícita queda en "pendiente_determinar" (sin atribuir 100% automático)');

        await context.close();
    }

    assert.equal(pageErrors.length, 0, `Uncaught browser pageerrors detected: ${pageErrors.join(' | ')}`);
    ok('Cero errores de runtime (pageerror) en navegador durante los 8 escenarios UAT');

    console.log('\n==================================================================');
    console.log(`VITACORE UAT REGRESSION SUITE VERIFICADA: ${passed} BLOQUES APROBADOS | 0 FALLIDOS`);
    console.log('==================================================================\n');
} catch (err) {
    if (serverErr) {
        console.error('\n[Isolated Next.js stderr]:\n', serverErr.slice(-1500));
    }
    throw err;
} finally {
    if (browser) await browser.close().catch(() => {});
    await killProcTree(serverProc);
    await prisma.$disconnect();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
