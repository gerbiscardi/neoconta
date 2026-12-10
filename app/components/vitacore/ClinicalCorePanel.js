"use client";
import { useState } from "react";
import { ShieldAlert, Pill, Activity, Plus, Trash2, Save, CheckCircle2 } from "lucide-react";

export default function ClinicalCorePanel({ patient, tenantId, onUpdated }) {
    const [allergies, setAllergies] = useState(Array.isArray(patient.allergies) ? patient.allergies : []);
    const [medications, setMedications] = useState(Array.isArray(patient.medications) ? patient.medications : []);
    const [activeProblems, setActiveProblems] = useState(Array.isArray(patient.activeProblems) ? patient.activeProblems : []);
    const [chronicConditions, setChronicConditions] = useState(Array.isArray(patient.chronicConditions) ? patient.chronicConditions : []);
    const [background, setBackground] = useState(patient.medicalBackground || { personal: "", family: "", surgical: "" });
    const [bloodType, setBloodType] = useState(patient.bloodType || "");
    const [consentStatus, setConsentStatus] = useState(patient.consentStatus || "pendiente");
    const [importantDetails, setImportantDetails] = useState(patient.importantDetails || "");

    const [newAllergy, setNewAllergy] = useState("");
    const [newMed, setNewMed] = useState("");
    const [newProblem, setNewProblem] = useState("");
    const [saving, setSaving] = useState(false);
    const [savedMsg, setSavedMsg] = useState("");

    const handleSave = async () => {
        setSaving(true);
        setSavedMsg("");
        try {
            const res = await fetch("/api/vitacore/patients", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    patientId: patient.id,
                    updatedData: {
                        bloodType,
                        consentStatus,
                        importantDetails,
                        allergies,
                        medications,
                        activeProblems,
                        chronicConditions,
                        medicalBackground: background
                    }
                })
            });
            const data = await res.json();
            if (res.ok && data.success) {
                setSavedMsg("Antecedentes y núcleo clínico guardados correctamente.");
                if (onUpdated) onUpdated(data.patient);
            }
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="space-y-5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 className="text-sm font-extrabold">Núcleo Clínico Compartido del Paciente</h3>
                    <p className="text-[11px] text-slate-500">Alergias, medicación habitual, problemas activos, antecedentes y consentimiento.</p>
                </div>
                <button
                    type="button"
                    disabled={saving}
                    onClick={handleSave}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold disabled:opacity-50"
                >
                    <Save className="h-3.5 w-3.5" />
                    <span>{saving ? "Guardando..." : "Guardar Núcleo Clínico"}</span>
                </button>
            </div>

            {savedMsg && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>{savedMsg}</span>
                </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {/* Allergies */}
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-rose-200/70 dark:border-rose-900/40 space-y-3">
                    <div className="flex items-center gap-2 font-extrabold text-rose-700 dark:text-rose-300">
                        <ShieldAlert className="h-4 w-4" />
                        <span>Alergias y Alertas</span>
                    </div>
                    <div className="flex gap-1.5">
                        <input
                            type="text"
                            value={newAllergy}
                            onChange={e => setNewAllergy(e.target.value)}
                            placeholder="Ej. Penicilina (reacción cutánea)"
                            className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                        />
                        <button
                            type="button"
                            onClick={() => {
                                if (!newAllergy.trim()) return;
                                setAllergies(prev => [...prev, { substance: newAllergy.trim(), severity: "alta" }]);
                                setNewAllergy("");
                            }}
                            className="p-1.5 rounded-lg bg-rose-600 text-white"
                        >
                            <Plus className="h-4 w-4" />
                        </button>
                    </div>
                    <div className="space-y-1.5">
                        {allergies.length === 0 ? (
                            <p className="text-slate-400">Sin alergias registradas.</p>
                        ) : (
                            allergies.map((a, i) => (
                                <div key={i} className="px-2.5 py-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 flex items-center justify-between">
                                    <span className="font-semibold text-rose-800 dark:text-rose-200">{typeof a === "string" ? a : a.substance}</span>
                                    <button type="button" onClick={() => setAllergies(prev => prev.filter((_, idx) => idx !== i))} className="text-rose-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            ))
                        )}
                    </div>
                    <textarea
                        rows={2}
                        value={importantDetails}
                        onChange={e => setImportantDetails(e.target.value)}
                        placeholder="Alerta clínica destacada en cabecera..."
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                    />
                </div>

                {/* Current Medications */}
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800 space-y-3">
                    <div className="flex items-center gap-2 font-extrabold text-teal-700 dark:text-teal-300">
                        <Pill className="h-4 w-4" />
                        <span>Medicación Habitual</span>
                    </div>
                    <div className="flex gap-1.5">
                        <input
                            type="text"
                            value={newMed}
                            onChange={e => setNewMed(e.target.value)}
                            placeholder="Ej. Losartán 50mg c/24h"
                            className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                        />
                        <button
                            type="button"
                            onClick={() => {
                                if (!newMed.trim()) return;
                                setMedications(prev => [...prev, newMed.trim()]);
                                setNewMed("");
                            }}
                            className="p-1.5 rounded-lg bg-teal-600 text-white"
                        >
                            <Plus className="h-4 w-4" />
                        </button>
                    </div>
                    <div className="space-y-1.5">
                        {medications.length === 0 ? (
                            <p className="text-slate-400">Sin medicación crónica registrada.</p>
                        ) : (
                            medications.map((m, i) => (
                                <div key={i} className="px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 flex items-center justify-between">
                                    <span className="font-semibold">{typeof m === "string" ? m : m.name}</span>
                                    <button type="button" onClick={() => setMedications(prev => prev.filter((_, idx) => idx !== i))} className="text-slate-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            ))
                        )}
                    </div>
                </div>

                {/* Active Problems & Consent */}
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800 space-y-3">
                    <div className="flex items-center gap-2 font-extrabold text-indigo-700 dark:text-indigo-300">
                        <Activity className="h-4 w-4" />
                        <span>Problemas Activos y Diagnósticos</span>
                    </div>
                    <div className="flex gap-1.5">
                        <input
                            type="text"
                            value={newProblem}
                            onChange={e => setNewProblem(e.target.value)}
                            placeholder="Ej. Hipertensión arterial esencial"
                            className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                        />
                        <button
                            type="button"
                            onClick={() => {
                                if (!newProblem.trim()) return;
                                setActiveProblems(prev => [...prev, newProblem.trim()]);
                                setNewProblem("");
                            }}
                            className="p-1.5 rounded-lg bg-indigo-600 text-white"
                        >
                            <Plus className="h-4 w-4" />
                        </button>
                    </div>
                    <div className="space-y-1.5">
                        {activeProblems.length === 0 ? (
                            <p className="text-slate-400">Sin problemas activos listados.</p>
                        ) : (
                            activeProblems.map((p, i) => (
                                <div key={i} className="px-2.5 py-1.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/30 flex items-center justify-between">
                                    <span className="font-semibold">{typeof p === "string" ? p : p.name}</span>
                                    <button type="button" onClick={() => setActiveProblems(prev => prev.filter((_, idx) => idx !== i))} className="text-slate-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            ))
                        )}
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                        <div>
                            <label className="text-[10px] font-bold text-slate-500 uppercase block mb-1">Grupo Sanguíneo</label>
                            <input type="text" value={bloodType} onChange={e => setBloodType(e.target.value)} placeholder="O+" className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        </div>
                        <div>
                            <label className="text-[10px] font-bold text-slate-500 uppercase block mb-1">Consentimiento</label>
                            <select value={consentStatus} onChange={e => setConsentStatus(e.target.value)} className="w-full px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                                <option value="pendiente">Pendiente</option>
                                <option value="otorgado">Otorgado</option>
                                <option value="revocado">Revocado</option>
                            </select>
                        </div>
                    </div>
                </div>
            </div>

            {/* Medical Background */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {[
                    ["personal", "Antecedentes Personales"],
                    ["family", "Antecedentes Familiares"],
                    ["surgical", "Antecedentes Quirúrgicos / Internaciones"]
                ].map(([key, label]) => (
                    <div key={key} className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800 space-y-2">
                        <label className="font-bold text-slate-500 uppercase text-[11px] block">{label}</label>
                        <textarea
                            rows={3}
                            value={background[key] || ""}
                            onChange={e => setBackground(prev => ({ ...prev, [key]: e.target.value }))}
                            className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                        />
                    </div>
                ))}
            </div>
        </div>
    );
}
