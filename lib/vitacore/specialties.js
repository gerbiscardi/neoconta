export const BUILTIN_SPECIALTIES = {
    medicina_general: {
        id: 'medicina_general',
        name: 'Medicina General / Clínica Médica',
        version: '1.0',
        description: 'Historia clínica general, signos vitales y control de enfermedades crónicas.'
    },
    odontologia: {
        id: 'odontologia',
        name: 'Odontología',
        version: '1.0',
        description: 'Odontograma FDI interactivo, periodontograma, procedimientos por pieza y plan de tratamiento.'
    },
    oftalmologia: {
        id: 'oftalmologia',
        name: 'Oftalmología',
        version: '1.0',
        description: 'Campos separados OD/OI, agudeza visual, refracción, presión intraocular y examen ocular.'
    },
    kinesiologia: {
        id: 'kinesiologia',
        name: 'Kinesiología y Rehabilitación',
        version: '1.0',
        description: 'Evaluación funcional, escala EVA, rango articular, fuerza, objetivos e intervenciones por sesión.'
    }
};

export const FDI_TEETH_UPPER_RIGHT = ['18', '17', '16', '15', '14', '13', '12', '11'];
export const FDI_TEETH_UPPER_LEFT = ['21', '22', '23', '24', '25', '26', '27', '28'];
export const FDI_TEETH_LOWER_RIGHT = ['48', '47', '46', '45', '44', '43', '42', '41'];
export const FDI_TEETH_LOWER_LEFT = ['31', '32', '33', '34', '35', '36', '37', '38'];
export const ALL_FDI_PERMANENT_TEETH = [
    ...FDI_TEETH_UPPER_RIGHT,
    ...FDI_TEETH_UPPER_LEFT,
    ...FDI_TEETH_LOWER_RIGHT,
    ...FDI_TEETH_LOWER_LEFT
];

export const DENTAL_TOOTH_STATUSES = [
    { id: 'sano', label: 'Sano', color: 'bg-white border-slate-300 text-slate-700' },
    { id: 'caries', label: 'Caries', color: 'bg-rose-100 border-rose-500 text-rose-800' },
    { id: 'obturado', label: 'Obturado / Restaurado', color: 'bg-blue-100 border-blue-500 text-blue-800' },
    { id: 'endodoncia', label: 'Endodoncia', color: 'bg-purple-100 border-purple-500 text-purple-800' },
    { id: 'corona', label: 'Corona / Prótesis', color: 'bg-amber-100 border-amber-500 text-amber-800' },
    { id: 'implante', label: 'Implante', color: 'bg-teal-100 border-teal-500 text-teal-800' },
    { id: 'extraccion_indicada', label: 'Extracción indicada', color: 'bg-orange-100 border-orange-500 text-orange-800' },
    { id: 'ausente', label: 'Ausente', color: 'bg-slate-200 border-slate-400 text-slate-500 line-through' }
];

export const DENTAL_SURFACES = ['O', 'M', 'D', 'V', 'L'];

export function getDefaultSpecialtyData(specialty) {
    switch (specialty) {
        case 'odontologia':
            return {
                odontogram: {}, // { "16": { status: "caries", surfaces: ["O"], note: "" } }
                periodontogram: [], // [{ tooth, probingDepthMm, bleeding, mobility }]
                procedures: [], // [{ tooth, procedure, status, notes }]
                treatmentPlan: '',
                sessionSummary: ''
            };
        case 'oftalmologia':
            return {
                od: {
                    avSc: '',
                    avCc: '',
                    avAe: '',
                    sphere: '',
                    cylinder: '',
                    axis: '',
                    add: '',
                    pioMmHg: '',
                    pioMethod: 'Goldmann',
                    biomicroscopy: '',
                    fundus: ''
                },
                oi: {
                    avSc: '',
                    avCc: '',
                    avAe: '',
                    sphere: '',
                    cylinder: '',
                    axis: '',
                    add: '',
                    pioMmHg: '',
                    pioMethod: 'Goldmann',
                    biomicroscopy: '',
                    fundus: ''
                },
                pupillaryDistance: '',
                ocularMotility: '',
                imagingNotes: ''
            };
        case 'kinesiologia':
            return {
                functionalEvaluation: '',
                painScaleEva: '',
                affectedRegion: '',
                rangeOfMotion: '',
                muscleStrengthDaniels: '',
                functionalScaleName: 'Oswestry / Barthel',
                functionalScaleScore: '',
                goals: '',
                interventions: [], // string[]
                sessionNumber: '',
                sessionOutcome: ''
            };
        case 'medicina_general':
            return {
                chronicControls: {
                    hypertension: false,
                    diabetes: false,
                    dyslipidemia: false,
                    asthmaCopd: false,
                    hba1c: '',
                    ldl: '',
                    cardiovascularRisk: ''
                },
                physicalExam: '',
                preventiveNotes: ''
            };
        default:
            return { customFields: {} };
    }
}

/**
 * Validates and normalizes specialty-specific data so specialties NEVER mix fields
 * and versioned custom templates remain strictly isolated.
 */
export function validateSpecialtyData(specialty, rawData, customTemplates = []) {
    const cleanSpec = String(specialty || 'medicina_general').trim().toLowerCase();

    if (rawData === null || rawData === undefined) {
        return { valid: true, specialty: cleanSpec, schemaVersion: '1.0', data: null };
    }
    if (typeof rawData !== 'object' || Array.isArray(rawData)) {
        return { valid: false, error: 'specialtyData debe ser un objeto estructurado.' };
    }

    if (cleanSpec === 'odontologia') {
        const odontogram = {};
        const validToothSet = new Set(ALL_FDI_PERMANENT_TEETH);
        const validStatusSet = new Set(DENTAL_TOOTH_STATUSES.map(s => s.id));
        if (rawData.odontogram && typeof rawData.odontogram === 'object') {
            for (const [tooth, entry] of Object.entries(rawData.odontogram)) {
                if (!validToothSet.has(String(tooth))) continue;
                const status = validStatusSet.has(entry?.status) ? entry.status : 'sano';
                const surfaces = Array.isArray(entry?.surfaces)
                    ? entry.surfaces.filter(s => DENTAL_SURFACES.includes(String(s).toUpperCase())).map(s => String(s).toUpperCase())
                    : [];
                odontogram[String(tooth)] = {
                    status,
                    surfaces,
                    note: String(entry?.note || '').slice(0, 300)
                };
            }
        }
        const periodontogram = Array.isArray(rawData.periodontogram)
            ? rawData.periodontogram.slice(0, 64).map(p => ({
                tooth: String(p?.tooth || '').trim(),
                probingDepthMm: p?.probingDepthMm !== undefined && p?.probingDepthMm !== '' ? Number(p.probingDepthMm) : null,
                bleeding: Boolean(p?.bleeding),
                mobility: Math.min(3, Math.max(0, Number(p?.mobility) || 0))
            })).filter(p => p.tooth)
            : [];
        const procedures = Array.isArray(rawData.procedures)
            ? rawData.procedures.slice(0, 50).map(pr => ({
                tooth: String(pr?.tooth || '').trim(),
                procedure: String(pr?.procedure || '').trim(),
                status: ['planificado', 'en_curso', 'realizado'].includes(pr?.status) ? pr.status : 'realizado',
                notes: String(pr?.notes || '').trim()
            })).filter(pr => pr.procedure)
            : [];
        return {
            valid: true,
            specialty: 'odontologia',
            schemaVersion: '1.0',
            data: {
                odontogram,
                periodontogram,
                procedures,
                treatmentPlan: String(rawData.treatmentPlan || ''),
                sessionSummary: String(rawData.sessionSummary || '')
            }
        };
    }

    if (cleanSpec === 'oftalmologia') {
        const cleanEye = (eye = {}) => ({
            avSc: String(eye?.avSc || ''),
            avCc: String(eye?.avCc || ''),
            avAe: String(eye?.avAe || ''),
            sphere: String(eye?.sphere || ''),
            cylinder: String(eye?.cylinder || ''),
            axis: String(eye?.axis || ''),
            add: String(eye?.add || ''),
            pioMmHg: eye?.pioMmHg !== undefined && eye?.pioMmHg !== '' ? String(eye.pioMmHg) : '',
            pioMethod: String(eye?.pioMethod || 'Goldmann'),
            biomicroscopy: String(eye?.biomicroscopy || ''),
            fundus: String(eye?.fundus || '')
        });
        return {
            valid: true,
            specialty: 'oftalmologia',
            schemaVersion: '1.0',
            data: {
                od: cleanEye(rawData.od),
                oi: cleanEye(rawData.oi),
                pupillaryDistance: String(rawData.pupillaryDistance || ''),
                ocularMotility: String(rawData.ocularMotility || ''),
                imagingNotes: String(rawData.imagingNotes || '')
            }
        };
    }

    if (cleanSpec === 'kinesiologia') {
        const evaNum = rawData.painScaleEva !== '' && rawData.painScaleEva !== undefined && rawData.painScaleEva !== null
            ? Math.min(10, Math.max(0, Number(rawData.painScaleEva)))
            : '';
        return {
            valid: true,
            specialty: 'kinesiologia',
            schemaVersion: '1.0',
            data: {
                functionalEvaluation: String(rawData.functionalEvaluation || ''),
                painScaleEva: Number.isNaN(evaNum) ? '' : evaNum,
                affectedRegion: String(rawData.affectedRegion || ''),
                rangeOfMotion: String(rawData.rangeOfMotion || ''),
                muscleStrengthDaniels: String(rawData.muscleStrengthDaniels || ''),
                functionalScaleName: String(rawData.functionalScaleName || ''),
                functionalScaleScore: String(rawData.functionalScaleScore || ''),
                goals: String(rawData.goals || ''),
                interventions: Array.isArray(rawData.interventions)
                    ? rawData.interventions.map(i => String(i).trim()).filter(Boolean)
                    : [],
                sessionNumber: String(rawData.sessionNumber || ''),
                sessionOutcome: String(rawData.sessionOutcome || '')
            }
        };
    }

    if (cleanSpec === 'medicina_general') {
        const cc = rawData.chronicControls || {};
        return {
            valid: true,
            specialty: 'medicina_general',
            schemaVersion: '1.0',
            data: {
                chronicControls: {
                    hypertension: Boolean(cc.hypertension),
                    diabetes: Boolean(cc.diabetes),
                    dyslipidemia: Boolean(cc.dyslipidemia),
                    asthmaCopd: Boolean(cc.asthmaCopd),
                    hba1c: String(cc.hba1c || ''),
                    ldl: String(cc.ldl || ''),
                    cardiovascularRisk: String(cc.cardiovascularRisk || '')
                },
                physicalExam: String(rawData.physicalExam || ''),
                preventiveNotes: String(rawData.preventiveNotes || '')
            }
        };
    }

    // Extensible custom versioned specialty template
    const tmpl = (customTemplates || []).find(t => t.id === cleanSpec);
    const allowedKeys = tmpl ? new Set((tmpl.fields || []).map(f => f.key)) : null;
    const incomingFields = rawData.customFields && typeof rawData.customFields === 'object' ? rawData.customFields : rawData;
    const sanitizedFields = {};
    for (const [k, v] of Object.entries(incomingFields)) {
        if (allowedKeys && !allowedKeys.has(k)) continue;
        sanitizedFields[k] = typeof v === 'boolean' || typeof v === 'number' ? v : String(v ?? '');
    }

    return {
        valid: true,
        specialty: cleanSpec,
        schemaVersion: tmpl?.version || '1.0',
        data: { customFields: sanitizedFields }
    };
}
