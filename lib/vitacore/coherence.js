/**
 * Shared coherence rules between Professional, Service (Prestación), and Shared Resource
 * for Vitacore Agenda (used by both client UI filtering and server API enforcement).
 */

export function normalizeSpecialtyId(val) {
    return String(val || '').trim().toLowerCase();
}

export function getProfessionalSpecialties(prof) {
    const out = new Set();
    if (!prof) return out;
    const primary = normalizeSpecialtyId(prof.specialty);
    if (primary && !['general', 'todas', 'multidisciplinario', 'recepción', 'recepcion', 'administración', 'administracion'].includes(primary)) {
        out.add(primary);
    }
    let extra = prof.specialties;
    if (!extra && prof.specialtiesJson) {
        try {
            extra = JSON.parse(prof.specialtiesJson);
        } catch {
            extra = [];
        }
    }
    if (Array.isArray(extra)) {
        for (const s of extra) {
            const norm = normalizeSpecialtyId(s);
            if (norm) out.add(norm);
        }
    }
    return out;
}

export function isMultidisciplinaryProfessional(prof) {
    if (!prof) return true;
    const primary = normalizeSpecialtyId(prof.specialty);
    if (primary === 'multidisciplinario' || primary === 'todas') return true;
    return getProfessionalSpecialties(prof).size > 1;
}

/**
 * Infers the specialty scope of a shared resource from:
 * 1) Explicit `resource.allowedSpecialties` array (highest priority),
 * 2) Schedule rules binding this resource exclusively to professionals of specific specialties,
 * 3) Clear domain hints on `resource.type` / `resource.name` (sillón odontológico, box kinesiología, equipo OCT/oftalmología).
 *
 * Returns `null` when the resource is general-purpose / unrestricted.
 */
export function getResourceAllowedSpecialties(resource, { professionals = [], scheduleRules = [] } = {}) {
    if (!resource) return null;

    // 1. Explicit configuration on resource
    if (Array.isArray(resource.allowedSpecialties) && resource.allowedSpecialties.length > 0) {
        const normalized = resource.allowedSpecialties.map(normalizeSpecialtyId).filter(Boolean);
        if (normalized.includes('todas') || normalized.includes('*') || normalized.includes('multidisciplinario')) {
            return null;
        }
        return new Set(normalized);
    }

    const resId = String(resource.id || '');
    const inferred = new Set();

    // 2. Domain type & name heuristics for specialized clinical rooms/equipment
    const type = normalizeSpecialtyId(resource.type);
    const name = normalizeSpecialtyId(resource.name);

    if (type === 'sillon' || /sill[oó]n|odont/i.test(name)) {
        inferred.add('odontologia');
    }
    if (type === 'box' || /kine|rehab|fisioterap/i.test(name)) {
        inferred.add('kinesiologia');
    }
    if (/\boct\b|oftalm|hendidura|ton[oó]metro|camp[ií]metro/i.test(name)) {
        inferred.add('oftalmologia');
    }
    if (/cl[ií]nica|medicina general/i.test(name) && inferred.size === 0) {
        inferred.add('medicina_general');
    }
    if (inferred.size > 0) return inferred;

    // 3. For non-generic specialized resources (not plain generic consultorios),
    // infer allowed specialties from active schedule rules if assigned to specific professionals.
    if (
        type !== 'consultorio' &&
        resId &&
        Array.isArray(scheduleRules) &&
        scheduleRules.length > 0 &&
        Array.isArray(professionals) &&
        professionals.length > 0
    ) {
        const profById = new Map();
        for (const p of professionals) {
            if (p.accountId) profById.set(String(p.accountId), p);
            if (p.id) profById.set(String(p.id), p);
        }
        const ruleProfs = scheduleRules
            .filter(r => r && r.active !== false && String(r.resourceId || '') === resId && r.professionalId)
            .map(r => profById.get(String(r.professionalId)))
            .filter(Boolean);

        if (ruleProfs.length > 0) {
            for (const rp of ruleProfs) {
                for (const sp of getProfessionalSpecialties(rp)) {
                    inferred.add(sp);
                }
            }
            if (inferred.size > 0) return inferred;
        }
    }

    return null;
}

export function isServiceCompatibleWithProfessional(service, prof) {
    if (!service || !prof) return true;
    const svcSpec = normalizeSpecialtyId(service.specialty);
    if (!svcSpec || ['todas', 'general', 'multidisciplinario'].includes(svcSpec)) return true;

    const profSpecs = getProfessionalSpecialties(prof);
    if (profSpecs.size === 0) return true;
    return profSpecs.has(svcSpec);
}

export function isResourceCompatibleWithContext({
    resource,
    prof = null,
    service = null,
    professionals = [],
    scheduleRules = []
}) {
    if (!resource) return true;
    const allowedSpecs = getResourceAllowedSpecialties(resource, { professionals, scheduleRules });
    if (!allowedSpecs) return true; // General-purpose / shared unrestricted resource

    // If a schedule rule explicitly assigns this resource to this exact professional, allow it
    if (prof && Array.isArray(scheduleRules)) {
        const profIds = new Set([prof.accountId, prof.id].filter(Boolean).map(String));
        const explicitlyAssigned = scheduleRules.some(
            r => r && r.active !== false && String(r.resourceId || '') === String(resource.id) && profIds.has(String(r.professionalId || ''))
        );
        if (explicitlyAssigned) {
            // Still ensure service specialty (if chosen) matches the resource if resource has specialty scope
            if (!service) return true;
            const svcSpec = normalizeSpecialtyId(service.specialty);
            if (!svcSpec || ['todas', 'general', 'multidisciplinario'].includes(svcSpec) || allowedSpecs.has(svcSpec)) {
                return true;
            }
        }
    }

    const svcSpec = normalizeSpecialtyId(service?.specialty);
    if (svcSpec && !['todas', 'general', 'multidisciplinario'].includes(svcSpec)) {
        if (!allowedSpecs.has(svcSpec)) return false;
    }

    if (prof) {
        const profSpecs = getProfessionalSpecialties(prof);
        if (profSpecs.size > 0) {
            let anyMatch = false;
            for (const sp of profSpecs) {
                if (allowedSpecs.has(sp)) {
                    anyMatch = true;
                    break;
                }
            }
            if (!anyMatch) return false;
        }
    }

    return true;
}

/**
 * Authoritative validation of (professional, service, resource, location) coherence.
 * Returns `{ valid: true }` or `{ valid: false, code, error }`.
 */
export function validateAppointmentCoherence({
    prof = null,
    service = null,
    resource = null,
    locationId = null,
    professionals = [],
    scheduleRules = []
}) {
    // 1. Professional vs Service specialty coherence
    if (prof && service && !isServiceCompatibleWithProfessional(service, prof)) {
        const profSpecs = Array.from(getProfessionalSpecialties(prof)).join(', ') || prof.specialty || 'sin especialidad';
        return {
            valid: false,
            code: 'INCOMPATIBLE_PROFESSIONAL_SERVICE',
            error: `La prestación "${service.name}" (${service.specialty}) no es compatible con la especialidad de ${prof.nombre} (${profSpecs}). Seleccioná una prestación acorde o un profesional habilitado.`
        };
    }

    // 2. Resource vs Professional / Service specialty coherence
    if (resource && !isResourceCompatibleWithContext({ resource, prof, service, professionals, scheduleRules })) {
        const resSpecs = getResourceAllowedSpecialties(resource, { professionals, scheduleRules });
        const resScopeLabel = resSpecs ? Array.from(resSpecs).join(', ') : 'especializada';
        if (prof && service) {
            return {
                valid: false,
                code: 'INCOMPATIBLE_RESOURCE',
                error: `El recurso "${resource.name}" (${resScopeLabel}) no es compatible con ${prof.nombre} ni con la prestación "${service.name}".`
            };
        }
        if (prof) {
            return {
                valid: false,
                code: 'INCOMPATIBLE_PROFESSIONAL_RESOURCE',
                error: `El recurso "${resource.name}" (${resScopeLabel}) no es compatible con la especialidad de ${prof.nombre}.`
            };
        }
        return {
            valid: false,
            code: 'INCOMPATIBLE_SERVICE_RESOURCE',
            error: `El recurso "${resource.name}" (${resScopeLabel}) no es compatible con la prestación "${service?.name || ''}".`
        };
    }

    // 3. Resource vs Location coherence (when resource belongs to a specific sede)
    if (resource?.locationId && locationId && String(resource.locationId) !== String(locationId)) {
        return {
            valid: false,
            code: 'INCOMPATIBLE_RESOURCE_LOCATION',
            error: `El recurso "${resource.name}" pertenece a otra sede y no coincide con la sede seleccionada.`
        };
    }

    return { valid: true };
}
