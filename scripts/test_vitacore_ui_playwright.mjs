/**
 * NEOCONTA — FASE 4 VITACORE MEDICAL: REAL PLAYWRIGHT BROWSER UI E2E SUITE
 * Drives a real Chromium browser (via playwright-core + local Google Chrome/Edge)
 * against an isolated local Next.js production server backed by a temporary SQLite DB
 * and temporary data directory (NEVER touches workspace data or production DB).
 *
 * Full E2E UI journey verified:
 *   1. Recepción: login -> alta paciente -> alta turno -> confirmar -> sala de espera -> restricción clínica
 *   2. Atención Clínica en los 4 perfiles de especialidad:
 *      - Medicina General (HTA + signos vitales + cierre inmutable + adenda)
 *      - Odontología (odontograma FDI pieza #16 + cara O + caries + procedimiento)
 *      - Oftalmología (campos separados OD/OI + AV + PIO + refracción)
 *      - Kinesiología (región + dolor EVA + Daniels + intervenciones)
 *   3. Administración y Caja: restricción clínica -> alta prestación en catálogo -> cobro mixto sin regla
 *      (verifica 'Pendiente determinar' sin 50/50) -> asignación explícita de cobertura -> pago parcial -> reporte conciliable
 *   4. Viewport móvil (390x844) + verificación de 0 pageerror no capturados en todo el recorrido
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

const PORT = 3107;
const BASE_URL = `http://localhost:${PORT}`;
const JWT_SECRET = 'playwright-vitacore-e2e-isolated-secret-key-min-32-chars';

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
    throw new Error('No local Chromium/Chrome/Edge executable found for Playwright E2E.');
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

let passed = 0;
function ok(msg) {
    passed++;
    console.log(`  ✓ PASS: ${msg}`);
}

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitacore-pw-e2e-'));
const dbFile = path.join(tmpDir, 'pw_vitacore.db');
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
    console.log(' NEOCONTA FASE 4 — VITACORE PLAYWRIGHT REAL BROWSER UI E2E SUITE');
    console.log('==================================================================\n');

    const pwPlain = 'VitacoreUI#2026';
    const pwHash = await bcrypt.hash(pwPlain, 10);
    const tenantId = 'pw_clinic_a';

    const seedUsers = [
        { id: tenantId, nombre: 'Centro Médico Playwright', email: 'director@pw.test', password: pwHash, role: 'cliente', parentId: null, status: 'active' },
        { id: 'pw_recep', nombre: 'Lucía Recepción', email: 'recep@pw.test', password: pwHash, role: 'vitacore-receptionist', parentId: tenantId, status: 'active' },
        { id: 'pw_admin', nombre: 'Martín Administración', email: 'admin@pw.test', password: pwHash, role: 'vitacore-admin', parentId: tenantId, status: 'active' },
        { id: 'pw_med', nombre: 'Dra. Elena General', email: 'med@pw.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' },
        { id: 'pw_odonto', nombre: 'Dr. Pablo Odontología', email: 'odonto@pw.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' },
        { id: 'pw_oftalmo', nombre: 'Dra. Clara Oftalmología', email: 'oftalmo@pw.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' },
        { id: 'pw_kine', nombre: 'Lic. Tomás Kinesiología', email: 'kine@pw.test', password: pwHash, role: 'vitacore-professional', parentId: tenantId, status: 'active' }
    ];

    for (const u of seedUsers) {
        await prisma.user.create({ data: u });
    }
    await fs.writeFile(usersJsonPath, JSON.stringify(seedUsers.map(u => ({ ...u, tipoUsuario: 'empresa', isInternal: true, createdAt: new Date().toISOString() })), null, 2));

    await prisma.vitacoreClinicConfig.create({
        data: {
            userId: tenantId,
            clinicName: 'Centro Médico Integral Playwright',
            enabledSpecialtiesJson: JSON.stringify(['medicina_general', 'odontologia', 'oftalmologia', 'kinesiologia']),
            locationsJson: JSON.stringify([{ id: 'sede_principal', name: 'Sede Central', address: 'Av. Salud 123' }]),
            resourcesJson: JSON.stringify([{ id: 'cons_1', name: 'Consultorio 1', locationId: 'sede_principal', type: 'consultorio' }]),
            defaultSlotDuration: 30
        }
    });

    await prisma.vitacoreProfessionalProfile.createMany({
        data: [
            { userId: tenantId, accountId: 'pw_recep', role: 'vitacore-receptionist', nombre: 'Lucía Recepción', email: 'recep@pw.test', specialty: 'Recepción', canPrescribe: false, canOrderStudies: false, canSignClinicalNotes: false, canManageBilling: true, status: 'active' },
            { userId: tenantId, accountId: 'pw_admin', role: 'vitacore-admin', nombre: 'Martín Administración', email: 'admin@pw.test', specialty: 'Administración', canPrescribe: false, canOrderStudies: false, canSignClinicalNotes: false, canManageBilling: true, status: 'active' },
            { userId: tenantId, accountId: 'pw_med', role: 'vitacore-professional', nombre: 'Dra. Elena General', email: 'med@pw.test', specialty: 'medicina_general', matricula: 'MN-11111', matriculaVerified: true, canPrescribe: true, canOrderStudies: true, canSignClinicalNotes: true, status: 'active' },
            { userId: tenantId, accountId: 'pw_odonto', role: 'vitacore-professional', nombre: 'Dr. Pablo Odontología', email: 'odonto@pw.test', specialty: 'odontologia', matricula: 'MP-22222', matriculaVerified: true, canPrescribe: true, canOrderStudies: true, canSignClinicalNotes: true, status: 'active' },
            { userId: tenantId, accountId: 'pw_oftalmo', role: 'vitacore-professional', nombre: 'Dra. Clara Oftalmología', email: 'oftalmo@pw.test', specialty: 'oftalmologia', matricula: 'MN-33333', matriculaVerified: true, canPrescribe: true, canOrderStudies: true, canSignClinicalNotes: true, status: 'active' },
            { userId: tenantId, accountId: 'pw_kine', role: 'vitacore-professional', nombre: 'Lic. Tomás Kinesiología', email: 'kine@pw.test', specialty: 'kinesiologia', matricula: 'MP-44444', matriculaVerified: true, canPrescribe: false, canOrderStudies: false, canSignClinicalNotes: true, status: 'active' }
        ]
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
        page.on('response', async res => {
            if (res.url().includes('/api/') && res.status() >= 400) {
                const body = await res.text().catch(() => '');
                console.log(`    [HTTP ${res.status()}] ${res.request().method()} ${res.url()} -> ${body.slice(0, 200)}`);
            }
        });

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

    // =========================================================================
    // 1. RECEPCIÓN: PACIENTE -> TURNO -> CONFIRMAR -> SALA DE ESPERA -> PRIVACIDAD
    // =========================================================================
    console.log('\n1. Circuito UI Recepción (alta paciente, agenda, sala de espera y privacidad clínica):');
    const todayIso = new Date().toISOString().split('T')[0];
    let patientId = null;

    {
        const { context, page } = await newLoggedInPage('recep@pw.test');
        await page.goto(`${BASE_URL}/dashboard/vitacore/pacientes`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: 'Nuevo Paciente' }).click();

        const modal = page.locator('form').filter({ hasText: 'Registrar Nuevo Paciente' });
        await modal.locator('input[type="text"]').nth(0).fill('Martín Lucero');
        await modal.locator('input[type="text"]').nth(1).fill('37.888.999');
        await modal.locator('input[type="date"]').fill('1989-08-20');
        await modal.locator('input[type="text"]').nth(2).fill('1155443322');
        await modal.locator('input[type="email"]').fill('martin.lucero@paciente.test');
        await modal.locator('input[type="text"]').nth(3).fill('OSDE 310');
        await modal.getByRole('button', { name: 'Guardar Paciente' }).click();

        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });
        const dbPat = await prisma.patient.findFirst({ where: { userId: tenantId, normalizedDni: '37888999' } });
        assert.ok(dbPat, 'Patient must be persisted in isolated Prisma DB');
        patientId = dbPat.id;
        ok('Recepción crea paciente desde UI y aparece inmediatamente en el directorio');

        // Navigate to Agenda & book appointment
        await page.goto(`${BASE_URL}/dashboard/vitacore/turnos`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: 'Agendar Turno' }).click();

        const appModal = page.locator('form').filter({ hasText: 'Agendar Nuevo Turno' });
        await appModal.locator('select').nth(0).selectOption(patientId);
        await appModal.locator('select').nth(1).selectOption('pw_med');
        await appModal.locator('input[type="date"]').fill(todayIso);
        await appModal.locator('input[type="time"]').fill('10:00');
        await appModal.getByRole('button', { name: 'Confirmar Turno' }).click();

        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });
        await page.getByRole('button', { name: 'Confirmar' }).first().click();
        await page.locator('span:text-is("Confirmado")').first().waitFor({ state: 'visible', timeout: 10000 });
        await page.getByRole('button', { name: 'En espera' }).first().click();
        await page.locator('text=Sala de Espera').first().waitFor({ state: 'visible', timeout: 10000 });
        ok('Recepción agenda turno, confirma asistencia e ingresa al paciente a Sala de Espera');

        // Verify receptionist cannot see clinical history or add evolution on patient page
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientId}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });
        const newEvolBtnCount = await page.getByRole('button', { name: /Nueva Evolución/i }).count();
        assert.equal(newEvolBtnCount, 0, 'Receptionist must NOT see clinical evolution creation button');
        ok('Ficha del paciente protege historia clínica frente al rol Recepción en UI');
        await context.close();
    }

    // =========================================================================
    // 2. ATENCIÓN CLÍNICA EN LOS 4 PERFILES DE ESPECIALIDAD
    // =========================================================================
    console.log('\n2. Circuito UI Atención Clínica en las 4 especialidades:');

    // 2a. Medicina General (starts from waiting room -> Atender -> close + addendum)
    {
        const { context, page } = await newLoggedInPage('med@pw.test');
        await page.goto(`${BASE_URL}/dashboard/vitacore/turnos`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });
        await Promise.all([
            page.waitForURL(u => u.pathname.includes(`/dashboard/vitacore/${patientId}`), { timeout: 15000 }),
            page.getByRole('button', { name: 'Atender' }).first().click()
        ]);
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });

        await page.getByRole('button', { name: /Nueva Evolución/i }).click();
        const modal = page.locator('div.fixed').filter({ hasText: 'Nueva Evolución Clínica' });
        await modal.locator('select').first().selectOption('medicina_general');
        await modal.locator('input[placeholder*="Control periódico"]').fill('Control anual de hipertensión arterial');
        await modal.locator('input[placeholder="120/80"]').fill('125/80');
        await modal.locator('textarea[placeholder*="Hallazgos clínicos"]').fill('Paciente normotenso con buena adherencia terapéutica.');
        await modal.getByLabel('Hipertensión (HTA)').check();
        await modal.locator('input[placeholder="HbA1c (%)"]').fill('5.5');
        await modal.getByRole('button', { name: 'Firmar y Cerrar Evolución' }).click();

        await page.waitForSelector('text=Control anual de hipertensión arterial', { timeout: 10000 });

        // Add immutable addendum on closed evolution
        await page.getByRole('button', { name: /Adenda/i }).first().click();
        const addModal = page.locator('form').filter({ hasText: 'Registrar Adenda Clínica Inmutable' });
        await addModal.locator('select').selectOption('resultado_estudio');
        await addModal.locator('textarea').fill('Laboratorio de control dentro de parámetros normales.');
        await addModal.getByRole('button', { name: 'Guardar Adenda' }).click();
        await page.waitForSelector('text=Laboratorio de control dentro de parámetros normales.', { timeout: 10000 });
        ok('Medicina General: atiende desde sala de espera, registra HTA + signos vitales, cierra evolución y agrega adenda inmutable');
        await context.close();
    }

    // 2b. Odontología (interactive FDI Odontogram tooth #16 + surface O + Caries + Procedure)
    {
        const { context, page } = await newLoggedInPage('odonto@pw.test');
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientId}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });

        await page.getByRole('button', { name: /Nueva Evolución/i }).click();
        const modal = page.locator('div.fixed').filter({ hasText: 'Nueva Evolución Clínica' });
        await modal.locator('select').first().selectOption('odontologia');
        await modal.locator('input[placeholder*="Control periódico"]').fill('Evaluación odontológica y restauración pieza 16');
        await modal.locator('textarea[placeholder*="Hallazgos clínicos"]').fill('Se observa caries oclusal en molar superior derecho.');

        // Interactive FDI Odontogram click on tooth 16, surface O, status Caries, add procedure
        await modal.getByRole('button', { name: '16', exact: true }).click();
        await modal.getByRole('button', { name: 'O', exact: true }).click();
        await modal.getByRole('button', { name: 'Caries', exact: true }).click();
        await modal.locator('input[placeholder*="Restauración con composite"]').fill('Restauración con composite fotopolimerizable');
        await modal.getByRole('button', { name: 'Agregar', exact: true }).click();
        await modal.locator('textarea[placeholder*="Etapas del plan odontológico"]').fill('Control oclusal en 6 meses.');

        await modal.getByRole('button', { name: 'Firmar y Cerrar Evolución' }).click();
        await page.waitForSelector('text=Evaluación odontológica y restauración pieza 16', { timeout: 10000 });
        ok('Odontología: interactúa con odontograma FDI (pieza #16, cara O, caries y procedimiento) y cierra evolución');
        await context.close();
    }

    // 2c. Oftalmología (separated OD / OI visual acuity, IOP, refraction)
    {
        const { context, page } = await newLoggedInPage('oftalmo@pw.test');
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientId}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });

        await page.getByRole('button', { name: /Nueva Evolución/i }).click();
        const modal = page.locator('div.fixed').filter({ hasText: 'Nueva Evolución Clínica' });
        await modal.locator('select').first().selectOption('oftalmologia');
        await modal.locator('input[placeholder*="Control periódico"]').fill('Control oftalmológico de agudeza visual y PIO');
        await modal.locator('textarea[placeholder*="Hallazgos clínicos"]').fill('Fondo de ojo sin alteraciones maculares.');

        const odPanel = modal.locator('h4:text-is("Ojo Derecho (OD)")').locator('..');
        await odPanel.locator('input[placeholder="10/10"]').nth(0).fill('8/10');
        await odPanel.locator('input[placeholder="10/10"]').nth(1).fill('10/10');
        await odPanel.locator('input[placeholder="14"]').fill('14');
        await odPanel.locator('input[placeholder="-1.25"]').fill('-1.00');

        const oiPanel = modal.locator('h4:text-is("Ojo Izquierdo (OI)")').locator('..');
        await oiPanel.locator('input[placeholder="10/10"]').nth(0).fill('9/10');
        await oiPanel.locator('input[placeholder="10/10"]').nth(1).fill('10/10');
        await oiPanel.locator('input[placeholder="14"]').fill('15');
        await oiPanel.locator('input[placeholder="-1.25"]').fill('-0.75');

        await modal.getByRole('button', { name: 'Firmar y Cerrar Evolución' }).click();
        await page.waitForSelector('text=Control oftalmológico de agudeza visual y PIO', { timeout: 10000 });
        ok('Oftalmología: completa campos separados OD y OI (AV, PIO y refracción) y cierra evolución');
        await context.close();
    }

    // 2d. Kinesiología (region, EVA, Daniels, ROM, interventions)
    {
        const { context, page } = await newLoggedInPage('kine@pw.test');
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientId}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });

        await page.getByRole('button', { name: /Nueva Evolución/i }).click();
        const modal = page.locator('div.fixed').filter({ hasText: 'Nueva Evolución Clínica' });
        await modal.locator('select').first().selectOption('kinesiologia');
        await modal.locator('input[placeholder*="Control periódico"]').fill('Sesión 1 de rehabilitación hombro derecho');
        await modal.locator('textarea[placeholder*="Hallazgos clínicos"]').fill('Buena tolerancia a movilización pasiva asistida.');

        await modal.locator('input[placeholder="Ej. Hombro derecho"]').fill('Hombro derecho');
        await modal.locator('input[type="number"][max="10"]').fill('4');
        await modal.locator('input[placeholder="4/5"]').fill('4/5');
        await modal.locator('input[placeholder="Ej. 4 de 10"]').fill('1 de 10');
        await modal.locator('input[placeholder*="Intervenciones"]').fill('Terapia manual, TENS, ejercicios pendulares');
        await modal.locator('input[placeholder*="Respuesta / resultado"]').fill('Disminución del dolor al finalizar la sesión');

        await modal.getByRole('button', { name: 'Firmar y Cerrar Evolución' }).click();
        await page.waitForSelector('text=Sesión 1 de rehabilitación hombro derecho', { timeout: 10000 });
        ok('Kinesiología: completa evaluación funcional, EVA, Daniels e intervenciones y cierra evolución');
        await context.close();
    }

    // Verify in DB: 4 isolated specialty consultations, appointment = atendido, ZERO auto-invoicing
    const dbConsults = await prisma.consultation.findMany({ where: { patientId } });
    assert.equal(dbConsults.length, 4);
    assert.deepEqual(dbConsults.map(c => c.specialty).sort(), ['kinesiologia', 'medicina_general', 'odontologia', 'oftalmologia']);
    const dbAppt = await prisma.appointment.findFirst({ where: { userId: tenantId, patientId } });
    assert.equal(dbAppt.status, 'atendido');
    assert.equal(await prisma.vitacoreBillingRecord.count({ where: { userId: tenantId } }), 0);
    assert.equal(await prisma.invoice.count({ where: { userId: tenantId } }), 0);
    ok('BD aislada confirma las 4 especialidades persistidas, turno atendido y cero facturación automática');

    // =========================================================================
    // 3. ADMINISTRACIÓN, COBERTURAS, CAJA Y REPORTES + MOBILE VIEWPORT
    // =========================================================================
    console.log('\n3. Circuito UI Administración, Cobertura Pendiente, Caja, Reportes y Responsive Móvil:');
    {
        const { context, page } = await newLoggedInPage('admin@pw.test');

        // Confirm admin cannot view clinical notes on patient detail page
        await page.goto(`${BASE_URL}/dashboard/vitacore/${patientId}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('text=Martín Lucero', { timeout: 10000 });
        assert.equal(await page.getByRole('button', { name: /Nueva Evolución/i }).count(), 0);
        assert.equal(await page.locator('text=Control anual de hipertensión arterial').count(), 0);
        ok('Rol Administración no visualiza evoluciones clínicas privadas en la ficha');

        // Go to Administración -> Catalog -> create service
        await page.goto(`${BASE_URL}/dashboard/vitacore/administracion`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: /Catálogo de Prestaciones/i }).click();
        const svcForm = page.locator('form').filter({ hasText: 'Nueva Prestación / Tarifa' });
        await svcForm.locator('input[placeholder*="Consulta Oftalmológica"]').fill('Consulta Multiespecialidad');
        await svcForm.locator('input[placeholder*="Código"]').fill('CONS-MULTI');
        await svcForm.locator('input[placeholder*="Arancel base"]').fill('25000');
        await svcForm.getByRole('button', { name: /\+ Guardar Prestación/i }).click();
        await page.waitForSelector('text=Consulta Multiespecialidad', { timeout: 10000 });

        // Switch to Caja -> create mixed charge WITHOUT rule -> verifies 'Pendiente determinar' (NO 50/50)
        await page.getByRole('button', { name: /Caja y Movimientos/i }).click();
        await page.getByRole('button', { name: /Registrar Prestación \/ Cobro/i }).click();
        const chModal = page.locator('form').filter({ hasText: 'Registrar Prestación en Caja / Cuenta Corriente' });
        await chModal.locator('select').nth(0).selectOption(patientId);
        await chModal.locator('select').nth(1).selectOption({ label: 'Consulta Multiespecialidad ($25.000,00)' });
        await chModal.locator('select').nth(2).selectOption('mixto');
        await chModal.getByRole('button', { name: 'Registrar', exact: true }).click();

        await page.waitForSelector('text=Pendiente determinar', { timeout: 10000 });
        ok('Prestación mixta sin convenio se muestra como "Pendiente determinar" en UI (sin reparto 50/50)');

        // Explicitly assign coverage (15000 OS + 10000 copay)
        await page.getByRole('button', { name: 'Asignar cobertura' }).click();
        const covModal = page.locator('form').filter({ hasText: 'Asignar Cobertura' });
        await covModal.locator('input[placeholder*="Cobertura OS"]').fill('15000');
        await covModal.locator('input[placeholder*="Copago Paciente"]').fill('10000');
        await covModal.getByRole('button', { name: 'Guardar Cobertura' }).click();

        await page.waitForSelector('button:has-text("Cobrar")', { timeout: 10000 });
        await page.getByRole('button', { name: 'Cobrar' }).click();
        const payModal = page.locator('form').filter({ hasText: 'Registrar Cobro' });
        await payModal.locator('input[type="number"]').fill('5000');
        await payModal.getByRole('button', { name: 'Confirmar Cobro' }).click();

        await page.waitForSelector('text=Cobro registrado y saldo actualizado.', { timeout: 10000 });
        ok('Asignación explícita de cobertura y cobro parcial ($5.000) ejecutados desde UI');

        // Verify reconcilable reports tab
        await page.getByRole('button', { name: /Reportes Operativos/i }).click();
        await page.waitForSelector('text=Facturación vs Cobranza (Reconstruible)', { timeout: 10000 });
        await page.waitForSelector('text=$0,00', { timeout: 10000 });
        ok('Reportes Operativos renderizan métricas de actividad y conciliación con Delta $0,00');

        // Mobile responsive check (390x844) across core screens
        await page.setViewportSize({ width: 390, height: 844 });
        for (const route of ['/dashboard/vitacore', '/dashboard/vitacore/turnos', '/dashboard/vitacore/administracion']) {
            await page.goto(`${BASE_URL}${route}`, { waitUntil: 'networkidle' });
            const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            assert.ok(overflow <= 24, `Unexpected horizontal overflow on mobile for ${route}: ${overflow}px`);
        }
        ok('Verificación responsive móvil (390x844) sin desbordamiento horizontal en pantallas principales');

        await context.close();
    }

    assert.equal(pageErrors.length, 0, `Uncaught browser pageerrors detected: ${pageErrors.join(' | ')}`);
    ok('Cero errores runtime (pageerror) de navegador en todo el circuito E2E');

    console.log('\n==================================================================');
    console.log(`PLAYWRIGHT UI E2E VITACORE VERIFICADO: ${passed} BLOQUES APROBADOS | 0 FALLIDOS`);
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
