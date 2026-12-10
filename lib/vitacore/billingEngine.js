export function roundMoney(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Computes totalAmount, coverageAmount (obra social), patientCopay, and coverageStatus
 * from a service definition and optional obra social coverage rules.
 *
 * Integrity rule:
 * - NEVER invents an arbitrary 50/50 split for mixed/insurance charges without a configured rule
 *   or an explicit valid allocation (`overrideCoverageAmount` + `overridePatientCopay`).
 * - When a rule/allocation is missing, returns `coverageType: 'pendiente_determinar'` and
 *   `coverageStatus: 'pendiente_determinar'` requiring explicit assignment before settlement.
 */
export function calculateChargeSplit({
    basePrice = 0,
    coverageType = 'particular',
    obraSocial = '',
    coverageRules = [],
    overrideTotalAmount = null,
    overrideCoverageAmount = null,
    overridePatientCopay = null
}) {
    const total = roundMoney(overrideTotalAmount !== null && overrideTotalAmount !== undefined ? overrideTotalAmount : basePrice);
    if (total < 0) {
        throw new Error('El importe total de la prestación no puede ser negativo.');
    }

    if (coverageType === 'particular') {
        return {
            coverageType: 'particular',
            coverageStatus: 'asignada',
            totalAmount: total,
            coverageAmount: 0,
            patientCopay: total
        };
    }

    // Explicit manual allocation provided by billing staff
    const hasExplicitCoverage = overrideCoverageAmount !== null && overrideCoverageAmount !== undefined && overrideCoverageAmount !== '';
    const hasExplicitCopay = overridePatientCopay !== null && overridePatientCopay !== undefined && overridePatientCopay !== '';

    if (hasExplicitCoverage || hasExplicitCopay) {
        const cov = hasExplicitCoverage ? roundMoney(overrideCoverageAmount) : roundMoney(total - roundMoney(overridePatientCopay));
        const copay = hasExplicitCopay ? roundMoney(overridePatientCopay) : roundMoney(total - cov);

        if (cov < 0 || copay < 0) {
            throw new Error('Los importes de cobertura y copago no pueden ser negativos.');
        }
        if (Math.abs(roundMoney(cov + copay) - total) > 0.01) {
            throw new Error(`La suma de cobertura ($${cov}) y copago ($${copay}) debe coincidir con el importe total ($${total}).`);
        }

        return {
            coverageType: cov > 0 && copay > 0 ? 'mixto' : (cov >= total ? 'obra_social' : 'particular'),
            coverageStatus: 'asignada',
            totalAmount: total,
            coverageAmount: cov,
            patientCopay: copay
        };
    }

    // Match obra social rule configured on service catalog
    const cleanOs = String(obraSocial || '').trim().toLowerCase();
    const matchedRule = cleanOs && Array.isArray(coverageRules)
        ? coverageRules.find(r => r && String(r.obraSocial || '').trim().toLowerCase() === cleanOs)
        : null;

    if (matchedRule) {
        if (matchedRule.fixedCopay !== undefined && matchedRule.fixedCopay !== null && matchedRule.fixedCopay !== '') {
            const copay = Math.min(total, Math.max(0, roundMoney(matchedRule.fixedCopay)));
            const cov = roundMoney(total - copay);
            return {
                coverageType: cov > 0 && copay > 0 ? 'mixto' : (cov >= total ? 'obra_social' : 'particular'),
                coverageStatus: 'asignada',
                totalAmount: total,
                coverageAmount: cov,
                patientCopay: copay
            };
        }
        const pct = Math.min(100, Math.max(0, Number(matchedRule.coveragePercent) || 0));
        const cov = roundMoney(total * (pct / 100));
        const copay = roundMoney(total - cov);
        return {
            coverageType: cov > 0 && copay > 0 ? 'mixto' : (cov >= total ? 'obra_social' : 'particular'),
            coverageStatus: 'asignada',
            totalAmount: total,
            coverageAmount: cov,
            patientCopay: copay
        };
    }

    if (coverageType === 'obra_social' && cleanOs) {
        return {
            coverageType: 'obra_social',
            coverageStatus: 'asignada',
            totalAmount: total,
            coverageAmount: total,
            patientCopay: 0
        };
    }

    // No configured rule and no explicit allocation: NEVER invent 50/50 split!
    return {
        coverageType: 'pendiente_determinar',
        coverageStatus: 'pendiente_determinar',
        totalAmount: total,
        coverageAmount: 0,
        patientCopay: 0
    };
}

/**
 * Recomputes paidAmount, balanceAmount, and paymentStatus from the immutable list of recorded payments.
 */
export function recomputePaymentTotals(totalAmount, payments = []) {
    const total = roundMoney(totalAmount);
    const paid = roundMoney(
        (payments || []).reduce((acc, p) => acc + roundMoney(p?.amount || 0), 0)
    );
    const balance = roundMoney(Math.max(0, total - paid));

    let paymentStatus = 'pendiente';
    if (paid >= total && total > 0) paymentStatus = 'pagado';
    else if (paid > 0) paymentStatus = 'parcial';

    return {
        paidAmount: paid,
        balanceAmount: balance,
        paymentStatus
    };
}

/**
 * Computes reconstructible operational & financial KPIs from raw Appointment and Billing rows.
 */
export function buildReconstructibleReport({ appointments = [], billingRecords = [] }) {
    const totalAppointments = appointments.length;
    const byStatus = {
        reservado: 0,
        confirmado: 0,
        en_espera: 0,
        en_atencion: 0,
        atendido: 0,
        ausente: 0,
        cancelado: 0
    };

    let scheduledMinutes = 0;
    let attendedMinutes = 0;
    const byProfessional = {};

    for (const a of appointments) {
        const st = byStatus[a.status] !== undefined ? a.status : 'reservado';
        byStatus[st]++;
        const dur = Number(a.durationMinutes) || 30;
        if (st !== 'cancelado') scheduledMinutes += dur;
        if (st === 'atendido') attendedMinutes += dur;

        const profKey = a.professionalId || a.professionalName || 'sin_asignar';
        if (!byProfessional[profKey]) {
            byProfessional[profKey] = {
                professionalId: a.professionalId || null,
                professionalName: a.professionalName || 'Sin asignar',
                total: 0,
                atendido: 0,
                ausente: 0,
                cancelado: 0,
                chargedAmount: 0,
                collectedAmount: 0
            };
        }
        byProfessional[profKey].total++;
        if (st === 'atendido') byProfessional[profKey].atendido++;
        if (st === 'ausente') byProfessional[profKey].ausente++;
        if (st === 'cancelado') byProfessional[profKey].cancelado++;
    }

    const nonCancelled = totalAppointments - byStatus.cancelado;
    const absenteeismRate = nonCancelled > 0 ? roundMoney((byStatus.ausente / nonCancelled) * 100) : 0;
    const attendanceRate = nonCancelled > 0 ? roundMoney((byStatus.atendido / nonCancelled) * 100) : 0;
    const occupancyRate = scheduledMinutes > 0 ? roundMoney((attendedMinutes / scheduledMinutes) * 100) : 0;

    const activeBilling = billingRecords.filter(b => b.paymentStatus !== 'anulado');
    let totalCharged = 0;
    let totalCoverageAmount = 0;
    let totalPatientCopay = 0;
    let totalCollected = 0;
    let totalPendingBalance = 0;
    let totalInvoicedArca = 0;
    let invoicedCount = 0;
    let pendingReconciliationCount = 0;
    let uninvoicedCount = 0;
    let coveragePendingCount = 0;

    const byPaymentMethod = {};
    const byPayerType = { paciente: 0, obra_social: 0 };
    const byService = {};

    for (const b of activeBilling) {
        totalCharged = roundMoney(totalCharged + roundMoney(b.totalAmount));
        totalCoverageAmount = roundMoney(totalCoverageAmount + roundMoney(b.coverageAmount));
        totalPatientCopay = roundMoney(totalPatientCopay + roundMoney(b.patientCopay));
        totalCollected = roundMoney(totalCollected + roundMoney(b.paidAmount));
        totalPendingBalance = roundMoney(totalPendingBalance + roundMoney(b.balanceAmount));

        if (b.coverageStatus === 'pendiente_determinar' || b.coverageType === 'pendiente_determinar') {
            coveragePendingCount++;
        }

        if (b.invoiceStatus === 'facturado_arca' && b.invoiceCae) {
            totalInvoicedArca = roundMoney(totalInvoicedArca + roundMoney(b.totalAmount));
            invoicedCount++;
        } else if (b.invoiceStatus === 'pendiente_conciliacion') {
            pendingReconciliationCount++;
        } else {
            uninvoicedCount++;
        }

        const svcKey = b.serviceName || 'Consulta';
        if (!byService[svcKey]) {
            byService[svcKey] = { serviceName: svcKey, count: 0, totalCharged: 0, totalCollected: 0, totalPending: 0 };
        }
        byService[svcKey].count++;
        byService[svcKey].totalCharged = roundMoney(byService[svcKey].totalCharged + roundMoney(b.totalAmount));
        byService[svcKey].totalCollected = roundMoney(byService[svcKey].totalCollected + roundMoney(b.paidAmount));
        byService[svcKey].totalPending = roundMoney(byService[svcKey].totalPending + roundMoney(b.balanceAmount));

        const profKey = b.professionalId || b.professionalName || 'sin_asignar';
        if (!byProfessional[profKey]) {
            byProfessional[profKey] = {
                professionalId: b.professionalId || null,
                professionalName: b.professionalName || 'Sin asignar',
                total: 0, atendido: 0, ausente: 0, cancelado: 0, chargedAmount: 0, collectedAmount: 0
            };
        }
        byProfessional[profKey].chargedAmount = roundMoney(byProfessional[profKey].chargedAmount + roundMoney(b.totalAmount));
        byProfessional[profKey].collectedAmount = roundMoney(byProfessional[profKey].collectedAmount + roundMoney(b.paidAmount));

        let payments = [];
        try {
            payments = Array.isArray(b.payments) ? b.payments : (b.paymentsJson ? JSON.parse(b.paymentsJson) : []);
        } catch {
            payments = [];
        }
        for (const p of payments) {
            const m = String(p.method || 'Efectivo');
            byPaymentMethod[m] = roundMoney((byPaymentMethod[m] || 0) + roundMoney(p.amount));
            const pt = p.payerType === 'obra_social' ? 'obra_social' : 'paciente';
            byPayerType[pt] = roundMoney(byPayerType[pt] + roundMoney(p.amount));
        }
    }

    return {
        activity: {
            totalAppointments,
            nonCancelled,
            byStatus,
            scheduledMinutes,
            attendedMinutes,
            attendanceRate,
            absenteeismRate,
            occupancyRate
        },
        financial: {
            activeRecordsCount: activeBilling.length,
            totalCharged,
            totalCoverageAmount,
            totalPatientCopay,
            totalCollected,
            totalPendingBalance,
            totalInvoicedArca,
            invoicedCount,
            pendingReconciliationCount,
            uninvoicedCount,
            coveragePendingCount,
            byPaymentMethod,
            byPayerType
        },
        byService: Object.values(byService).sort((a, b) => b.totalCharged - a.totalCharged),
        byProfessional: Object.values(byProfessional),
        reconciliation: {
            appointmentIdsCount: appointments.length,
            billingIdsCount: activeBilling.length,
            balanceCheckDelta: roundMoney(totalCharged - (totalCollected + totalPendingBalance))
        }
    };
}
