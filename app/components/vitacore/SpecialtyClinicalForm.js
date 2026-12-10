"use client";
import OdontogramFDI from "./OdontogramFDI";

export default function SpecialtyClinicalForm({
    specialty,
    value,
    onChange,
    customTemplates = []
}) {
    const data = value || {};

    if (specialty === "odontologia") {
        return <OdontogramFDI value={data} onChange={onChange} />;
    }

    if (specialty === "oftalmologia") {
        const od = data.od || {};
        const oi = data.oi || {};
        const setEye = (eyeKey, field, val) => {
            onChange({
                ...data,
                [eyeKey]: { ...(data[eyeKey] || {}), [field]: val }
            });
        };

        const renderEyePanel = (eyeKey, title, eyeObj) => (
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2.5">
                <h4 className="font-extrabold text-teal-700 dark:text-teal-300 uppercase tracking-wider text-[11px]">{title}</h4>
                <div className="grid grid-cols-3 gap-2">
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">AV s/c</label>
                        <input type="text" value={eyeObj.avSc || ""} onChange={e => setEye(eyeKey, "avSc", e.target.value)} placeholder="10/10" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">AV c/c</label>
                        <input type="text" value={eyeObj.avCc || ""} onChange={e => setEye(eyeKey, "avCc", e.target.value)} placeholder="10/10" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">PIO (mmHg)</label>
                        <input type="number" step="0.5" value={eyeObj.pioMmHg || ""} onChange={e => setEye(eyeKey, "pioMmHg", e.target.value)} placeholder="14" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                </div>
                <div className="grid grid-cols-4 gap-2">
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">Esfera</label>
                        <input type="text" value={eyeObj.sphere || ""} onChange={e => setEye(eyeKey, "sphere", e.target.value)} placeholder="-1.25" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">Cilindro</label>
                        <input type="text" value={eyeObj.cylinder || ""} onChange={e => setEye(eyeKey, "cylinder", e.target.value)} placeholder="-0.50" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">Eje (°)</label>
                        <input type="text" value={eyeObj.axis || ""} onChange={e => setEye(eyeKey, "axis", e.target.value)} placeholder="90°" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold block">Adición</label>
                        <input type="text" value={eyeObj.add || ""} onChange={e => setEye(eyeKey, "add", e.target.value)} placeholder="+2.00" className="w-full px-2 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                </div>
                <input type="text" value={eyeObj.biomicroscopy || ""} onChange={e => setEye(eyeKey, "biomicroscopy", e.target.value)} placeholder="Biomicroscopía (córnea, cristalino, cámara anterior)..." className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                <input type="text" value={eyeObj.fundus || ""} onChange={e => setEye(eyeKey, "fundus", e.target.value)} placeholder="Fondo de ojo (papila, mácula, vasos)..." className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
            </div>
        );

        return (
            <div className="space-y-3 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {renderEyePanel("od", "Ojo Derecho (OD)", od)}
                    {renderEyePanel("oi", "Ojo Izquierdo (OI)", oi)}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input type="text" value={data.pupillaryDistance || ""} onChange={e => onChange({ ...data, pupillaryDistance: e.target.value })} placeholder="Distancia interpupilar (mm)" className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    <input type="text" value={data.ocularMotility || ""} onChange={e => onChange({ ...data, ocularMotility: e.target.value })} placeholder="Motilidad ocular / reflejos" className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    <input type="text" value={data.imagingNotes || ""} onChange={e => onChange({ ...data, imagingNotes: e.target.value })} placeholder="Estudios / OCT / Campo visual" className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                </div>
            </div>
        );
    }

    if (specialty === "kinesiologia") {
        const interventionsText = Array.isArray(data.interventions) ? data.interventions.join(", ") : "";
        return (
            <div className="space-y-3 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold uppercase block mb-1">Región evaluada</label>
                        <input type="text" value={data.affectedRegion || ""} onChange={e => onChange({ ...data, affectedRegion: e.target.value })} placeholder="Ej. Hombro derecho" className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold uppercase block mb-1">Dolor EVA (0-10)</label>
                        <input type="number" min={0} max={10} value={data.painScaleEva ?? ""} onChange={e => onChange({ ...data, painScaleEva: e.target.value })} className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold uppercase block mb-1">Fuerza (Daniels 0-5)</label>
                        <input type="text" value={data.muscleStrengthDaniels || ""} onChange={e => onChange({ ...data, muscleStrengthDaniels: e.target.value })} placeholder="4/5" className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    </div>
                    <div>
                        <label className="text-[10px] text-slate-500 font-bold uppercase block mb-1">Sesión N°</label>
                        <input type="text" value={data.sessionNumber || ""} onChange={e => onChange({ ...data, sessionNumber: e.target.value })} placeholder="Ej. 4 de 10" className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input type="text" value={data.rangeOfMotion || ""} onChange={e => onChange({ ...data, rangeOfMotion: e.target.value })} placeholder="Rango articular (ROM): Flexión / Extensión / Abducción..." className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    <input type="text" value={data.functionalScaleScore || ""} onChange={e => onChange({ ...data, functionalScaleScore: e.target.value })} placeholder="Escala funcional (Ej. Oswestry 24% / DASH 30)" className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                </div>
                <textarea rows={2} value={data.functionalEvaluation || ""} onChange={e => onChange({ ...data, functionalEvaluation: e.target.value })} placeholder="Evaluación funcional, postura, marcha y pruebas especiales..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input type="text" value={data.goals || ""} onChange={e => onChange({ ...data, goals: e.target.value })} placeholder="Objetivos terapéuticos" className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                    <input
                        type="text"
                        value={interventionsText}
                        onChange={e => onChange({ ...data, interventions: e.target.value.split(",").map(s => s.trim()).filter(Boolean) })}
                        placeholder="Intervenciones (separadas por coma: TENS, terapia manual, ejercicios...)"
                        className="px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                    />
                </div>
                <input type="text" value={data.sessionOutcome || ""} onChange={e => onChange({ ...data, sessionOutcome: e.target.value })} placeholder="Respuesta / resultado de la sesión" className="w-full px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
            </div>
        );
    }

    if (specialty === "medicina_general") {
        const cc = data.chronicControls || {};
        const setCc = (k, v) => onChange({ ...data, chronicControls: { ...cc, [k]: v } });
        return (
            <div className="space-y-3 text-xs">
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2">
                    <span className="font-bold text-slate-500 uppercase text-[11px] block">Seguimiento de Enfermedades Crónicas</span>
                    <div className="flex flex-wrap gap-4">
                        {[
                            ["hypertension", "Hipertensión (HTA)"],
                            ["diabetes", "Diabetes Mellitus"],
                            ["dyslipidemia", "Dislipidemia"],
                            ["asthmaCopd", "Asma / EPOC"]
                        ].map(([k, lbl]) => (
                            <label key={k} className="inline-flex items-center gap-1.5 font-semibold cursor-pointer">
                                <input type="checkbox" checked={Boolean(cc[k])} onChange={e => setCc(k, e.target.checked)} />
                                <span>{lbl}</span>
                            </label>
                        ))}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                        <input type="text" value={cc.hba1c || ""} onChange={e => setCc("hba1c", e.target.value)} placeholder="HbA1c (%)" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        <input type="text" value={cc.ldl || ""} onChange={e => setCc("ldl", e.target.value)} placeholder="LDL (mg/dL)" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        <input type="text" value={cc.cardiovascularRisk || ""} onChange={e => setCc("cardiovascularRisk", e.target.value)} placeholder="Riesgo CV (Bajo / Moderado / Alto)" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                    </div>
                </div>
                <textarea rows={2} value={data.physicalExam || ""} onChange={e => onChange({ ...data, physicalExam: e.target.value })} placeholder="Examen físico dirigido..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
            </div>
        );
    }

    // Custom versioned specialty template
    const tmpl = customTemplates.find(t => t.id === specialty);
    if (tmpl) {
        const cf = data.customFields || {};
        return (
            <div className="space-y-2.5 text-xs p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="flex items-center justify-between">
                    <span className="font-extrabold text-teal-700 dark:text-teal-300">{tmpl.name}</span>
                    <span className="text-[10px] font-mono text-slate-400">Esquema v{tmpl.version}</span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {(tmpl.fields || []).map(f => (
                        <div key={f.key} className={f.type === "textarea" ? "sm:col-span-2" : ""}>
                            <label className="text-[10px] font-bold text-slate-500 uppercase block mb-1">
                                {f.label} {f.unit ? `(${f.unit})` : ""}
                            </label>
                            {f.type === "textarea" ? (
                                <textarea
                                    rows={2}
                                    value={cf[f.key] || ""}
                                    onChange={e => onChange({ customFields: { ...cf, [f.key]: e.target.value } })}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                                />
                            ) : f.type === "checkbox" ? (
                                <input
                                    type="checkbox"
                                    checked={Boolean(cf[f.key])}
                                    onChange={e => onChange({ customFields: { ...cf, [f.key]: e.target.checked } })}
                                />
                            ) : f.type === "select" ? (
                                <select
                                    value={cf[f.key] || ""}
                                    onChange={e => onChange({ customFields: { ...cf, [f.key]: e.target.value } })}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                                >
                                    <option value="">-- Seleccionar --</option>
                                    {(f.options || []).map(opt => <option key={opt} value={opt}>{opt}</option>)}
                                </select>
                            ) : (
                                <input
                                    type={f.type === "number" ? "number" : "text"}
                                    value={cf[f.key] || ""}
                                    onChange={e => onChange({ customFields: { ...cf, [f.key]: e.target.value } })}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                                />
                            )}
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    return null;
}
