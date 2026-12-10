import fs from 'fs/promises';
import prisma from '../db.js';
import { getInvoiceHistoryPath } from '../dataPaths.js';
import { normalizeDni } from './permissions.js';
import { roundMoney } from './billingEngine.js';

// Credit Note AFIP voucher types (cannot be linked as a positive charge invoice)
const CREDIT_NOTE_TYPES = new Set([3, 8, 13, 53, 203, 208, 213]);

function isValidCaeFormat(cae) {
    return /^\d{14}$/.test(String(cae || '').trim());
}

function normalizeDocNro(val) {
    return String(val ?? '').replace(/[^0-9]/g, '').trim();
}

function formatVoucherNumber(ptoVta, cbteNro) {
    const pv = String(Number(ptoVta) || 1).padStart(5, '0');
    const num = String(Number(cbteNro) || 0).padStart(8, '0');
    return `${pv}-${num}`;
}

async function readTenantInvoiceHistory(tenantId) {
    try {
        const raw = await fs.readFile(getInvoiceHistoryPath(tenantId), 'utf-8');
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function parseAfipResponse(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * Verifies an ARCA fiscal invoice candidate strictly against authoritative fiscal records
 * belonging to the SAME tenant (`prisma.invoice` and `<dataRoot>/invoices/<tenant>_history.json`).
 *
 * Security & Integrity Guarantees:
 * - NEVER accepts a browser-supplied CAE as valid without a matching authoritative tenant record.
 * - Rejects unverified external Excel/CSV/SQL imports (only accepts authentic ARCA-authorized invoices).
 * - Checks voucher status (approved, not rejected/annulled, not a credit note).
 * - Checks identification consistency (patient DNI vs invoice DocNro when DocTipo=96).
 * - Checks amount consistency (invoice total >= charge amount, preventing fake $1 invoices linked to $50,000 charges).
 * - Checks aggregate linked amount across Vitacore billing records so one ARCA invoice cannot be over-allocated.
 */
export async function verifyTenantArcaInvoice({
    tenantId,
    billingRecord,
    patient = null,
    invoiceInput = {}
}) {
    const requestedCae = String(invoiceInput?.cae || '').trim();
    const requestedInvoiceId = invoiceInput?.invoiceId ? String(invoiceInput.invoiceId).trim() : null;
    const requestedNumber = invoiceInput?.invoiceNumber ? String(invoiceInput.invoiceNumber).trim() : null;

    if (!requestedCae && !requestedInvoiceId) {
        return {
            verified: false,
            code: 'MISSING_IDENTIFIER',
            reason: 'Se requiere CAE o invoiceId para conciliar contra comprobantes fiscales de la organización.'
        };
    }

    if (requestedCae && !isValidCaeFormat(requestedCae)) {
        return {
            verified: false,
            code: 'INVALID_CAE_FORMAT',
            reason: `El CAE informado ("${requestedCae}") no posee formato ARCA válido de 14 dígitos.`
        };
    }

    // 1. Lookup strictly scoped to tenantId in Prisma `Invoice` table
    let prismaInvoice = null;
    if (requestedInvoiceId) {
        prismaInvoice = await prisma.invoice.findFirst({
            where: { id: requestedInvoiceId, userId: String(tenantId) }
        });
    }
    if (!prismaInvoice && requestedCae) {
        prismaInvoice = await prisma.invoice.findFirst({
            where: { userId: String(tenantId), cae: requestedCae }
        });
    }

    // 2. Lookup strictly scoped to tenantId in ARCA history JSON (`data/invoices/<tenantId>_history.json`)
    const history = await readTenantInvoiceHistory(tenantId);
    const historyMatch = history.find(item => {
        if (!item) return false;
        const itemCae = String(item.cae || item.CAE || '').trim();
        const itemId = item.id ? String(item.id) : null;
        if (requestedCae && itemCae && itemCae === requestedCae) return true;
        if (requestedInvoiceId && itemId && itemId === requestedInvoiceId) return true;
        return false;
    }) || null;

    if (!prismaInvoice && !historyMatch) {
        return {
            verified: false,
            code: 'INVOICE_NOT_FOUND_IN_TENANT',
            reason: 'No se encontró un comprobante fiscal ARCA autorizado perteneciente a esta organización con el CAE/identificador informado.'
        };
    }

    // Build normalized authoritative fiscal record
    let authInvoice = null;
    if (prismaInvoice) {
        const afipParsed = parseAfipResponse(prismaInvoice.afipResponse);
        const statusStr = String(afipParsed?.status || afipParsed?.Resultado || afipParsed?.resultado || (prismaInvoice.cae ? 'aprobado' : 'pendiente')).toLowerCase();
        const parsedSrc = afipParsed?.source ? String(afipParsed.source).toLowerCase() : '';
        const isExternalImport = Boolean(
            afipParsed?.externalImport ||
            (parsedSrc && !['arca', 'afip', 'wsfe', 'prisma_invoice'].includes(parsedSrc))
        );
        authInvoice = {
            source: 'prisma_invoice',
            id: prismaInvoice.id,
            cae: String(prismaInvoice.cae || '').trim(),
            caeVto: prismaInvoice.caeVto || null,
            cbteTipo: Number(prismaInvoice.cbteTipo),
            ptoVta: Number(afipParsed?.PtoVta || afipParsed?.ptoVta || 1),
            cbteNro: Number(prismaInvoice.cbteDesde),
            impTotal: roundMoney(prismaInvoice.impTotal),
            docTipo: prismaInvoice.docTipo !== null && prismaInvoice.docTipo !== undefined ? Number(prismaInvoice.docTipo) : null,
            docNro: normalizeDocNro(prismaInvoice.docNro),
            status: statusStr,
            isExternalImport
        };
    } else if (historyMatch) {
        const src = String(historyMatch.source || historyMatch.provenance?.source || 'arca').toLowerCase();
        const isExternalImport = src !== 'arca' && !historyMatch.afip_response;
        const statusStr = String(historyMatch.status || '').toLowerCase();
        authInvoice = {
            source: 'arca_history',
            id: historyMatch.id ? String(historyMatch.id) : `arca_${String(historyMatch.cae).trim()}`,
            cae: String(historyMatch.cae || historyMatch.CAE || '').trim(),
            caeVto: historyMatch.caeVto || historyMatch.caeFchVto || null,
            cbteTipo: Number(historyMatch.CbteTipo ?? historyMatch.cbteTipo ?? historyMatch.tipoComprobante ?? 11),
            ptoVta: Number(historyMatch.PtoVta ?? historyMatch.ptoVta ?? 1),
            cbteNro: Number(historyMatch.CbteDesde ?? historyMatch.cbteDesde ?? historyMatch.cbteNro ?? 0),
            impTotal: roundMoney(historyMatch.ImpTotal ?? historyMatch.impTotal ?? historyMatch.Total ?? historyMatch.total ?? 0),
            docTipo: historyMatch.DocTipo !== undefined ? Number(historyMatch.DocTipo) : (historyMatch.docTipo !== undefined ? Number(historyMatch.docTipo) : null),
            docNro: normalizeDocNro(historyMatch.DocNro ?? historyMatch.docNro ?? historyMatch.CUIT ?? historyMatch.cuit ?? ''),
            status: statusStr,
            isExternalImport
        };
    }

    // 3. Reject external unverified imports
    if (authInvoice.isExternalImport) {
        return {
            verified: false,
            code: 'UNVERIFIED_EXTERNAL_IMPORT',
            reason: 'El comprobante corresponde a una importación externa no verificada ante ARCA y no puede acreditarse como facturado ARCA.'
        };
    }

    // 4. Verify authoritative CAE and approved fiscal status
    if (!isValidCaeFormat(authInvoice.cae)) {
        return {
            verified: false,
            code: 'MISSING_AUTHORIZED_CAE',
            reason: 'El comprobante fiscal almacenado no cuenta con un CAE autorizado de 14 dígitos.'
        };
    }
    if (requestedCae && authInvoice.cae !== requestedCae) {
        return {
            verified: false,
            code: 'CAE_MISMATCH',
            reason: 'El CAE enviado no coincide con el CAE registrado en el comprobante fiscal de la organización.'
        };
    }
    if (['rechazado', 'anulado', 'rejected', 'error', 'r'].includes(authInvoice.status)) {
        return {
            verified: false,
            code: 'INVOICE_NOT_APPROVED',
            reason: `El comprobante fiscal figura con estado "${authInvoice.status}" y no está aprobado por ARCA.`
        };
    }
    if (CREDIT_NOTE_TYPES.has(authInvoice.cbteTipo)) {
        return {
            verified: false,
            code: 'CREDIT_NOTE_NOT_ALLOWED',
            reason: 'No se puede vincular una Nota de Crédito como comprobante de facturación de una prestación.'
        };
    }

    // 5. Verify voucher number consistency if caller provided invoiceNumber
    const canonicalNumber = authInvoice.cbteNro > 0
        ? formatVoucherNumber(authInvoice.ptoVta, authInvoice.cbteNro)
        : (requestedNumber || '');
    if (requestedNumber && canonicalNumber && requestedNumber !== canonicalNumber) {
        // Also allow matching trailing numeric sequence if formatted differently (e.g. 0001-00000042 vs 00001-00000042)
        const normReq = requestedNumber.replace(/^0+/, '').replace(/-0+/g, '-');
        const normCan = canonicalNumber.replace(/^0+/, '').replace(/-0+/g, '-');
        if (normReq !== normCan) {
            return {
                verified: false,
                code: 'INVOICE_NUMBER_MISMATCH',
                reason: `El número de comprobante informado (${requestedNumber}) no coincide con el comprobante ARCA registrado (${canonicalNumber}).`
            };
        }
    }

    // 6. Verify patient identity consistency when invoice is issued to a DNI (docTipo === 96)
    const patDni = normalizeDni(patient?.dni || '');
    if (authInvoice.docTipo === 96 && authInvoice.docNro && patDni && authInvoice.docNro !== patDni) {
        return {
            verified: false,
            code: 'PATIENT_DNI_MISMATCH',
            reason: `Inconsistencia de receptor: el comprobante ARCA fue emitido al DNI ${authInvoice.docNro}, que no coincide con el paciente (${patDni}).`
        };
    }

    // 7. Verify fiscal amount covers this billing record (+ any other records already linked to the same CAE)
    const otherLinked = await prisma.vitacoreBillingRecord.findMany({
        where: {
            userId: String(tenantId),
            invoiceCae: authInvoice.cae,
            invoiceStatus: 'facturado_arca',
            id: { not: String(billingRecord.id) }
        },
        select: { id: true, totalAmount: true }
    });
    const alreadyAllocated = roundMoney(otherLinked.reduce((acc, r) => acc + roundMoney(r.totalAmount), 0));
    const requiredTotal = roundMoney(alreadyAllocated + roundMoney(billingRecord.totalAmount));

    if (authInvoice.impTotal + 0.01 < requiredTotal) {
        return {
            verified: false,
            code: 'INVOICE_AMOUNT_INSUFFICIENT',
            reason: `El importe total del comprobante ARCA ($${authInvoice.impTotal}) es insuficiente para cubrir la prestación ($${billingRecord.totalAmount}${alreadyAllocated > 0 ? ` más $${alreadyAllocated} ya vinculados` : ''}).`
        };
    }

    return {
        verified: true,
        invoice: {
            invoiceId: authInvoice.id,
            cae: authInvoice.cae,
            caeVto: authInvoice.caeVto,
            invoiceNumber: canonicalNumber,
            impTotal: authInvoice.impTotal,
            cbteTipo: authInvoice.cbteTipo,
            source: authInvoice.source
        }
    };
}
