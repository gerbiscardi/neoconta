"use client";
import { useState } from "react";
import {
    FDI_TEETH_UPPER_RIGHT,
    FDI_TEETH_UPPER_LEFT,
    FDI_TEETH_LOWER_RIGHT,
    FDI_TEETH_LOWER_LEFT,
    DENTAL_TOOTH_STATUSES,
    DENTAL_SURFACES
} from "@/lib/vitacore/specialties";
import { Plus, Trash2 } from "lucide-react";

export default function OdontogramFDI({ value, onChange, readOnly = false }) {
    const data = value || { odontogram: {}, periodontogram: [], procedures: [], treatmentPlan: "", sessionSummary: "" };
    const odontogram = data.odontogram || {};
    const periodontogram = data.periodontogram || [];
    const procedures = data.procedures || [];

    const [selectedTooth, setSelectedTooth] = useState("16");
    const [newProc, setNewProc] = useState({ tooth: "16", procedure: "", status: "realizado", notes: "" });
    const [newPerio, setNewPerio] = useState({ tooth: "16", probingDepthMm: "3", bleeding: false, mobility: "0" });

    const update = (patch) => {
        if (readOnly || !onChange) return;
        onChange({ ...data, ...patch });
    };

    const currentEntry = odontogram[selectedTooth] || { status: "sano", surfaces: [], note: "" };

    const setToothStatus = (status) => {
        update({
            odontogram: {
                ...odontogram,
                [selectedTooth]: { ...currentEntry, status }
            }
        });
    };

    const toggleSurface = (surf) => {
        const exists = (currentEntry.surfaces || []).includes(surf);
        const nextSurfaces = exists
            ? currentEntry.surfaces.filter(s => s !== surf)
            : [...(currentEntry.surfaces || []), surf];
        update({
            odontogram: {
                ...odontogram,
                [selectedTooth]: { ...currentEntry, surfaces: nextSurfaces }
            }
        });
    };

    const setToothNote = (note) => {
        update({
            odontogram: {
                ...odontogram,
                [selectedTooth]: { ...currentEntry, note }
            }
        });
    };

    const addProcedure = () => {
        if (!newProc.procedure.trim()) return;
        update({ procedures: [...procedures, { ...newProc, tooth: newProc.tooth || selectedTooth }] });
        setNewProc({ tooth: selectedTooth, procedure: "", status: "realizado", notes: "" });
    };

    const removeProcedure = (idx) => {
        update({ procedures: procedures.filter((_, i) => i !== idx) });
    };

    const addPerio = () => {
        if (!newPerio.tooth) return;
        update({
            periodontogram: [
                ...periodontogram,
                {
                    tooth: newPerio.tooth,
                    probingDepthMm: Number(newPerio.probingDepthMm) || 0,
                    bleeding: Boolean(newPerio.bleeding),
                    mobility: Number(newPerio.mobility) || 0
                }
            ]
        });
    };

    const renderTooth = (toothId) => {
        const entry = odontogram[toothId] || { status: "sano", surfaces: [] };
        const st = DENTAL_TOOTH_STATUSES.find(s => s.id === entry.status) || DENTAL_TOOTH_STATUSES[0];
        const isSelected = !readOnly && selectedTooth === toothId;
        return (
            <button
                key={toothId}
                type="button"
                onClick={() => {
                    if (!readOnly) {
                        setSelectedTooth(toothId);
                        setNewProc(p => ({ ...p, tooth: toothId }));
                        setNewPerio(p => ({ ...p, tooth: toothId }));
                    }
                }}
                className={`w-9 h-11 rounded-lg border text-[10px] font-bold flex flex-col items-center justify-center transition-all ${st.color} ${
                    isSelected ? "ring-2 ring-teal-500 scale-105 shadow-sm" : ""
                }`}
                title={`Pieza ${toothId}: ${st.label}${entry.surfaces?.length ? ` (${entry.surfaces.join(",")})` : ""}`}
            >
                <span className="font-mono">{toothId}</span>
                {entry.surfaces?.length > 0 && (
                    <span className="text-[8px] leading-none font-black">{entry.surfaces.join("")}</span>
                )}
            </button>
        );
    };

    return (
        <div className="space-y-4 text-xs">
            {/* FDI Dental Arch Grid */}
            <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3 overflow-x-auto">
                <div className="flex items-center justify-between">
                    <span className="font-extrabold uppercase tracking-wider text-slate-500 text-[11px]">Odontograma FDI (Piezas Permanentes)</span>
                    <div className="flex items-center gap-1.5 flex-wrap">
                        {DENTAL_TOOTH_STATUSES.slice(1, 6).map(s => (
                            <span key={s.id} className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${s.color}`}>{s.label}</span>
                        ))}
                    </div>
                </div>

                {/* Upper Arch */}
                <div className="flex items-center justify-center gap-3 min-w-[640px]">
                    <div className="flex gap-1">{FDI_TEETH_UPPER_RIGHT.map(renderTooth)}</div>
                    <div className="w-px h-10 bg-slate-300 dark:bg-slate-700" />
                    <div className="flex gap-1">{FDI_TEETH_UPPER_LEFT.map(renderTooth)}</div>
                </div>

                {/* Lower Arch */}
                <div className="flex items-center justify-center gap-3 min-w-[640px]">
                    <div className="flex gap-1">{FDI_TEETH_LOWER_RIGHT.map(renderTooth)}</div>
                    <div className="w-px h-10 bg-slate-300 dark:bg-slate-700" />
                    <div className="flex gap-1">{FDI_TEETH_LOWER_LEFT.map(renderTooth)}</div>
                </div>
            </div>

            {/* Selected Tooth Editor */}
            {!readOnly && (
                <div className="p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-teal-200 dark:border-teal-900/50 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-extrabold text-teal-700 dark:text-teal-300">Pieza seleccionada: FDI #{selectedTooth}</span>
                        <div className="flex items-center gap-1">
                            <span className="text-[11px] text-slate-500 mr-1">Caras:</span>
                            {DENTAL_SURFACES.map(s => {
                                const active = (currentEntry.surfaces || []).includes(s);
                                return (
                                    <button
                                        key={s}
                                        type="button"
                                        onClick={() => toggleSurface(s)}
                                        className={`w-6 h-6 rounded font-mono font-bold text-[10px] border ${
                                            active ? "bg-teal-600 text-white border-teal-600" : "bg-slate-50 dark:bg-slate-900 border-slate-300 dark:border-slate-700"
                                        }`}
                                    >
                                        {s}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                        {DENTAL_TOOTH_STATUSES.map(st => (
                            <button
                                key={st.id}
                                type="button"
                                onClick={() => setToothStatus(st.id)}
                                className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold ${st.color} ${
                                    currentEntry.status === st.id ? "ring-2 ring-teal-500" : "opacity-80 hover:opacity-100"
                                }`}
                            >
                                {st.label}
                            </button>
                        ))}
                    </div>
                    <input
                        type="text"
                        value={currentEntry.note || ""}
                        onChange={(e) => setToothNote(e.target.value)}
                        placeholder={`Nota clínica de la pieza ${selectedTooth}...`}
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                    />
                </div>
            )}

            {/* Procedures by Tooth */}
            <div className="space-y-2">
                <h4 className="font-bold text-slate-500 uppercase text-[11px]">Procedimientos por Pieza</h4>
                {!readOnly && (
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                        <input
                            type="text"
                            value={newProc.tooth}
                            onChange={e => setNewProc(p => ({ ...p, tooth: e.target.value }))}
                            placeholder="Pieza"
                            className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono"
                        />
                        <input
                            type="text"
                            value={newProc.procedure}
                            onChange={e => setNewProc(p => ({ ...p, procedure: e.target.value }))}
                            placeholder="Ej. Restauración con composite O-M"
                            className="sm:col-span-5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                        />
                        <select
                            value={newProc.status}
                            onChange={e => setNewProc(p => ({ ...p, status: e.target.value }))}
                            className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                        >
                            <option value="planificado">Planificado</option>
                            <option value="en_curso">En curso</option>
                            <option value="realizado">Realizado</option>
                        </select>
                        <button
                            type="button"
                            onClick={addProcedure}
                            className="sm:col-span-2 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-teal-600 text-white font-bold"
                        >
                            <Plus className="h-3.5 w-3.5" />
                            <span>Agregar</span>
                        </button>
                    </div>
                )}
                {procedures.length > 0 && (
                    <div className="space-y-1">
                        {procedures.map((pr, idx) => (
                            <div key={idx} className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 flex items-center justify-between gap-2">
                                <div>
                                    <span className="font-mono font-bold text-teal-600 mr-2">#{pr.tooth}</span>
                                    <span className="font-semibold">{pr.procedure}</span>
                                    <span className="ml-2 px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-[10px] uppercase">{pr.status}</span>
                                </div>
                                {!readOnly && (
                                    <button type="button" onClick={() => removeProcedure(idx)} className="text-slate-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* Periodontogram */}
            <div className="space-y-2">
                <h4 className="font-bold text-slate-500 uppercase text-[11px]">Periodontograma (Sondaje / Sangrado / Movilidad)</h4>
                {!readOnly && (
                    <div className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-center">
                        <input type="text" value={newPerio.tooth} onChange={e => setNewPerio(p => ({ ...p, tooth: e.target.value }))} placeholder="Pieza" className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono" />
                        <input type="number" min={0} max={15} value={newPerio.probingDepthMm} onChange={e => setNewPerio(p => ({ ...p, probingDepthMm: e.target.value }))} placeholder="Sondaje (mm)" className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <input type="number" min={0} max={3} value={newPerio.mobility} onChange={e => setNewPerio(p => ({ ...p, mobility: e.target.value }))} placeholder="Movilidad 0-3" className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <label className="sm:col-span-3 inline-flex items-center gap-1.5 font-semibold">
                            <input type="checkbox" checked={newPerio.bleeding} onChange={e => setNewPerio(p => ({ ...p, bleeding: e.target.checked }))} />
                            <span>Sangrado</span>
                        </label>
                        <button type="button" onClick={addPerio} className="sm:col-span-2 px-2.5 py-1.5 rounded-lg bg-slate-800 dark:bg-slate-700 text-white font-bold">+ Medición</button>
                    </div>
                )}
                {periodontogram.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                        {periodontogram.map((p, idx) => (
                            <span key={idx} className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[11px]">
                                <strong>#{p.tooth}</strong>: {p.probingDepthMm ?? "-"}mm · Mov {p.mobility} {p.bleeding ? "· Sangrado +" : ""}
                            </span>
                        ))}
                    </div>
                )}
            </div>

            {/* Treatment Plan */}
            <div>
                <label className="font-bold text-slate-500 uppercase text-[11px] block mb-1">Plan de Tratamiento y Evolución por Sesión</label>
                {readOnly ? (
                    <p className="text-slate-700 dark:text-slate-300 whitespace-pre-wrap">{data.treatmentPlan || "Sin plan registrado."}</p>
                ) : (
                    <textarea
                        rows={2}
                        value={data.treatmentPlan || ""}
                        onChange={e => update({ treatmentPlan: e.target.value })}
                        placeholder="Etapas del plan odontológico, próximas piezas a intervenir..."
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                    />
                )}
            </div>
        </div>
    );
}
