import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { calculateChargeSplit, recomputePaymentTotals, roundMoney } from '@/lib/vitacore/billingEngine';
import { verifyTenantArcaInvoice } from '@/lib/vitacore/arcaVerifier';
import { withVitacoreLock } from '@/lib/vitacore/vitacoreLocker';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

function hydrateRecord(r) {
    if (!r) return null;
    return {
        ...r,
        payments: r.paymentsJson ? (() => { try { return JSON.parse(r.paymentsJson); } catch { return []; } })() : []
    };
}

// GET: List billing records or patient current account summary
export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'billing_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const tenantId = auth.tenantId;
        const patientId = searchParams.get('patientId');
        const paymentStatus = searchParams.get('paymentStatus');
        const invoiceStatus = searchParams.get('invoiceStatus');
        const dateFrom = searchParams.get('dateFrom');
        const dateTo = searchParams.get('dateTo');
        const mode = searchParams.get('mode') || 'list';

        const where = {
            userId: tenantId,
            ...(patientId ? { patientId: String(patientId) } : {}),
            ...(paymentStatus ? { paymentStatus: String(paymentStatus) } : {}),
            ...(invoiceStatus ? { invoiceStatus: String(invoiceStatus) } : {}),
            ...(dateFrom || dateTo ? {
                date: {
                    ...(dateFrom ? { gte: dateFrom } : {}),
                    ...(dateTo ? { lte: dateTo } : {})
                }
            } : {})
        };

        const records = await prisma.vitacoreBillingRecord.findMany({
            where,
            orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
        });

        const hydrated = records.map(hydrateRecord);

        if (mode === 'accounts') {
            const byPatient = {};
            for (const r of hydrated) {
                if (r.paymentStatus === 'anulado') continue;
                if (!byPatient[r.patientId]) {
                    byPatient[r.patientId] = {
                        patientId: r.patientId,
                        patientName: r.patientName,
                        recordsCount: 0,
                        totalAmount: 0,
                        coverageAmount: 0,
                        patientCopay: 0,
                        paidAmount: 0,
                        balanceAmount: 0
                    };
                }
                const acc = byPatient[r.patientId];
                acc.recordsCount++;
                acc.totalAmount = roundMoney(acc.totalAmount + r.totalAmount);
                acc.coverageAmount = roundMoney(acc.coverageAmount + r.coverageAmount);
                acc.patientCopay = roundMoney(acc.patientCopay + r.patientCopay);
                acc.paidAmount = roundMoney(acc.paidAmount + r.paidAmount);
                acc.balanceAmount = roundMoney(acc.balanceAmount + r.balanceAmount);
            }
            return NextResponse.json({
                success: true,
                accounts: Object.values(byPatient).sort((a, b) => b.balanceAmount - a.balanceAmount)
            });
        }

        const active = hydrated.filter(r => r.paymentStatus !== 'anulado');
        const summary = {
            totalCharged: roundMoney(active.reduce((s, r) => s + r.totalAmount, 0)),
            totalPaid: roundMoney(active.reduce((s, r) => s + r.paidAmount, 0)),
            totalBalance: roundMoney(active.reduce((s, r) => s + r.balanceAmount, 0)),
            totalCoverage: roundMoney(active.reduce((s, r) => s + r.coverageAmount, 0)),
            totalInvoicedArca: roundMoney(active.filter(r => r.invoiceStatus === 'facturado_arca').reduce((s, r) => s + r.totalAmount, 0)),
            pendingReconciliationCount: active.filter(r => r.invoiceStatus === 'pendiente_conciliacion').length,
            coveragePendingCount: active.filter(r => r.coverageStatus === 'pendiente_determinar').length
        };

        return NextResponse.json({ success: true, records: hydrated, summary });
    } catch (error) {
        console.error('Error in /api/vitacore/billing GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Register a charge (prestación) linked to patient, professional, appointment/consultation
export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, charge } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'billing_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!charge || !charge.patientId) {
            return NextResponse.json({ error: 'charge.patientId es requerido' }, { status: 400 });
        }

        const patient = await prisma.patient.findFirst({
            where: { id: String(charge.patientId), userId: tenantId }
        });
        if (!patient) {
            return NextResponse.json({ error: 'Paciente no encontrado en esta organización' }, { status: 404 });
        }

        let service = null;
        if (charge.serviceId) {
            service = await prisma.vitacoreServiceCatalog.findFirst({
                where: { id: String(charge.serviceId), userId: tenantId }
            });
        }

        const coverageRules = service?.coverageRulesJson
            ? (() => { try { return JSON.parse(service.coverageRulesJson); } catch { return []; } })()
            : [];

        // Respect the explicitly selected coverageType (patient's obraSocial is informative only — NEVER forces 'mixto'!)
        const requestedCoverageType = charge.coverageType || 'particular';
        const isParticular = requestedCoverageType === 'particular';
        const effectiveObraSocial = isParticular ? '' : String(charge.obraSocial || patient.obraSocial || '').trim();

        let split;
        try {
            split = calculateChargeSplit({
                basePrice: service?.basePrice ?? charge.totalAmount ?? 0,
                coverageType: requestedCoverageType,
                obraSocial: effectiveObraSocial,
                coverageRules,
                overrideTotalAmount: charge.totalAmount !== undefined && charge.totalAmount !== '' ? Number(charge.totalAmount) : null,
                overrideCoverageAmount: !isParticular && charge.coverageAmount !== undefined && charge.coverageAmount !== '' ? Number(charge.coverageAmount) : null,
                overridePatientCopay: !isParticular && charge.patientCopay !== undefined && charge.patientCopay !== '' ? Number(charge.patientCopay) : null
            });
        } catch (splitErr) {
            return NextResponse.json({ error: splitErr.message }, { status: 400 });
        }

        if (split.totalAmount <= 0) {
            return NextResponse.json({ error: 'El importe total de la prestación debe ser mayor a $0' }, { status: 400 });
        }

        // If coverage could not be determined (no rule & no explicit split), do NOT accept a blind initial payment
        if (split.coverageStatus === 'pendiente_determinar' && charge.initialPayment && Number(charge.initialPayment.amount) > 0) {
            return NextResponse.json({
                error: 'La cobertura elegida no posee convenio configurado ni asignación explícita. Definí primero el importe de cobertura y copago (o elegí Particular) antes de registrar cobros.',
                coverageStatus: 'pendiente_determinar'
            }, { status: 409 });
        }

        const initialPayments = [];
        if (charge.initialPayment && Number(charge.initialPayment.amount) > 0) {
            const amt = roundMoney(charge.initialPayment.amount);
            if (amt > split.totalAmount) {
                return NextResponse.json({ error: 'El pago inicial no puede superar el importe total de la prestación.' }, { status: 400 });
            }
            initialPayments.push({
                id: `pay_${crypto.randomBytes(5).toString('hex')}`,
                date: String(charge.initialPayment.date || charge.date || new Date().toISOString().slice(0, 10)),
                amount: amt,
                method: String(charge.initialPayment.method || 'Efectivo'),
                payerType: charge.initialPayment.payerType === 'obra_social' ? 'obra_social' : 'paciente',
                reference: String(charge.initialPayment.reference || ''),
                recordedBy: session.id,
                recordedByName: session.nombre,
                recordedAt: new Date().toISOString()
            });
        }

        const totals = recomputePaymentTotals(split.totalAmount, initialPayments);

        const created = await prisma.vitacoreBillingRecord.create({
            data: {
                userId: tenantId,
                patientId: patient.id,
                patientName: patient.name,
                professionalId: charge.professionalId ? String(charge.professionalId) : null,
                professionalName: charge.professionalName ? String(charge.professionalName) : null,
                appointmentId: charge.appointmentId ? String(charge.appointmentId) : null,
                consultationId: charge.consultationId ? String(charge.consultationId) : null,
                serviceId: service?.id || null,
                serviceName: String(charge.serviceName || service?.name || 'Consulta Médica').trim(),
                date: String(charge.date || new Date().toISOString().slice(0, 10)),
                coverageType: split.coverageType,
                coverageStatus: split.coverageStatus,
                obraSocial: isParticular ? null : (effectiveObraSocial || null),
                totalAmount: split.totalAmount,
                coverageAmount: split.coverageAmount,
                patientCopay: split.patientCopay,
                paidAmount: totals.paidAmount,
                balanceAmount: totals.balanceAmount,
                paymentStatus: totals.paymentStatus,
                paymentsJson: JSON.stringify(initialPayments),
                invoiceStatus: 'sin_facturar',
                notes: charge.notes ? String(charge.notes).trim() : null,
                createdBy: session.id,
                updatedBy: session.id
            }
        });

        await logVitacoreAudit({
            tenantId,
            session,
            action: 'billing.charge_create',
            entityType: 'billing_record',
            entityId: created.id,
            patientId: patient.id,
            details: {
                totalAmount: created.totalAmount,
                paidAmount: created.paidAmount,
                coverageType: created.coverageType,
                coverageStatus: created.coverageStatus
            },
            request
        });

        return NextResponse.json({
            success: true,
            coveragePending: created.coverageStatus === 'pendiente_determinar',
            record: hydrateRecord(created)
        }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/billing POST:', error);
        return NextResponse.json({ error: error.message || 'Error interno del servidor' }, { status: 500 });
    }
}

// PUT: Record concurrent-safe partial/full payment, assign coverage explicitly, verify & link ARCA invoice, or annul
export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, recordId, action, payment, invoice, coverage, reason } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'billing_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!recordId || !action) {
            return NextResponse.json({ error: 'recordId y action son requeridos' }, { status: 400 });
        }

        // Serialize all mutations to a billing record per tenant+recordId to prevent concurrent lost updates / overpayments
        const outcome = await withVitacoreLock(`billing:${tenantId}:${String(recordId)}`, async () => {
            const existing = await prisma.vitacoreBillingRecord.findFirst({
                where: { id: String(recordId), userId: tenantId }
            });
            if (!existing) {
                return { status: 404, payload: { error: 'Registro de caja/prestación no encontrado' } };
            }
            if (existing.paymentStatus === 'anulado') {
                return { status: 409, payload: { error: 'No se puede operar sobre un registro anulado.' } };
            }

            if (action === 'assign_coverage') {
                const covAmt = coverage?.coverageAmount !== undefined && coverage?.coverageAmount !== ''
                    ? roundMoney(coverage.coverageAmount)
                    : null;
                const copayAmt = coverage?.patientCopay !== undefined && coverage?.patientCopay !== ''
                    ? roundMoney(coverage.patientCopay)
                    : null;

                if (covAmt === null || copayAmt === null || covAmt < 0 || copayAmt < 0) {
                    return { status: 400, payload: { error: 'Debe indicar coverageAmount y patientCopay numéricos válidos (>= 0).' } };
                }
                if (Math.abs(roundMoney(covAmt + copayAmt) - roundMoney(existing.totalAmount)) > 0.01) {
                    return {
                        status: 400,
                        payload: {
                            error: `La suma de cobertura ($${covAmt}) y copago ($${copayAmt}) debe igualar el importe total ($${existing.totalAmount}).`
                        }
                    };
                }

                const nextType = covAmt > 0 && copayAmt > 0 ? 'mixto' : (covAmt >= existing.totalAmount ? 'obra_social' : 'particular');
                const updated = await prisma.vitacoreBillingRecord.update({
                    where: { id: existing.id },
                    data: {
                        coverageType: nextType,
                        coverageStatus: 'asignada',
                        obraSocial: coverage?.obraSocial !== undefined ? (coverage.obraSocial || null) : existing.obraSocial,
                        coverageAmount: covAmt,
                        patientCopay: copayAmt,
                        updatedBy: session.id
                    }
                });

                await logVitacoreAudit({
                    tenantId,
                    session,
                    action: 'billing.coverage_assigned',
                    entityType: 'billing_record',
                    entityId: existing.id,
                    patientId: existing.patientId,
                    details: { coverageType: nextType, coverageAmount: covAmt, patientCopay: copayAmt },
                    request
                });

                return { status: 200, payload: { success: true, record: hydrateRecord(updated) } };
            }

            if (action === 'record_payment') {
                if (existing.coverageStatus === 'pendiente_determinar' || existing.coverageType === 'pendiente_determinar') {
                    return {
                        status: 409,
                        payload: {
                            error: 'La cobertura de esta prestación está pendiente de determinar. Asigná explícitamente cobertura y copago antes de registrar cobros.',
                            coverageStatus: 'pendiente_determinar'
                        }
                    };
                }

                const amt = roundMoney(payment?.amount || 0);
                if (amt <= 0) {
                    return { status: 400, payload: { error: 'El monto del pago debe ser mayor a $0' } };
                }
                if (amt > roundMoney(existing.balanceAmount + 0.009)) {
                    return {
                        status: 400,
                        payload: { error: `El pago ($${amt}) supera el saldo pendiente ($${existing.balanceAmount}).` }
                    };
                }

                const payments = existing.paymentsJson ? JSON.parse(existing.paymentsJson) : [];
                const newPay = {
                    id: `pay_${crypto.randomBytes(5).toString('hex')}`,
                    date: String(payment.date || new Date().toISOString().slice(0, 10)),
                    amount: amt,
                    method: String(payment.method || 'Efectivo'),
                    payerType: payment.payerType === 'obra_social' ? 'obra_social' : 'paciente',
                    reference: String(payment.reference || ''),
                    recordedBy: session.id,
                    recordedByName: session.nombre,
                    recordedAt: new Date().toISOString()
                };
                payments.push(newPay);

                const totals = recomputePaymentTotals(existing.totalAmount, payments);
                const updated = await prisma.vitacoreBillingRecord.update({
                    where: { id: existing.id },
                    data: {
                        paidAmount: totals.paidAmount,
                        balanceAmount: totals.balanceAmount,
                        paymentStatus: totals.paymentStatus,
                        paymentsJson: JSON.stringify(payments),
                        updatedBy: session.id
                    }
                });

                await logVitacoreAudit({
                    tenantId,
                    session,
                    action: 'billing.payment_record',
                    entityType: 'billing_record',
                    entityId: existing.id,
                    patientId: existing.patientId,
                    details: { amount: amt, method: newPay.method, payerType: newPay.payerType, newBalance: totals.balanceAmount },
                    request
                });

                return { status: 200, payload: { success: true, payment: newPay, record: hydrateRecord(updated) } };
            }

            if (action === 'link_arca_invoice') {
                const patient = await prisma.patient.findFirst({
                    where: { id: existing.patientId, userId: tenantId },
                    select: { id: true, dni: true, name: true }
                });

                const verification = await verifyTenantArcaInvoice({
                    tenantId,
                    billingRecord: existing,
                    patient,
                    invoiceInput: invoice || {}
                });

                if (!verification.verified) {
                    // Keep/set record in `pendiente_conciliacion` — NEVER mark `facturado_arca` on unverified browser CAE
                    const pendingUpdated = await prisma.vitacoreBillingRecord.update({
                        where: { id: existing.id },
                        data: {
                            invoiceStatus: 'pendiente_conciliacion',
                            invoiceId: null,
                            invoiceCae: null,
                            invoiceNumber: null,
                            reconciliationNote: `[${verification.code}] ${verification.reason}`,
                            updatedBy: session.id
                        }
                    });

                    await logVitacoreAudit({
                        tenantId,
                        session,
                        action: 'billing.arca_invoice_verification_failed',
                        entityType: 'billing_record',
                        entityId: existing.id,
                        patientId: existing.patientId,
                        details: { code: verification.code, reason: verification.reason, providedCae: invoice?.cae || null },
                        request
                    });

                    return {
                        status: 422,
                        payload: {
                            success: false,
                            verified: false,
                            code: verification.code,
                            error: verification.reason,
                            invoiceStatus: 'pendiente_conciliacion',
                            record: hydrateRecord(pendingUpdated)
                        }
                    };
                }

                const vInv = verification.invoice;
                const updated = await prisma.vitacoreBillingRecord.update({
                    where: { id: existing.id },
                    data: {
                        invoiceId: vInv.invoiceId,
                        invoiceCae: vInv.cae,
                        invoiceNumber: vInv.invoiceNumber,
                        invoiceStatus: 'facturado_arca',
                        reconciliationNote: `Verificado con evidencia fiscal almacenada del tenant (${vInv.source} · ${vInv.evidenceLevel})`,
                        updatedBy: session.id
                    }
                });

                await logVitacoreAudit({
                    tenantId,
                    session,
                    action: 'billing.arca_invoice_verified_and_linked',
                    entityType: 'billing_record',
                    entityId: existing.id,
                    patientId: existing.patientId,
                    details: {
                        invoiceId: vInv.invoiceId,
                        cae: vInv.cae,
                        invoiceNumber: vInv.invoiceNumber,
                        source: vInv.source,
                        evidenceLevel: vInv.evidenceLevel
                    },
                    request
                });

                return { status: 200, payload: { success: true, verified: true, evidenceLevel: vInv.evidenceLevel, record: hydrateRecord(updated) } };
            }

            if (action === 'annul') {
                const updated = await prisma.vitacoreBillingRecord.update({
                    where: { id: existing.id },
                    data: {
                        paymentStatus: 'anulado',
                        notes: `${existing.notes ? existing.notes + ' | ' : ''}Anulado: ${String(reason || 'Sin motivo')}`,
                        updatedBy: session.id
                    }
                });
                await logVitacoreAudit({
                    tenantId,
                    session,
                    action: 'billing.annul',
                    entityType: 'billing_record',
                    entityId: existing.id,
                    patientId: existing.patientId,
                    details: { reason: reason || null },
                    request
                });
                return { status: 200, payload: { success: true, record: hydrateRecord(updated) } };
            }

            return { status: 400, payload: { error: 'Acción no soportada' } };
        });

        return NextResponse.json(outcome.payload, { status: outcome.status });
    } catch (error) {
        console.error('Error in /api/vitacore/billing PUT:', error);
        return NextResponse.json({ error: error.message || 'Error interno del servidor' }, { status: error.status || 500 });
    }
}
