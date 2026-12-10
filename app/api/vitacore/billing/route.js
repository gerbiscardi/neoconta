import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { calculateChargeSplit, recomputePaymentTotals, roundMoney } from '@/lib/vitacore/billingEngine';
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
            totalInvoicedArca: roundMoney(active.filter(r => r.invoiceStatus === 'facturado_arca').reduce((s, r) => s + r.totalAmount, 0))
        };

        return NextResponse.json({ success: true, records: hydrated, summary });
    } catch (error) {
        console.error('Error in /api/vitacore/billing GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

// POST: Register a charge (prestación) linked to patient, professional, appointment/consultation — NEVER auto-invoices ARCA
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

        const split = calculateChargeSplit({
            basePrice: service?.basePrice ?? charge.totalAmount ?? 0,
            coverageType: charge.coverageType || (patient.obraSocial ? 'mixto' : 'particular'),
            obraSocial: charge.obraSocial || patient.obraSocial || '',
            coverageRules,
            overrideTotalAmount: charge.totalAmount !== undefined && charge.totalAmount !== '' ? Number(charge.totalAmount) : null,
            overrideCoverageAmount: charge.coverageAmount !== undefined && charge.coverageAmount !== '' ? Number(charge.coverageAmount) : null,
            overridePatientCopay: charge.patientCopay !== undefined && charge.patientCopay !== '' ? Number(charge.patientCopay) : null
        });

        if (split.totalAmount <= 0) {
            return NextResponse.json({ error: 'El importe total de la prestación debe ser mayor a $0' }, { status: 400 });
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
                obraSocial: charge.obraSocial || patient.obraSocial || null,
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
            details: { totalAmount: created.totalAmount, paidAmount: created.paidAmount, coverageType: created.coverageType },
            request
        });

        return NextResponse.json({ success: true, record: hydrateRecord(created) }, { status: 201 });
    } catch (error) {
        console.error('Error in /api/vitacore/billing POST:', error);
        return NextResponse.json({ error: error.message || 'Error interno del servidor' }, { status: 500 });
    }
}

// PUT: Record partial/full payment, link ARCA fiscal invoice, or annul charge
export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, recordId, action, payment, invoice, reason } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'billing_write');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        const tenantId = auth.tenantId;

        if (!recordId || !action) {
            return NextResponse.json({ error: 'recordId y action son requeridos' }, { status: 400 });
        }

        const existing = await prisma.vitacoreBillingRecord.findFirst({
            where: { id: String(recordId), userId: tenantId }
        });
        if (!existing) {
            return NextResponse.json({ error: 'Registro de caja/prestación no encontrado' }, { status: 404 });
        }
        if (existing.paymentStatus === 'anulado') {
            return NextResponse.json({ error: 'No se puede operar sobre un registro anulado.' }, { status: 409 });
        }

        if (action === 'record_payment') {
            const amt = roundMoney(payment?.amount || 0);
            if (amt <= 0) {
                return NextResponse.json({ error: 'El monto del pago debe ser mayor a $0' }, { status: 400 });
            }
            if (amt > roundMoney(existing.balanceAmount + 0.009)) {
                return NextResponse.json({
                    error: `El pago ($${amt}) supera el saldo pendiente ($${existing.balanceAmount}).`
                }, { status: 400 });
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

            return NextResponse.json({ success: true, payment: newPay, record: hydrateRecord(updated) });
        }

        if (action === 'link_arca_invoice') {
            if (!invoice || !String(invoice.cae || '').trim()) {
                return NextResponse.json({ error: 'Se requiere CAE válido emitido por ARCA para vincular el comprobante fiscal.' }, { status: 400 });
            }
            const updated = await prisma.vitacoreBillingRecord.update({
                where: { id: existing.id },
                data: {
                    invoiceId: invoice.invoiceId ? String(invoice.invoiceId) : null,
                    invoiceCae: String(invoice.cae).trim(),
                    invoiceNumber: String(invoice.invoiceNumber || ''),
                    invoiceStatus: 'facturado_arca',
                    updatedBy: session.id
                }
            });

            await logVitacoreAudit({
                tenantId,
                session,
                action: 'billing.arca_invoice_linked',
                entityType: 'billing_record',
                entityId: existing.id,
                patientId: existing.patientId,
                details: { cae: updated.invoiceCae, invoiceNumber: updated.invoiceNumber },
                request
            });

            return NextResponse.json({ success: true, record: hydrateRecord(updated) });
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
            return NextResponse.json({ success: true, record: hydrateRecord(updated) });
        }

        return NextResponse.json({ error: 'Acción no soportada' }, { status: 400 });
    } catch (error) {
        console.error('Error in /api/vitacore/billing PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
