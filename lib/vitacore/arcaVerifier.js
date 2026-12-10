import fs from 'fs/promises';
import prisma from '../db.js';
import { getInvoiceHistoryPath } from '../dataPaths.js';
import { normalizeDni } from './permissions.js';
import { roundMoney } from './billingEngine.js';

// Credit Note AFIP voucher types (cannot be linked as a positive charge invoice)
const CREDIT_NOTE_TYPES = new Set([3, 8, 13, 53, 203, 208, 213]);

// Valid positive AFIP invoice & debit note voucher types (electronic + MiPyME FCE)
const VALID_POSITIVE_VOUCHER_TYPES = new Set([1, 2, 6, 7, 11, 12, 51, 52, 201, 202, 206, 207, 211, 212]);

const TRUSTED_ARCA_SOURCES = new Set(['arca', 'afip', 'wsfe', 'afip_sync']);
const APPROVED_STATUSES = new Set(['a', 'aprobado', 'approved', 'autorizado']);
const REJECTED_STATUSES = new Set(['r', 'rechazado', 'anulado', 'rejected', 'error', 'cancelado']);

function isValidCaeFormat(cae) {
    return /^\d{14}$/.test(String(cae || '').trim());
}

/**
 * Validates that a CAE expiration date is a real calendar date in YYYYMMDD or YYYY-MM-DD format.
 */
function isValidFiscalDate(raw) {
    const s = String(raw || '').trim();
    let y, m, d;
    if (/^\d{8}$/.test(s)) {
        y = Number(s.slice(0, 4));
        m = Number(s.slice(4, 6));
        d = Number(s.slice(6, 8));
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        y = Number(s.slice(0, 4));
        m = Number(s.slice(5, 7));
        d = Number(s.slice(8, 10));
    } else {
        return false;
    }
    if (y < 2015 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidIsoTimestamp(raw) {
    if (!raw) return false;
    const dt = new Date(raw);
    return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() >= 2015;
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
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

function hasExternalImportMarkers(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (obj.externalImport === true || obj.isExternalImport === true) return true;
    if (obj.importBatchId || obj.batchId || obj.importedFrom || obj.ingestionId) return true;
    if (obj.provenance && (obj.provenance.importedAt || obj.provenance.batchId)) return true;

    const explicitSrc = String(obj.source || obj.provenance?.source || obj.origin || '').trim().toLowerCase();
    if (explicitSrc && !TRUSTED_ARCA_SOURCES.has(explicitSrc)) {
        return true;
    }
    return false;
}

/**
 * Inspects a stored AFIP/WSFE response object for positive, verifiable authorization evidence.
 * Returns `{ hasPositiveEvidence, rejected, evidenceLevel, extractedCae, extractedCaeVto, ptoVta, reason }`.
 */
function evaluateStoredAfipResponse(afipResp, expectedCae, fallbackCaeVto = null, outerStatus = '') {
    if (!afipResp || typeof afipResp !== 'object') {
        return {
            hasPositiveEvidence: false,
            rejected: REJECTED_STATUSES.has(String(outerStatus || '').toLowerCase()),
            evidenceLevel: null,
            reason: 'No existe respuesta fiscal almacenada de ARCA/WSFE (afipResponse ausente o vacía).'
        };
    }

    if (hasExternalImportMarkers(afipResp)) {
        return {
            hasPositiveEvidence: false,
            rejected: false,
            externalImport: true,
            evidenceLevel: null,
            reason: 'La metadata del registro indica un origen externo no verificado ante ARCA.'
        };
    }

    // Check explicit AFIP WSFE Errors or rejected status
    const feCab = afipResp.response?.FeCabResp || afipResp.FeCabResp || null;
    const feDetRaw = afipResp.response?.FeDetResp?.FECAEDetResponse ?? afipResp.FeDetResp?.FECAEDetResponse ?? null;
    const feDet = Array.isArray(feDetRaw) ? feDetRaw[0] : feDetRaw;
    const wsfeErrors = afipResp.response?.Errors?.Err || afipResp.Errors?.Err || null;

    const candidateStatuses = [
        feCab?.Resultado,
        feDet?.Resultado,
        afipResp.Resultado,
        afipResp.resultado,
        afipResp.status,
        outerStatus
    ]
        .filter(v => v !== undefined && v !== null && String(v).trim() !== '')
        .map(v => String(v).trim().toLowerCase());

    if (candidateStatuses.some(s => REJECTED_STATUSES.has(s))) {
        return {
            hasPositiveEvidence: false,
            rejected: true,
            evidenceLevel: null,
            reason: `La respuesta fiscal almacenada indica estado rechazado/anulado (${candidateStatuses.find(s => REJECTED_STATUSES.has(s))}).`
        };
    }

    if (wsfeErrors && ((Array.isArray(wsfeErrors) && wsfeErrors.length > 0) || (!Array.isArray(wsfeErrors) && (wsfeErrors.Code || wsfeErrors.Msg)))) {
        return {
            hasPositiveEvidence: false,
            rejected: true,
            evidenceLevel: null,
            reason: 'La respuesta WSFE almacenada contiene errores de rechazo de ARCA.'
        };
    }

    const respCae = String(feDet?.CAE || afipResp.cae || afipResp.CAE || '').trim();
    const respCaeVto = String(feDet?.CAEFchVto || afipResp.caeFchVto || afipResp.caeVto || afipResp.CAEFchVto || fallbackCaeVto || '').trim();
    const respPtoVta = Number(feCab?.PtoVta || afipResp.PtoVta || afipResp.ptoVta || 0) || null;

    // If response includes a CAE, it MUST match the record's CAE
    if (respCae && expectedCae && respCae !== expectedCae) {
        return {
            hasPositiveEvidence: false,
            rejected: false,
            evidenceLevel: null,
            reason: 'El CAE dentro de la respuesta fiscal almacenada no coincide con el CAE del comprobante.'
        };
    }

    // 1. Strongest evidence: full WSFE FeCabResp / FECAEDetResponse with Resultado === 'A' + matching CAE + valid CAEFchVto
    const hasWsfeApproval =
        String(feCab?.Resultado || '').trim().toUpperCase() === 'A' ||
        String(feDet?.Resultado || '').trim().toUpperCase() === 'A';

    if (hasWsfeApproval) {
        const effectiveCae = respCae || expectedCae;
        if (!isValidCaeFormat(effectiveCae) || !isValidFiscalDate(respCaeVto)) {
            return {
                hasPositiveEvidence: false,
                rejected: false,
                evidenceLevel: null,
                reason: 'La respuesta WSFE almacenada carece de CAE válido de 14 dígitos o fecha de vencimiento (CAEFchVto) válida.'
            };
        }
        return {
            hasPositiveEvidence: true,
            rejected: false,
            evidenceLevel: 'wsfe_response_verified',
            extractedCae: effectiveCae,
            extractedCaeVto: respCaeVto,
            ptoVta: respPtoVta
        };
    }

    // 2. Normalized stored AFIP response (e.g. Prisma `afipResponse` or legacy `facturar` `afip_response`):
    //    MUST contain matching 14-digit CAE inside afipResp + valid caeVto + explicit positive approval status
    const hasExplicitApproval = candidateStatuses.some(s => APPROVED_STATUSES.has(s));
    if (hasExplicitApproval && isValidCaeFormat(respCae) && (!expectedCae || respCae === expectedCae) && isValidFiscalDate(respCaeVto)) {
        return {
            hasPositiveEvidence: true,
            rejected: false,
            evidenceLevel: 'stored_arca_response_verified',
            extractedCae: respCae,
            extractedCaeVto: respCaeVto,
            ptoVta: respPtoVta
        };
    }

    return {
        hasPositiveEvidence: false,
        rejected: false,
        evidenceLevel: null,
        reason: 'La respuesta fiscal almacenada no aporta evidencia positiva suficiente de autorización ARCA (requiere resultado aprobado, CAE coincidente y vencimiento válido).'
    };
}

/**
 * Verifies an ARCA fiscal invoice candidate strictly against authoritative fiscal records
 * belonging to the SAME tenant (`prisma.invoice` and `<dataRoot>/invoices/<tenant>_history.json`).
 *
 * Security & Integrity Guarantees:
 * - NEVER accepts a browser-supplied CAE as valid without a matching authoritative tenant record.
 * - NEVER defaults a Prisma `Invoice` to `aprobado` solely because a 14-digit CAE is present;
 *   requires verifiable positive stored authorization evidence (`afipResponse` + valid `caeVto`).
 * - NEVER defaults a history JSON record without `source` to `'arca'`; requires positive
 *   stored AFIP authorization evidence OR strict legacy documentary validation (with explicit
 *   AFIP-sync/response proof and complete fiscal tuple).
 * - Rejects unverified external Excel/CSV/SQL/Cloud imports, rejected/annulled vouchers,
 *   and credit notes.
 * - Checks voucher number consistency, patient DNI consistency (when DocTipo === 96), and
 *   total fiscal amount coverage accounting for already-linked charges on the same CAE.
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

    // 3. Build normalized authoritative fiscal record WITH positive stored fiscal evidence
    let authInvoice = null;

    if (prismaInvoice) {
        const afipParsed = parseAfipResponse(prismaInvoice.afipResponse);
        const recCae = String(prismaInvoice.cae || '').trim();

        if (!isValidCaeFormat(recCae)) {
            return {
                verified: false,
                code: 'MISSING_AUTHORIZED_CAE',
                reason: 'El comprobante almacenado en Prisma no cuenta con un CAE de 14 dígitos.'
            };
        }

        // Strict positive evidence check — NO default 'aprobado' from bare CAE!
        const ev = evaluateStoredAfipResponse(afipParsed, recCae, prismaInvoice.caeVto, '');
        if (ev.externalImport) {
            return {
                verified: false,
                code: 'UNVERIFIED_EXTERNAL_IMPORT',
                reason: 'El comprobante corresponde a una importación externa no verificada ante ARCA y no puede acreditarse como facturado ARCA.'
            };
        }
        if (ev.rejected) {
            return {
                verified: false,
                code: 'INVOICE_NOT_APPROVED',
                reason: ev.reason
            };
        }

        // If Prisma row has an invalid/missing afipResponse, check if a corroborated historyMatch carries real WSFE evidence
        let finalEvidenceLevel = ev.evidenceLevel;
        let finalPtoVta = ev.ptoVta || 1;
        let finalCaeVto = ev.extractedCaeVto || prismaInvoice.caeVto || null;

        if (!ev.hasPositiveEvidence) {
            const histEv = historyMatch && !hasExternalImportMarkers(historyMatch)
                ? evaluateStoredAfipResponse(
                    parseAfipResponse(historyMatch.afip_response),
                    recCae,
                    historyMatch.caeVto || historyMatch.caeFchVto || prismaInvoice.caeVto,
                    historyMatch.status || ''
                )
                : null;

            if (histEv?.hasPositiveEvidence) {
                finalEvidenceLevel = `prisma_corroborated_${histEv.evidenceLevel}`;
                finalPtoVta = histEv.ptoVta || Number(historyMatch.PtoVta || historyMatch.ptoVta || 1);
                finalCaeVto = histEv.extractedCaeVto || finalCaeVto;
            } else {
                return {
                    verified: false,
                    code: 'INSUFFICIENT_FISCAL_EVIDENCE',
                    reason: ev.reason || 'El registro Prisma posee CAE pero carece de evidencia fiscal positiva de autorización ARCA almacenada.'
                };
            }
        }

        authInvoice = {
            source: 'prisma_invoice',
            evidenceLevel: finalEvidenceLevel,
            id: prismaInvoice.id,
            cae: recCae,
            caeVto: finalCaeVto,
            cbteTipo: Number(prismaInvoice.cbteTipo),
            ptoVta: finalPtoVta,
            cbteNro: Number(prismaInvoice.cbteDesde),
            impTotal: roundMoney(prismaInvoice.impTotal),
            docTipo: prismaInvoice.docTipo !== null && prismaInvoice.docTipo !== undefined ? Number(prismaInvoice.docTipo) : null,
            docNro: normalizeDocNro(prismaInvoice.docNro)
        };
    } else if (historyMatch) {
        if (hasExternalImportMarkers(historyMatch)) {
            return {
                verified: false,
                code: 'UNVERIFIED_EXTERNAL_IMPORT',
                reason: 'El comprobante histórico corresponde a una importación externa no verificada ante ARCA y no puede acreditarse como facturado ARCA.'
            };
        }

        const itemCae = String(historyMatch.cae || historyMatch.CAE || '').trim();
        const itemCaeVto = String(historyMatch.caeVto || historyMatch.caeFchVto || '').trim();
        const itemStatus = String(historyMatch.status || '').trim().toLowerCase();
        const explicitSrc = String(historyMatch.source || historyMatch.provenance?.source || '').trim().toLowerCase();
        const ptoVta = Number(historyMatch.PtoVta ?? historyMatch.ptoVta ?? 0);
        const cbteNro = Number(historyMatch.CbteDesde ?? historyMatch.cbteDesde ?? historyMatch.cbteNro ?? 0);
        const cbteTipo = Number(historyMatch.CbteTipo ?? historyMatch.cbteTipo ?? historyMatch.tipoComprobante ?? 0);
        const impTotal = roundMoney(historyMatch.ImpTotal ?? historyMatch.impTotal ?? historyMatch.Total ?? historyMatch.total ?? 0);
        const docTipo = historyMatch.DocTipo !== undefined
            ? Number(historyMatch.DocTipo)
            : (historyMatch.docTipo !== undefined ? Number(historyMatch.docTipo) : null);
        const docNro = normalizeDocNro(historyMatch.DocNro ?? historyMatch.docNro ?? historyMatch.CUIT ?? historyMatch.cuit ?? '');
        const hasValidEmissionDate =
            isValidFiscalDate(historyMatch.CbteFch ?? historyMatch.cbteFch) ||
            isValidIsoTimestamp(historyMatch.created_at);

        if (REJECTED_STATUSES.has(itemStatus)) {
            return {
                verified: false,
                code: 'INVOICE_NOT_APPROVED',
                reason: `El comprobante histórico figura con estado "${itemStatus}" y no está aprobado por ARCA.`
            };
        }

        if (!isValidCaeFormat(itemCae)) {
            return {
                verified: false,
                code: 'MISSING_AUTHORIZED_CAE',
                reason: 'El comprobante histórico no cuenta con un CAE autorizado de 14 dígitos.'
            };
        }

        // Strict positive evidence check — NO default 'arca' when `source` is omitted!
        const afipParsed = parseAfipResponse(historyMatch.afip_response);
        const ev = evaluateStoredAfipResponse(afipParsed, itemCae, itemCaeVto, itemStatus);

        if (ev.externalImport) {
            return {
                verified: false,
                code: 'UNVERIFIED_EXTERNAL_IMPORT',
                reason: ev.reason
            };
        }
        if (ev.rejected) {
            return {
                verified: false,
                code: 'INVOICE_NOT_APPROVED',
                reason: ev.reason
            };
        }

        let evidenceLevel = null;
        if (ev.hasPositiveEvidence) {
            // Authentic current or legacy voucher with stored AFIP/WSFE response
            if (ptoVta < 1 || cbteNro < 1) {
                return {
                    verified: false,
                    code: 'INCOMPLETE_VOUCHER_METADATA',
                    reason: 'El comprobante histórico carece de Punto de Venta o Número de Comprobante válidos.'
                };
            }
            evidenceLevel = explicitSrc ? ev.evidenceLevel : `legacy_${ev.evidenceLevel}`;
        } else {
            // Safe documentary validation for genuinely legacy authentic AFIP-synced vouchers without raw afip_response:
            // Requires explicit AFIP-sync/verification flag AND complete fiscal documentary tuple (NEVER bare CAE + status!)
            const hasExplicitLegacyAfipSyncProof =
                historyMatch.syncedFromAfip === true ||
                historyMatch.verifiedByArca === true ||
                Boolean(historyMatch.afipSyncAt);

            const hasCompleteDocumentaryTuple =
                APPROVED_STATUSES.has(itemStatus) &&
                isValidCaeFormat(itemCae) &&
                isValidFiscalDate(itemCaeVto) &&
                ptoVta >= 1 &&
                cbteNro >= 1 &&
                VALID_POSITIVE_VOUCHER_TYPES.has(cbteTipo) &&
                hasValidEmissionDate &&
                impTotal > 0 &&
                docTipo !== null &&
                docNro.length > 0;

            if (hasExplicitLegacyAfipSyncProof && hasCompleteDocumentaryTuple) {
                evidenceLevel = 'legacy_afip_sync_documentary_verified';
            } else {
                return {
                    verified: false,
                    code: explicitSrc ? 'INSUFFICIENT_FISCAL_EVIDENCE' : 'UNVERIFIED_HISTORY_ORIGIN',
                    reason: explicitSrc
                        ? 'El comprobante histórico no cuenta con respuesta de autorización ARCA (afip_response) ni evidencia documental suficiente.'
                        : 'El comprobante histórico carece de origen fiscal ARCA verificable y de evidencia de autorización almacenada (afip_response). Queda pendiente de conciliación.'
                };
            }
        }

        authInvoice = {
            source: 'arca_history',
            evidenceLevel,
            id: historyMatch.id ? String(historyMatch.id) : `arca_${itemCae}`,
            cae: itemCae,
            caeVto: ev.extractedCaeVto || itemCaeVto,
            cbteTipo: cbteTipo || Number(afipParsed?.response?.FeCabResp?.CbteTipo || 11),
            ptoVta: ev.ptoVta || ptoVta,
            cbteNro,
            impTotal,
            docTipo,
            docNro
        };
    }

    // 4. Verify CAE match, positive voucher type (reject credit notes & unknown types) & positive numbering
    if (requestedCae && authInvoice.cae !== requestedCae) {
        return {
            verified: false,
            code: 'CAE_MISMATCH',
            reason: 'El CAE enviado no coincide con el CAE registrado en el comprobante fiscal de la organización.'
        };
    }
    if (CREDIT_NOTE_TYPES.has(authInvoice.cbteTipo)) {
        return {
            verified: false,
            code: 'CREDIT_NOTE_NOT_ALLOWED',
            reason: 'No se puede vincular una Nota de Crédito como comprobante de facturación de una prestación.'
        };
    }
    if (!VALID_POSITIVE_VOUCHER_TYPES.has(authInvoice.cbteTipo)) {
        return {
            verified: false,
            code: 'UNSUPPORTED_VOUCHER_TYPE',
            reason: `El tipo de comprobante (${authInvoice.cbteTipo}) no corresponde a una factura o nota de débito electrónica autorizable.`
        };
    }
    if (!Number.isFinite(authInvoice.cbteNro) || authInvoice.cbteNro < 1 || !Number.isFinite(authInvoice.ptoVta) || authInvoice.ptoVta < 1) {
        return {
            verified: false,
            code: 'INCOMPLETE_VOUCHER_METADATA',
            reason: 'El comprobante fiscal almacenado carece de Punto de Venta y Número de Comprobante válidos.'
        };
    }

    // 5. Verify voucher number consistency if caller provided invoiceNumber
    const canonicalNumber = formatVoucherNumber(authInvoice.ptoVta, authInvoice.cbteNro);
    if (requestedNumber && canonicalNumber && requestedNumber !== canonicalNumber) {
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
            source: authInvoice.source,
            evidenceLevel: authInvoice.evidenceLevel
        }
    };
}
