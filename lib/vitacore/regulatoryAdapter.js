/**
 * Regulatory Adapter Placeholder for Official Electronic Prescription Systems (e.g. REFEPS / Ley 27.553).
 *
 * Explicitly separates internal Vitacore clinical documents from officially homologated
 * external electronic prescriptions. NEVER simulates external government approval.
 */
export function getRegulatoryAdapterStatus() {
    return {
        integrated: false,
        provider: null,
        status: 'interno_no_homologado',
        documentCategoryDefault: 'documento_clinico_interno',
        disclaimer:
            'Vitacore emite documentos clínicos internos con trazabilidad del profesional autenticado. Las firmas digitalizadas, hashes SHA-256 y códigos QR no equivalen automáticamente a una receta electrónica homologada bajo Ley 27.553 / REFEPS hasta integrar un prestador habilitado.'
    };
}

export async function submitToExternalPrescriptionRegistry() {
    return {
        ok: false,
        status: 'pendiente_integracion',
        error: 'No hay un integrador oficial de receta electrónica (REFEPS / Ley 27.553) habilitado en este entorno. El documento permanece como documento clínico interno.'
    };
}
