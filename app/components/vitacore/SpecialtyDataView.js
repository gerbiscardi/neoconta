"use client";
import OdontogramFDI from "./OdontogramFDI";

export default function SpecialtyDataView({ specialty, data, schemaVersion = "1.0" }) {
    if (!data || typeof data !== "object") return null;

    if (specialty === "odontologia") {
        return <OdontogramFDI value={data} readOnly />;
    }

    if (specialty === "oftalmologia") {
        const od = data.od || {};
        const oi = data.oi || {};
        return (
            <div className="space-y-2 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[["Ojo Derecho (OD)", od], ["Ojo Izquierdo (OI)", oi]].map(([title, eye]) => (
                        <div key={title} className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-1">
                            <div className="font-extrabold text-teal-700 dark:text-teal-300">{title}</div>
                            <div>AV s/c: <strong>{eye.avSc || "—"}</strong> · AV c/c: <strong>{eye.avCc || "—"}</strong> · PIO: <strong>{eye.pioMmHg ? `${eye.pioMmHg} mmHg` : "—"}</strong></div>
                            <div>Refracción: Esf {eye.sphere || "—"} / Cil {eye.cylinder || "—"} / Eje {eye.axis || "—"} / Add {eye.add || "—"}</div>
                            {eye.biomicroscopy && <div className="text-slate-600 dark:text-slate-400">Biomicroscopía: {eye.biomicroscopy}</div>}
                            {eye.fundus && <div className="text-slate-600 dark:text-slate-400">Fondo de ojo: {eye.fundus}</div>}
                        </div>
                    ))}
                </div>
                {(data.pupillaryDistance || data.ocularMotility || data.imagingNotes) && (
                    <div className="text-[11px] text-slate-500">
                        {data.pupillaryDistance && `DP: ${data.pupillaryDistance} mm · `}
                        {data.ocularMotility && `Motilidad: ${data.ocularMotility} · `}
                        {data.imagingNotes && `Imágenes: ${data.imagingNotes}`}
                    </div>
                )}
            </div>
        );
    }

    if (specialty === "kinesiologia") {
        return (
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-1.5 text-xs">
                <div className="flex flex-wrap gap-3">
                    {data.affectedRegion && <span>Región: <strong>{data.affectedRegion}</strong></span>}
                    {data.painScaleEva !== "" && data.painScaleEva !== undefined && <span>Dolor EVA: <strong>{data.painScaleEva}/10</strong></span>}
                    {data.muscleStrengthDaniels && <span>Fuerza: <strong>{data.muscleStrengthDaniels}</strong></span>}
                    {data.sessionNumber && <span>Sesión: <strong>{data.sessionNumber}</strong></span>}
                </div>
                {data.rangeOfMotion && <div>ROM: {data.rangeOfMotion}</div>}
                {data.functionalScaleScore && <div>Escala funcional: {data.functionalScaleScore}</div>}
                {data.functionalEvaluation && <div>Evaluación: {data.functionalEvaluation}</div>}
                {data.goals && <div>Objetivos: {data.goals}</div>}
                {Array.isArray(data.interventions) && data.interventions.length > 0 && (
                    <div>Intervenciones: <strong>{data.interventions.join(", ")}</strong></div>
                )}
                {data.sessionOutcome && <div>Resultado: {data.sessionOutcome}</div>}
            </div>
        );
    }

    if (specialty === "medicina_general") {
        const cc = data.chronicControls || {};
        const activeFlags = [
            cc.hypertension && "HTA",
            cc.diabetes && "Diabetes",
            cc.dyslipidemia && "Dislipidemia",
            cc.asthmaCopd && "Asma/EPOC"
        ].filter(Boolean);
        if (!activeFlags.length && !data.physicalExam && !cc.hba1c && !cc.ldl && !cc.cardiovascularRisk) return null;
        return (
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-1 text-xs">
                {activeFlags.length > 0 && (
                    <div>Controles crónicos: <strong>{activeFlags.join(", ")}</strong></div>
                )}
                {(cc.hba1c || cc.ldl || cc.cardiovascularRisk) && (
                    <div className="text-[11px] text-slate-600 dark:text-slate-400">
                        {cc.hba1c && `HbA1c: ${cc.hba1c}% · `}
                        {cc.ldl && `LDL: ${cc.ldl} mg/dL · `}
                        {cc.cardiovascularRisk && `Riesgo CV: ${cc.cardiovascularRisk}`}
                    </div>
                )}
                {data.physicalExam && <div>Examen físico: {data.physicalExam}</div>}
            </div>
        );
    }

    const cf = data.customFields || data;
    const entries = Object.entries(cf || {}).filter(([, v]) => v !== "" && v !== null && v !== undefined);
    if (entries.length === 0) return null;

    return (
        <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-1 text-xs">
            <div className="text-[10px] font-bold uppercase text-slate-400">Plantilla {specialty} (v{schemaVersion})</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {entries.map(([k, v]) => (
                    <div key={k}><span className="text-slate-500">{k}:</span> <strong>{String(v)}</strong></div>
                ))}
            </div>
        </div>
    );
}
