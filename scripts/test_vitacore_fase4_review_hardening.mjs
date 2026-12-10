/**
 * NEOCONTA — FASE 4 VITACORE MEDICAL: REVIEW HARDENING TEST SUITE
 * Covers every observation raised on commit 5f0a6f5:
 *   1. Agenda: ignoreScheduleRules RBAC restriction + simultaneous concurrent bookings & reschedules
 *   2. ARCA Verification: authoritative tenant-scoped invoice verification + pendiente_conciliacion fallback
 *   3. Coberturas & Caja: zero automatic 50/50 split + pendiente_determinar + assign_coverage + concurrent partial payments
 *   4. Autoría Clínica: ownership enforcement, auditable suplencias, original preservation, mandatory matrícula & attributions
 *   5. Migraciones: mid-run crash recovery, consistent atomic manifests, mandatory reconciliation, tenant/window/post-migration-activity rollback protection
 *   6. Defensa IA Gemini: mandatory authenticated patientId (rejects client-supplied history) + dynamic patient PII redaction
 *
 * Uses strictly isolated temporary SQLite DB and temporary data directory (NEVER touches workspace data).
 */
import assert from 'assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { SignJWT } from 'jose';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vitacore-hardening-'));
const dbFile = path.join(tmpDir, 'hardening.db');
const dataDir = path.join(tmpDir, 'data');
const usersJsonPath = path.join(dataDir, 'users.json');
const jwtSecret = 'test-vitacore-hardening-secret-key-at-least-32-chars-long';

process.env.DATABASE_URL = `file:${dbFile.replace(/\\/g, '/')}`;
process.env.NEOCONTA_DATA_DIR = dataDir;
process.env.USERS_JSON_PATH = usersJsonPath;
process.env.JWT_SECRET = jwtSecret;
delete process.env.GEMINI_API_KEY;

execSync('npx prisma db push --skip-generate --accept-data-loss', {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    stdio: 'pipe'
});

const { default: prisma } = await import('../lib/db.js');
const { hashPassword } = await import('../lib/auth.js');
const { buildMinimizedClinicalPrompt, redactKnownPatientPii } = await import('../lib/vitacore/aiSafety.js');
const {
    migrateTenantVitacoreJsonToPrisma,
    rollbackVitacoreMigration
} = await import('../lib/vitacore/migrationService.js');

const appointmentsRoute = await import('../app/api/vitacore/appointments/route.js');
const schedulesRoute = await import('../app/api/vitacore/schedules/route.js');
const patientsRoute = await import('../app/api/vitacore/patients/route.js');
const consultationsRoute = await import('../app/api/vitacore/consultations/route.js');
const prescriptionsRoute = await import('../app/api/vitacore/prescriptions/route.js');
const ordersRoute = await import('../app/api/vitacore/orders/route.js');
const billingRoute = await import('../app/api/vitacore/billing/route.js');
const aiRoute = await import('../app/api/vitacore/ai/route.js');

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
    console.log('==================================================================');
    console.log(' NEOCONTA FASE 4 — VITACORE REVIEW HARDENING & CONCURRENCY SUITE');
    console.log('==================================================================\n');

    const pwHash = await hashPassword('Hardening#2026');
    const users = {
        clinicA: await prisma.user.create({ data: { id: 'h_clinic_a', nombre: 'Clínica Hardening A', email: 'ha@test.local', password: pwHash, role: 'cliente', status: 'active' } }),
        clinicB: await prisma.user.create({ data: { id: 'h_clinic_b', nombre: 'Clínica Hardening B', email: 'hb@test.local', password: pwHash, role: 'cliente', status: 'active' } }),
        adminA: await prisma.user.create({ data: { id: 'h_admin_a', nombre: 'Admin A', email: 'admina@test.local', password: pwHash, role: 'vitacore-admin', parentId: 'h_clinic_a', status: 'active' } }),
        recepA: await prisma.user.create({ data: { id: 'h_recep_a', nombre: 'Recepción A', email: 'recepa@test.local', password: pwHash, role: 'vitacore-receptionist', parentId: 'h_clinic_a', status: 'active' } }),
        profA: await prisma.user.create({ data: { id: 'h_prof_a', nombre: 'Dra. Laura Méndez', email: 'laura@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'h_clinic_a', status: 'active' } }),
        profBNoCover: await prisma.user.create({ data: { id: 'h_prof_b', nombre: 'Dr. Diego Salas', email: 'diego@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'h_clinic_a', status: 'active' } }),
        profCCover: await prisma.user.create({ data: { id: 'h_prof_c', nombre: 'Dra. Carla Suplente', email: 'carla@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'h_clinic_a', status: 'active' } }),
        profDNoMat: await prisma.user.create({ data: { id: 'h_prof_d', nombre: 'Prof. Sin Matrícula', email: 'sinmat@test.local', password: pwHash, role: 'vitacore-professional', parentId: 'h_clinic_a', status: 'active' } })
    };

    await prisma.vitacoreProfessionalProfile.createMany({
        data: [
            {
                userId: 'h_clinic_a', accountId: 'h_prof_a', role: 'vitacore-professional',
                nombre: 'Dra. Laura Méndez', email: 'laura@test.local', specialty: 'medicina_general',
                matricula: 'MN-10101', matriculaVerified: true, canPrescribe: true, canOrderStudies: true,
                canSignClinicalNotes: true, canCoverOtherProfessionals: false, status: 'active'
            },
            {
                userId: 'h_clinic_a', accountId: 'h_prof_b', role: 'vitacore-professional',
                nombre: 'Dr. Diego Salas', email: 'diego@test.local', specialty: 'odontologia',
                matricula: 'MP-20202', matriculaVerified: true, canPrescribe: true, canOrderStudies: true,
                canSignClinicalNotes: true, canCoverOtherProfessionals: false, status: 'active'
            },
            {
                userId: 'h_clinic_a', accountId: 'h_prof_c', role: 'vitacore-professional',
                nombre: 'Dra. Carla Suplente', email: 'carla@test.local', specialty: 'medicina_general',
                matricula: 'MN-30303', matriculaVerified: true, canPrescribe: true, canOrderStudies: true,
                canSignClinicalNotes: true, canCoverOtherProfessionals: true, status: 'active'
            },
            {
                userId: 'h_clinic_a', accountId: 'h_prof_d', role: 'vitacore-professional',
                nombre: 'Prof. Sin Matrícula', email: 'sinmat@test.local', specialty: 'medicina_general',
                matricula: null, matriculaVerified: false, canPrescribe: true, canOrderStudies: true,
                canSignClinicalNotes: true, canCoverOtherProfessionals: false, status: 'active'
            }
        ]
    });

    const cookies = {};
    for (const [k, u] of Object.entries(users)) {
        cookies[k] = await makeSessionCookie(u);
    }

    const patRes = await patientsRoute.POST(makeReq('/api/vitacore/patients', {
        method: 'POST',
        cookie: cookies.recepA,
        body: {
            patient: {
                name: 'Valeria Fernández',
                dni: '36.987.654',
                birthDate: '1990-05-10',
                phone: '1166667777',
                email: 'valeria.fernandez@correo.test',
                obraSocial: 'Galeno 330',
                affiliateNumber: 'GAL-554433'
            }
        }
    }));
    assert.equal(patRes.status, 200);
    const pat = (await patRes.json()).patient;

    // =========================================================================
    // 1. AGENDA: ignoreScheduleRules RBAC + CONCURRENT BOOKINGS & RESCHEDULES
    // =========================================================================
    console.log('1. Agenda: restricción de ignoreScheduleRules y prevención de solapamientos concurrentes:');
    // Monday 2026-12-21
    const testDate = '2026-12-21';
    const holidayDate = '2026-12-25';

    await schedulesRoute.POST(makeReq('/api/vitacore/schedules', {
        method: 'POST',
        cookie: cookies.adminA,
        body: {
            kind: 'rule',
            rule: {
                professionalId: 'h_prof_a',
                dayOfWeek: 1,
                startTime: '09:00',
                endTime: '12:00',
                slotDurationMinutes: 30
            }
        }
    }));
    await schedulesRoute.POST(makeReq('/api/vitacore/schedules', {
        method: 'POST',
        cookie: cookies.adminA,
        body: { kind: 'exception', exception: { date: holidayDate, type: 'feriado', reason: 'Feriado prueba' } }
    }));

    // Receptionist attempting ignoreScheduleRules (outside 09:00-12:00) -> MUST return 403
    const recepBypass = await appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
        method: 'POST',
        cookie: cookies.recepA,
        body: {
            ignoreScheduleRules: true,
            appointment: { patientId: pat.id, patientName: pat.name, patientPhone: pat.phone, professionalId: 'h_prof_a', date: testDate, time: '15:00' }
        }
    }));
    assert.equal(recepBypass.status, 403);

    // Professional attempting ignoreScheduleRules -> MUST return 403
    const profBypass = await appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            ignoreScheduleRules: true,
            appointment: { patientId: pat.id, patientName: pat.name, patientPhone: pat.phone, professionalId: 'h_prof_a', date: testDate, time: '15:00' }
        }
    }));
    assert.equal(profBypass.status, 403);
    ok('Recepción y profesionales NO pueden saltear reglas horarias con ignoreScheduleRules (403)');

    // Admin allowed to override regular schedule hours (15:00 outside 09:00-12:00) with explicit audit log
    const adminOverride = await appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
        method: 'POST',
        cookie: cookies.adminA,
        body: {
            ignoreScheduleRules: true,
            appointment: { patientId: pat.id, patientName: pat.name, patientPhone: pat.phone, professionalId: 'h_prof_a', date: testDate, time: '15:00' }
        }
    }));
    assert.equal(adminOverride.status, 201);
    const overrideAudit = await prisma.vitacoreAuditLog.findFirst({
        where: { userId: 'h_clinic_a', action: 'appointment.create_schedule_override' }
    });
    assert.ok(overrideAudit, 'Administrative schedule override must be audited');
    ok('Administración puede realizar sobreturno fuera de franja y queda auditado');

    // CONCURRENCY TEST A: 5 simultaneous bookings for exact same professional + date + time
    const burstBookings = await Promise.all(
        [1, 2, 3, 4, 5].map(idx =>
            appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
                method: 'POST',
                cookie: cookies.recepA,
                body: {
                    appointment: {
                        patientId: pat.id,
                        patientName: `Paciente Simultáneo ${idx}`,
                        patientPhone: `115550000${idx}`,
                        professionalId: 'h_prof_a',
                        date: testDate,
                        time: '10:00',
                        durationMinutes: 30
                    }
                }
            }))
        )
    );
    const bookingStatuses = burstBookings.map(r => r.status).sort();
    assert.deepEqual(bookingStatuses, [201, 409, 409, 409, 409], `Expected strictly 1x201 and 4x409, got ${bookingStatuses}`);
    const dbApptsAt10 = await prisma.appointment.findMany({
        where: { userId: 'h_clinic_a', professionalId: 'h_prof_a', date: testDate, time: '10:00' }
    });
    assert.equal(dbApptsAt10.length, 1);
    ok('5 reservas simultáneas para el mismo horario -> estrictamente 1 creada (201) y 4 rechazadas (409)');

    // CONCURRENCY TEST B: 2 existing appointments simultaneously rescheduling into the SAME target slot 11:00
    const a1Res = await appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
        method: 'POST',
        cookie: cookies.recepA,
        body: { appointment: { patientName: 'Resched 1', patientPhone: '111', professionalId: 'h_prof_a', date: testDate, time: '09:00', durationMinutes: 30 } }
    }));
    const a2Res = await appointmentsRoute.POST(makeReq('/api/vitacore/appointments', {
        method: 'POST',
        cookie: cookies.recepA,
        body: { appointment: { patientName: 'Resched 2', patientPhone: '222', professionalId: 'h_prof_a', date: testDate, time: '09:30', durationMinutes: 30 } }
    }));
    assert.equal(a1Res.status, 201);
    assert.equal(a2Res.status, 201);
    const a1Id = (await a1Res.json()).appointment.id;
    const a2Id = (await a2Res.json()).appointment.id;

    const concurrentResched = await Promise.all([
        appointmentsRoute.PUT(makeReq('/api/vitacore/appointments', {
            method: 'PUT',
            cookie: cookies.recepA,
            body: { appointmentId: a1Id, action: 'reschedule', updatedData: { date: testDate, time: '11:00', durationMinutes: 30 } }
        })),
        appointmentsRoute.PUT(makeReq('/api/vitacore/appointments', {
            method: 'PUT',
            cookie: cookies.recepA,
            body: { appointmentId: a2Id, action: 'reschedule', updatedData: { date: testDate, time: '11:00', durationMinutes: 30 } }
        }))
    ]);
    assert.deepEqual(concurrentResched.map(r => r.status).sort(), [200, 409]);
    ok('Reprogramaciones simultáneas hacia el mismo horario -> estrictamente 1 aprobada (200) y 1 rechazada (409)');

    // =========================================================================
    // 2. ARCA INVOICE VERIFICATION (NO BROWSER TRUST + PENDIENTE_CONCILIACION)
    // =========================================================================
    console.log('\n2. Facturación ARCA: verificación estricta contra comprobantes fiscales del mismo tenant:');
    const billRes = await billingRoute.POST(makeReq('/api/vitacore/billing', {
        method: 'POST',
        cookie: cookies.adminA,
        body: {
            charge: {
                patientId: pat.id,
                serviceName: 'Consulta Clínica General',
                coverageType: 'particular',
                totalAmount: 20000
            }
        }
    }));
    assert.equal(billRes.status, 201);
    const billId = (await billRes.json()).record.id;

    // 2a. Fake CAE from browser -> 422 + pendiente_conciliacion
    const fakeCae = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: { recordId: billId, action: 'link_arca_invoice', invoice: { cae: '12345678901234', invoiceNumber: '00001-00000001' } }
    }));
    const fakeCaeJson = await fakeCae.json();
    assert.equal(fakeCae.status, 422);
    assert.equal(fakeCaeJson.record.invoiceStatus, 'pendiente_conciliacion');
    assert.equal(fakeCaeJson.record.invoiceCae, null);
    ok('CAE inexistente enviado desde navegador -> rechazado (422) y marcado pendiente_conciliacion');

    // 2b. Authentic CAE belonging to ANOTHER tenant (h_clinic_b) -> MUST be rejected 422
    await prisma.invoice.create({
        data: {
            userId: 'h_clinic_b', cbteTipo: 11, cbteDesde: 10, cbteHasta: 10,
            impTotal: 20000, docTipo: 96, docNro: '36987654', cae: '77777777777777', caeVto: '20261231',
            afipResponse: JSON.stringify({ resultado: 'A', cae: '77777777777777' })
        }
    });
    const crossTenantCae = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: { recordId: billId, action: 'link_arca_invoice', invoice: { cae: '77777777777777', invoiceNumber: '00001-00000010' } }
    }));
    assert.equal(crossTenantCae.status, 422);
    assert.equal((await crossTenantCae.json()).record.invoiceStatus, 'pendiente_conciliacion');
    ok('CAE auténtico perteneciente a otro tenant -> bloqueado (422) y pendiente_conciliacion');

    // 2c. External unverified import or rejected invoice or credit note or DNI mismatch or insufficient amount -> all 422
    await prisma.invoice.createMany({
        data: [
            {
                userId: 'h_clinic_a', cbteTipo: 11, cbteDesde: 11, cbteHasta: 11,
                impTotal: 20000, docTipo: 96, docNro: '36987654', cae: '11111111111111', caeVto: '20261231',
                afipResponse: JSON.stringify({ resultado: 'R', status: 'rechazado' })
            },
            {
                userId: 'h_clinic_a', cbteTipo: 13, cbteDesde: 12, cbteHasta: 12,
                impTotal: 20000, docTipo: 96, docNro: '36987654', cae: '22222222222222', caeVto: '20261231',
                afipResponse: JSON.stringify({ resultado: 'A' })
            },
            {
                userId: 'h_clinic_a', cbteTipo: 11, cbteDesde: 13, cbteHasta: 13,
                impTotal: 20000, docTipo: 96, docNro: '99999999', cae: '33333333333333', caeVto: '20261231',
                afipResponse: JSON.stringify({ resultado: 'A' })
            },
            {
                userId: 'h_clinic_a', cbteTipo: 11, cbteDesde: 14, cbteHasta: 14,
                impTotal: 5000, docTipo: 96, docNro: '36987654', cae: '44444444444444', caeVto: '20261231',
                afipResponse: JSON.stringify({ resultado: 'A' })
            },
            {
                userId: 'h_clinic_a', cbteTipo: 11, cbteDesde: 15, cbteHasta: 15,
                impTotal: 20000, docTipo: 96, docNro: '36987654', cae: '55555555555555', caeVto: '20261231',
                afipResponse: JSON.stringify({ source: 'external_import', resultado: 'A' })
            }
        ]
    });
    for (const [cae, num, label] of [
        ['11111111111111', '00001-00000011', 'rechazado'],
        ['22222222222222', '00001-00000012', 'nota de crédito'],
        ['33333333333333', '00001-00000013', 'DNI inconsistente'],
        ['44444444444444', '00001-00000014', 'importe insuficiente'],
        ['55555555555555', '00001-00000015', 'importación externa no verificada']
    ]) {
        const res = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
            method: 'PUT',
            cookie: cookies.adminA,
            body: { recordId: billId, action: 'link_arca_invoice', invoice: { cae, invoiceNumber: num } }
        }));
        assert.equal(res.status, 422, `Expected 422 for ${label}`);
    }
    ok('Rechaza facturas rechazadas, notas de crédito, DNI distinto, importe menor e importaciones externas (422)');

    // 2d. Authentic same-tenant approved invoice -> 200 facturado_arca; reusing same CAE beyond impTotal -> 422
    await prisma.invoice.create({
        data: {
            userId: 'h_clinic_a', cbteTipo: 11, cbteDesde: 50, cbteHasta: 50,
            impTotal: 20000, docTipo: 96, docNro: '36987654', cae: '76543210987654', caeVto: '20261231',
            afipResponse: JSON.stringify({ resultado: 'A', cae: '76543210987654', status: 'aprobado' })
        }
    });
    const okCae = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: { recordId: billId, action: 'link_arca_invoice', invoice: { cae: '76543210987654', invoiceNumber: '00001-00000050' } }
    }));
    const okCaeJson = await okCae.json();
    assert.equal(okCae.status, 200);
    assert.equal(okCaeJson.record.invoiceStatus, 'facturado_arca');
    assert.equal(okCaeJson.verified, true);

    // Second charge trying to reuse already fully-allocated CAE -> 422
    const bill2Res = await billingRoute.POST(makeReq('/api/vitacore/billing', {
        method: 'POST',
        cookie: cookies.adminA,
        body: { charge: { patientId: pat.id, serviceName: 'Otra consulta', coverageType: 'particular', totalAmount: 10000 } }
    }));
    const bill2Id = (await bill2Res.json()).record.id;
    const reuseCae = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: { recordId: bill2Id, action: 'link_arca_invoice', invoice: { cae: '76543210987654', invoiceNumber: '00001-00000050' } }
    }));
    assert.equal(reuseCae.status, 422);
    ok('Comprobante ARCA auténtico del tenant vincula (200) y previene sobreasignación del mismo CAE (422)');

    // =========================================================================
    // 3. COBERTURAS & CAJA: NO 50/50 + ASSIGN_COVERAGE + CONCURRENT PAYMENTS
    // =========================================================================
    console.log('\n3. Coberturas y caja: sin reparto automático 50/50 y control de pagos parciales concurrentes:');
    // Mixed charge without service rule or explicit amounts -> pendiente_determinar (NO 50/50!)
    const mixedUnconfigured = await billingRoute.POST(makeReq('/api/vitacore/billing', {
        method: 'POST',
        cookie: cookies.adminA,
        body: {
            charge: {
                patientId: pat.id,
                serviceName: 'Consulta sin convenio configurado',
                coverageType: 'mixto',
                obraSocial: 'Obra Social Sin Convenio',
                totalAmount: 10000
            }
        }
    }));
    assert.equal(mixedUnconfigured.status, 201);
    const pendingCovRec = (await mixedUnconfigured.json()).record;
    assert.equal(pendingCovRec.coverageType, 'pendiente_determinar');
    assert.equal(pendingCovRec.coverageStatus, 'pendiente_determinar');
    assert.equal(pendingCovRec.coverageAmount, 0);
    assert.equal(pendingCovRec.patientCopay, 0);

    // Attempting payment before assigning coverage -> 409
    const payBeforeCov = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: { recordId: pendingCovRec.id, action: 'record_payment', payment: { amount: 2000, method: 'Efectivo' } }
    }));
    assert.equal(payBeforeCov.status, 409);

    // Invalid explicit split (sum != 10000) -> 400
    const badSplit = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: {
            recordId: pendingCovRec.id,
            action: 'assign_coverage',
            coverage: { coverageType: 'mixto', obraSocial: 'Obra Social Sin Convenio', coverageAmount: 4000, patientCopay: 3000 }
        }
    }));
    assert.equal(badSplit.status, 400);

    // Valid explicit split (7000 + 3000 = 10000) -> 200
    const goodSplit = await billingRoute.PUT(makeReq('/api/vitacore/billing', {
        method: 'PUT',
        cookie: cookies.adminA,
        body: {
            recordId: pendingCovRec.id,
            action: 'assign_coverage',
            coverage: { coverageType: 'mixto', obraSocial: 'Obra Social Sin Convenio', coverageAmount: 7000, patientCopay: 3000 }
        }
    }));
    const goodSplitJson = await goodSplit.json();
    assert.equal(goodSplit.status, 200);
    assert.equal(goodSplitJson.record.coverageStatus, 'asignada');
    assert.equal(goodSplitJson.record.coverageAmount, 7000);
    assert.equal(goodSplitJson.record.patientCopay, 3000);
    ok('Prestación mixta sin convenio marca pendiente_determinar (sin 50/50), bloquea cobros (409) y exige asignación explícita');

    // CONCURRENCY TEST C: 4 simultaneous partial payments of $6000 on $10000 balance -> strictly 1 succeeds, 3 fail 400
    const concurrentOverPays = await Promise.all(
        [1, 2, 3, 4].map(i =>
            billingRoute.PUT(makeReq('/api/vitacore/billing', {
                method: 'PUT',
                cookie: cookies.adminA,
                body: {
                    recordId: pendingCovRec.id,
                    action: 'record_payment',
                    payment: { amount: 6000, method: 'Transferencia', reference: `CONC-${i}` }
                }
            }))
        )
    );
    assert.deepEqual(concurrentOverPays.map(r => r.status).sort(), [200, 400, 400, 400]);
    const recAfterBurst = await prisma.vitacoreBillingRecord.findUnique({ where: { id: pendingCovRec.id } });
    assert.equal(recAfterBurst.paidAmount, 6000);
    assert.equal(recAfterBurst.balanceAmount, 4000);

    // CONCURRENCY TEST D: 2 simultaneous valid partial payments of $2000 on remaining $4000 -> BOTH succeed with zero lost updates!
    const concurrentValidPays = await Promise.all([
        billingRoute.PUT(makeReq('/api/vitacore/billing', {
            method: 'PUT',
            cookie: cookies.adminA,
            body: { recordId: pendingCovRec.id, action: 'record_payment', payment: { amount: 2000, method: 'Efectivo', reference: 'P-A' } }
        })),
        billingRoute.PUT(makeReq('/api/vitacore/billing', {
            method: 'PUT',
            cookie: cookies.adminA,
            body: { recordId: pendingCovRec.id, action: 'record_payment', payment: { amount: 2000, method: 'Tarjeta de Débito', reference: 'P-B' } }
        }))
    ]);
    assert.deepEqual(concurrentValidPays.map(r => r.status), [200, 200]);
    const recFinal = await prisma.vitacoreBillingRecord.findUnique({ where: { id: pendingCovRec.id } });
    assert.equal(recFinal.paidAmount, 10000);
    assert.equal(recFinal.balanceAmount, 0);
    assert.equal(recFinal.paymentStatus, 'pagado');
    assert.equal(JSON.parse(recFinal.paymentsJson).length, 3);
    ok('Pagos parciales concurrentes serializados: 0 sobrepagos y 0 actualizaciones perdidas');

    // =========================================================================
    // 4. AUTORÍA CLÍNICA, SUPLENCIAS AUDITABLES Y MATRÍCULA OBLIGATORIA
    // =========================================================================
    console.log('\n4. Autoría clínica, suplencias explícitas auditables y matrícula obligatoria:');
    // Prof A creates a draft consultation
    const cDraftRes = await consultationsRoute.POST(makeReq('/api/vitacore/consultations', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            patientId: pat.id,
            consultation: { reason: 'Control clínico', observations: 'Evolución original de Dra. Laura', status: 'borrador' }
        }
    }));
    assert.equal(cDraftRes.status, 201);
    const cDraftId = (await cDraftRes.json()).consultation.id;

    // Prof B (NO canCoverOtherProfessionals) tries to edit, close, or annul Prof A's consultation -> ALL 403!
    assert.equal((await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT', cookie: cookies.profBNoCover,
        body: { patientId: pat.id, consultationId: cDraftId, updatedData: { observations: 'Intento ajeno' } }
    }))).status, 403);
    assert.equal((await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT', cookie: cookies.profBNoCover,
        body: { patientId: pat.id, consultationId: cDraftId, action: 'close', isSuplencia: true, suplenciaReason: 'Intento sin permiso' }
    }))).status, 403);
    assert.equal((await consultationsRoute.DELETE(makeReq(`/api/vitacore/consultations?patientId=${pat.id}&consultationId=${cDraftId}&reason=Intento+ajeno`, {
        method: 'DELETE', cookie: cookies.profBNoCover
    }))).status, 403);
    ok('Profesional sin permiso de suplencia bloqueado (403) para editar, cerrar o anular evoluciones ajenas');

    // Prof C (WITH canCoverOtherProfessionals) WITHOUT explicit suplencia declaration -> 403
    assert.equal((await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT', cookie: cookies.profCCover,
        body: { patientId: pat.id, consultationId: cDraftId, action: 'close', updatedData: { observations: 'Cierre sin declarar suplencia' } }
    }))).status, 403);

    // Prof C WITH explicit suplencia declaration & reason -> 200, preserves original author + version snapshot + audit log
    const supClose = await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT',
        cookie: cookies.profCCover,
        body: {
            patientId: pat.id,
            consultationId: cDraftId,
            action: 'close',
            isSuplencia: true,
            suplenciaReason: 'Licencia médica de Dra. Laura Méndez',
            updatedData: { observations: 'Cierre de evolución en suplencia autorizada' }
        }
    }));
    const supCloseJson = await supClose.json();
    assert.equal(supClose.status, 200);
    assert.equal(supCloseJson.consultation.authorUserId, 'h_prof_a'); // original author preserved!
    assert.equal(supCloseJson.consultation.suplenciaBy, 'h_prof_c');
    assert.equal(supCloseJson.consultation.versionHistory[0].snapshot.observations, 'Evolución original de Dra. Laura');

    // Prof C adds rectification addendum in suplencia -> preserves closed text & records suplencia in addendum
    const supAddendum = await consultationsRoute.PUT(makeReq('/api/vitacore/consultations', {
        method: 'PUT',
        cookie: cookies.profCCover,
        body: {
            patientId: pat.id,
            consultationId: cDraftId,
            action: 'add_addendum',
            isSuplencia: true,
            suplenciaReason: 'Guardia de cobertura clínica',
            addendum: { type: 'rectificacion', text: 'Se aclara dosis de medicación habitual.' }
        }
    }));
    const supAddJson = await supAddendum.json();
    assert.equal(supAddendum.status, 200);
    assert.equal(supAddJson.consultation.observations, 'Cierre de evolución en suplencia autorizada');
    assert.equal(supAddJson.consultation.addenda[0].isSuplencia, true);
    assert.equal(supAddJson.consultation.addenda[0].authorId, 'h_prof_c');
    const supAudit = await prisma.vitacoreAuditLog.findFirst({
        where: { userId: 'h_clinic_a', action: 'consultation.suplencia_close' }
    });
    assert.ok(supAudit);
    ok('Suplencia autorizada exige declaración y motivo, preserva autor/registro original y deja traza auditable');

    // Prof D without matrícula -> MUST be rejected (422) when issuing prescription or medical order
    const noMatRx = await prescriptionsRoute.POST(makeReq('/api/vitacore/prescriptions', {
        method: 'POST',
        cookie: cookies.profDNoMat,
        body: { prescription: { patientId: pat.id, medications: [{ name: 'Paracetamol 500mg', dosage: 'c/8h' }] } }
    }));
    assert.equal(noMatRx.status, 422);
    const noMatOrd = await ordersRoute.POST(makeReq('/api/vitacore/orders', {
        method: 'POST',
        cookie: cookies.profDNoMat,
        body: { order: { patientId: pat.id, studies: [{ name: 'Hemograma' }] } }
    }));
    assert.equal(noMatOrd.status, 422);

    // Prof A (with matrícula) issues prescription; Prof B cannot annul it (403)
    const validRx = await prescriptionsRoute.POST(makeReq('/api/vitacore/prescriptions', {
        method: 'POST',
        cookie: cookies.profA,
        body: { prescription: { patientId: pat.id, medications: [{ name: 'Amoxicilina 500mg', dosage: 'c/8h' }] } }
    }));
    assert.equal(validRx.status, 201);
    const rxId = (await validRx.json()).prescription.id;
    const foreignAnnulRx = await prescriptionsRoute.DELETE(makeReq(`/api/vitacore/prescriptions?prescriptionId=${rxId}&reason=Intento+ajeno`, {
        method: 'DELETE',
        cookie: cookies.profBNoCover
    }));
    assert.equal(foreignAnnulRx.status, 403);
    ok('Matrícula profesional obligatoria en recetas/órdenes (422) y anulación protegida por autoría (403)');

    // =========================================================================
    // 5. MIGRACIONES: CRASH RECOVERY, RECONCILIATION & SAFE ROLLBACK GUARDS
    // =========================================================================
    console.log('\n5. Migraciones: recuperación ante fallo intermedio, reconciliación y rollback restringido:');
    const migTenant = 'h_clinic_b';
    const migDir = path.join(dataDir, 'users', migTenant, 'vitacore');
    await fs.mkdir(migDir, { recursive: true });
    await fs.writeFile(path.join(migDir, 'patients.json'), JSON.stringify([
        {
            id: 'mig_p1', name: 'Paciente Migrado 1', dni: '22.333.444', phone: '1155551111',
            consultations: [{ id: 'mig_c1', date: '2025-05-01T09:00:00Z', reason: 'Control previo', observations: 'OK' }]
        }
    ], null, 2));
    await fs.writeFile(path.join(migDir, 'appointments.json'), JSON.stringify([
        { id: 'mig_a1', patientId: 'mig_p1', patientName: 'Paciente Migrado 1', date: '2025-05-01', time: '09:00', status: 'atendido' }
    ], null, 2));
    await fs.writeFile(path.join(migDir, 'prescriptions.json'), JSON.stringify([
        { id: 'mig_rx1', hash: 'c'.repeat(64), patientId: 'mig_p1', patientName: 'Paciente Migrado 1', patientDni: '22.333.444', medications: [{ name: 'Aspirina 100mg' }], issuedAt: '2025-05-01T09:30:00Z' }
    ], null, 2));

    const manifestPath = path.join(tmpDir, 'crash_manifest.json');

    // 5a. Simulate mid-run crash right after appointments step
    let crashed = false;
    try {
        await migrateTenantVitacoreJsonToPrisma(migTenant, {
            dryRun: false,
            manifestPath,
            rollbackWindowMinutes: 60,
            injectCrashAfterStep: 'appointments'
        });
    } catch (err) {
        crashed = err.code === 'SIMULATED_CRASH';
    }
    assert.equal(crashed, true, 'Expected simulated mid-migration crash');
    const partialManifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
    assert.equal(partialManifest.tenants[0].status, 'failed');
    assert.equal(partialManifest.tenants[0].failedStep, 'appointments');
    assert.deepEqual(partialManifest.tenants[0].createdIds.patients, ['mig_p1']);
    assert.deepEqual(partialManifest.tenants[0].createdIds.appointments, ['mig_a1']);
    assert.equal(partialManifest.tenants[0].createdIds.prescriptions.length, 0);

    // 5b. Resume migration on same manifest -> completes cleanly, preserves prior createdIds, passes mandatory reconciliation
    const resumed = await migrateTenantVitacoreJsonToPrisma(migTenant, {
        dryRun: false,
        manifestPath,
        rollbackWindowMinutes: 60
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.resumedFromPreviousRun, true);
    assert.equal(resumed.reconciliation.passed, true);
    assert.equal(resumed.reconciliation.totalMissing, 0);
    assert.deepEqual(resumed.createdIds.patients, ['mig_p1']);
    assert.deepEqual(resumed.createdIds.consultations, ['mig_c1']);
    assert.deepEqual(resumed.createdIds.appointments, ['mig_a1']);
    assert.deepEqual(resumed.createdIds.prescriptions, ['mig_rx1']);
    ok('Interrupción parcial deja manifiesto atómico consistente y reanudación idempotente completa con reconciliación');

    // 5c. Rollback without tenantId -> REJECTED
    await assert.rejects(
        () => rollbackVitacoreMigration(manifestPath, {}),
        (err) => err.code === 'ROLLBACK_TENANT_REQUIRED'
    );
    // 5d. Rollback with wrong tenantId -> REJECTED
    await assert.rejects(
        () => rollbackVitacoreMigration(manifestPath, { tenantId: 'h_clinic_a' }),
        (err) => err.code === 'ROLLBACK_TENANT_NOT_FOUND'
    );
    // 5e. Rollback outside safe migration window -> REJECTED
    const expiredDate = new Date(Date.now() + 120 * 60 * 1000);
    await assert.rejects(
        () => rollbackVitacoreMigration(manifestPath, { tenantId: migTenant, now: expiredDate }),
        (err) => err.code === 'ROLLBACK_WINDOW_EXPIRED'
    );
    ok('Rollback restringido al tenant indicado y bloqueado fuera de la ventana de migración segura');

    // 5f. Create a NEW post-migration consultation on migrated patient -> rollback MUST ABORT without deleting anything!
    const postMigCons = await prisma.consultation.create({
        data: {
            id: 'post_mig_cons_1',
            userId: migTenant,
            patientId: 'mig_p1',
            date: '2026-12-22',
            reason: 'Nueva atención posterior a la migración',
            observations: 'Atención clínica que NUNCA debe borrarse en rollback',
            status: 'cerrada'
        }
    });
    await assert.rejects(
        () => rollbackVitacoreMigration(manifestPath, { tenantId: migTenant }),
        (err) => err.code === 'POST_MIGRATION_ACTIVITY_DETECTED'
    );
    assert.ok(await prisma.consultation.findUnique({ where: { id: postMigCons.id } }), 'Post-migration consultation MUST survive!');
    assert.ok(await prisma.patient.findUnique({ where: { id: 'mig_p1' } }), 'Migrated patient MUST survive when blocked!');
    ok('Rollback aborta con POST_MIGRATION_ACTIVITY_DETECTED sin borrar nuevas atenciones posteriores');

    // Remove the synthetic post-migration consultation and verify rollback succeeds cleanly inside safe window
    await prisma.consultation.delete({ where: { id: postMigCons.id } });
    const cleanRb = await rollbackVitacoreMigration(manifestPath, { tenantId: migTenant });
    assert.equal(cleanRb.success, true);
    assert.equal(cleanRb.rolledBack.patients, 1);
    assert.equal(cleanRb.rolledBack.consultations, 1);
    assert.equal(cleanRb.rolledBack.prescriptions, 1);
    // Verify Clinic A records were completely untouched by Clinic B rollback
    assert.ok(await prisma.patient.findUnique({ where: { id: pat.id } }));
    ok('Rollback limpio dentro de ventana segura sin actividad posterior revierte solo al tenant objetivo');

    // =========================================================================
    // 6. DEFENSA ADICIONAL IA GEMINI: MINIMIZACIÓN PII + RECHAZO DE HISTORIA DEL CLIENTE
    // =========================================================================
    console.log('\n6. Defensa IA Gemini: fuente autenticada obligatoria y redacción dinámica de PII:');
    // Sending forged patient history without patientId -> MUST return 400!
    const forgedAiRes = await aiRoute.POST(makeReq('/api/vitacore/ai', {
        method: 'POST',
        cookie: cookies.profA,
        body: {
            action: 'summary',
            patient: {
                name: 'Paciente Inventado por Cliente',
                dni: '99999999',
                consultations: [{ date: '2026-01-01', reason: 'Falso', observations: 'Historia inyectada' }]
            }
        }
    }));
    assert.equal(forgedAiRes.status, 400);

    // Cross-tenant patientId -> MUST return 404!
    const crossPatB = await prisma.patient.create({
        data: { userId: 'h_clinic_b', name: 'Paciente Privado B', dni: '44555666', normalizedDni: '44555666' }
    });
    const crossAiRes = await aiRoute.POST(makeReq('/api/vitacore/ai', {
        method: 'POST',
        cookie: cookies.profA,
        body: { action: 'summary', patientId: crossPatB.id }
    }));
    assert.equal(crossAiRes.status, 404);

    // Dynamic PII scrubbing removes patient's own name, surname, DNI, email, phone & affiliate from free text
    const scrubbedText = redactKnownPatientPii(
        'Paciente Valeria Fernández (DNI 36.987.654, tel 1166667777, email valeria.fernandez@correo.test, afi GAL-554433) consulta por cefalea.',
        pat
    );
    assert.ok(!scrubbedText.includes('Valeria'));
    assert.ok(!scrubbedText.includes('Fernández'));
    assert.ok(!scrubbedText.includes('36.987.654'));
    assert.ok(!scrubbedText.includes('1166667777'));
    assert.ok(!scrubbedText.includes('valeria.fernandez@correo.test'));
    assert.ok(!scrubbedText.includes('GAL-554433'));
    assert.ok(scrubbedText.includes('cefalea'));

    const { prompt: minPrompt, minimizedContext: minDto } = buildMinimizedClinicalPrompt({
        action: 'summary',
        patient: pat,
        consultations: [
            { date: '2026-12-21', reason: 'Control de Valeria Fernández', observations: 'DNI 36.987.654 refiere migraña' }
        ]
    });
    const serializedDto = JSON.stringify({ minDto, minPrompt });
    assert.ok(!serializedDto.includes('Valeria'));
    assert.ok(!serializedDto.includes('Fernández'));
    assert.ok(!serializedDto.includes('36.987.654'));
    assert.ok(!serializedDto.includes('GAL-554433'));
    ok('Gemini rechaza historias clínicas inyectadas por cliente (400/404) y redacta dinámicamente PII del paciente');

    console.log('\n==================================================================');
    console.log(`HARDENING FASE 4 VERIFICADO: ${passed} PRUEBAS APROBADAS | 0 FALLIDAS`);
    console.log('==================================================================\n');
} finally {
    await prisma.$disconnect();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
