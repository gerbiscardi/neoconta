"use client";
import { useState } from "react";
import { Pill, FlaskConical, Plus, Download, Ban, AlertTriangle, X } from "lucide-react";
import { generatePrescriptionPDF } from "@/app/lib/generatePrescriptionPDF";
import { generateOrderPDF } from "@/app/lib/generateOrderPDF";

export default function DocumentsPanel({
    patient,
    tenantId,
    prescriptions = [],
    orders = [],
    onRefresh
}) {
    const [isRxOpen, setIsRxOpen] = useState(false);
    const [isOrdOpen, setIsOrdOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState("");

    const [rxForm, setRxForm] = useState({
        diagnosis: "",
        observations: "",
        medications: [{ name: "", dosage: "", quantity: "1", instructions: "" }]
    });

    const [ordForm, setOrdForm] = useState({
        category: "Laboratorio / Análisis Clínicos",
        presumptiveDiagnosis: "",
        clinicalSummary: "",
        studies: [{ name: "", loincCode: "", clinicalNotes: "" }]
    });

    const handleCreateRx = async (e) => {
        e.preventDefault();
        setError("");
        setSubmitting(true);
        try {
            const res = await fetch("/api/vitacore/prescriptions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    prescription: {
                        patientId: patient.id,
                        diagnosis: rxForm.diagnosis,
                        observations: rxForm.observations,
                        medications: rxForm.medications
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "No se pudo emitir la indicación.");
                return;
            }
            setIsRxOpen(false);
            setRxForm({ diagnosis: "", observations: "", medications: [{ name: "", dosage: "", quantity: "1", instructions: "" }] });
            if (onRefresh) onRefresh();
        } finally {
            setSubmitting(false);
        }
    };

    const handleCreateOrd = async (e) => {
        e.preventDefault();
        setError("");
        setSubmitting(true);
        try {
            const res = await fetch("/api/vitacore/orders", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    order: {
                        patientId: patient.id,
                        category: ordForm.category,
                        presumptiveDiagnosis: ordForm.presumptiveDiagnosis,
                        clinicalSummary: ordForm.clinicalSummary,
                        studies: ordForm.studies
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "No se pudo emitir la orden.");
                return;
            }
            setIsOrdOpen(false);
            setOrdForm({ category: "Laboratorio / Análisis Clínicos", presumptiveDiagnosis: "", clinicalSummary: "", studies: [{ name: "", loincCode: "", clinicalNotes: "" }] });
            if (onRefresh) onRefresh();
        } finally {
            setSubmitting(false);
        }
    };

    const handleAnnul = async (type, id) => {
        if (!confirm("¿Anular este documento clínico? El registro permanecerá en el historial con estado anulado.")) return;
        const endpoint = type === "rx"
            ? `/api/vitacore/prescriptions?userId=${encodeURIComponent(tenantId)}&prescriptionId=${encodeURIComponent(id)}`
            : `/api/vitacore/orders?userId=${encodeURIComponent(tenantId)}&orderId=${encodeURIComponent(id)}`;
        const res = await fetch(endpoint, { method: "DELETE" });
        if (res.ok && onRefresh) onRefresh();
    };

    return (
        <div className="space-y-5 text-xs">
            {/* Explicit Regulatory Notice */}
            <div className="p-3.5 rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50 flex items-start gap-2.5 text-amber-900 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
                <div>
                    <strong>Alcance Regulatorio de Documentos Internos:</strong> Las indicaciones y órdenes emitidas desde Vitacore son <strong>documentos clínicos internos con trazabilidad del profesional autenticado</strong>. El hash SHA-256, el código QR o la firma digitalizada acreditan integridad interna y <strong>no equivalen automáticamente a una receta electrónica homologada ante el registro oficial (REFEPS / Ley 27.553)</strong> hasta integrar un prestador habilitado.
                </div>
            </div>

            {error && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold">
                    {error}
                </div>
            )}

            <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => { setError(""); setIsRxOpen(true); }} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold">
                    <Plus className="h-4 w-4" />
                    <span>Nueva Indicación / Receta Interna</span>
                </button>
                <button type="button" onClick={() => { setError(""); setIsOrdOpen(true); }} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-bold">
                    <Plus className="h-4 w-4" />
                    <span>Nueva Orden de Estudios</span>
                </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Prescriptions List */}
                <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-4 space-y-3">
                    <h3 className="font-extrabold flex items-center gap-2 text-sm">
                        <Pill className="h-4 w-4 text-teal-600" />
                        <span>Indicaciones y Recetas ({prescriptions.length})</span>
                    </h3>
                    {prescriptions.length === 0 ? (
                        <p className="text-slate-400 py-4 text-center">Sin recetas registradas.</p>
                    ) : (
                        prescriptions.map(rx => (
                            <div key={rx.id} className={`p-3 rounded-xl border ${rx.status === "anulada" ? "opacity-60 border-rose-200 dark:border-rose-900/40" : "border-slate-200 dark:border-slate-800"} space-y-1.5`}>
                                <div className="flex items-center justify-between gap-2">
                                    <span className="font-bold">{rx.date || (rx.issuedAt || "").slice(0, 10)} · {rx.professionalName} {rx.professionalMatricula ? `(${rx.professionalMatricula})` : ""}</span>
                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${rx.status === "anulada" ? "bg-rose-100 text-rose-700" : "bg-teal-100 text-teal-800"}`}>
                                        {rx.status}
                                    </span>
                                </div>
                                <div className="text-[11px] text-slate-600 dark:text-slate-300">
                                    {(rx.medications || []).map((m, i) => (
                                        <div key={i}>• <strong>{m.name}</strong> {m.dosage ? `— ${m.dosage}` : ""} {m.quantity ? `(x${m.quantity})` : ""}</div>
                                    ))}
                                </div>
                                <div className="flex items-center justify-between pt-1 border-t border-slate-100 dark:border-slate-800 text-[10px] text-slate-400">
                                    <span>Documento clínico interno</span>
                                    <div className="flex items-center gap-2">
                                        <button type="button" onClick={() => generatePrescriptionPDF(rx)} className="inline-flex items-center gap-1 text-teal-600 font-bold hover:underline">
                                            <Download className="h-3 w-3" /> PDF
                                        </button>
                                        {rx.status !== "anulada" && (
                                            <button type="button" onClick={() => handleAnnul("rx", rx.id)} className="inline-flex items-center gap-1 text-rose-600 font-bold hover:underline">
                                                <Ban className="h-3 w-3" /> Anular
                                            </button>
                                        )}
                                    </div>
                                </div>
                            </div>
                        ))
                    )}
                </section>

                {/* Medical Orders List */}
                <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-4 space-y-3">
                    <h3 className="font-extrabold flex items-center gap-2 text-sm">
                        <FlaskConical className="h-4 w-4 text-cyan-600" />
                        <span>Órdenes de Estudios ({orders.length})</span>
                    </h3>
                    {orders.length === 0 ? (
                        <p className="text-slate-400 py-4 text-center">Sin órdenes de estudios registradas.</p>
                    ) : (
                        orders.map(ord => (
                            <div key={ord.id} className={`p-3 rounded-xl border ${ord.status === "anulada" ? "opacity-60 border-rose-200 dark:border-rose-900/40" : "border-slate-200 dark:border-slate-800"} space-y-1.5`}>
                                <div className="flex items-center justify-between gap-2">
                                    <span className="font-bold">{ord.date || (ord.issuedAt || "").slice(0, 10)} · {ord.category}</span>
                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${ord.status === "anulada" ? "bg-rose-100 text-rose-700" : "bg-cyan-100 text-cyan-800"}`}>
                                        {ord.status}
                                    </span>
                                </div>
                                <div className="text-[11px] text-slate-600 dark:text-slate-300">
                                    {(ord.studies || []).map((s, i) => (
                                        <div key={i}>• <strong>{s.name}</strong> {s.loincCode ? `[LOINC ${s.loincCode}]` : ""}</div>
                                    ))}
                                </div>
                                <div className="flex items-center justify-between pt-1 border-t border-slate-100 dark:border-slate-800 text-[10px] text-slate-400">
                                    <span>{ord.professionalName} {ord.professionalMatricula ? `(${ord.professionalMatricula})` : ""}</span>
                                    <div className="flex items-center gap-2">
                                        <button type="button" onClick={() => generateOrderPDF(ord)} className="inline-flex items-center gap-1 text-cyan-600 font-bold hover:underline">
                                            <Download className="h-3 w-3" /> PDF
                                        </button>
                                        {ord.status !== "anulada" && (
                                            <button type="button" onClick={() => handleAnnul("ord", ord.id)} className="inline-flex items-center gap-1 text-rose-600 font-bold hover:underline">
                                                <Ban className="h-3 w-3" /> Anular
                                            </button>
                                        )}
                                    </div>
                                </div>
                            </div>
                        ))
                    )}
                </section>
            </div>

            {/* New Prescription Modal */}
            {isRxOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsRxOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleCreateRx} className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                            <h4 className="text-sm font-extrabold">Emitir Indicación / Receta Clínica Interna</h4>
                            <button type="button" onClick={() => setIsRxOpen(false)}><X className="h-4 w-4" /></button>
                        </div>
                        <p className="text-[11px] text-slate-500">Se emitirá automáticamente a nombre del profesional autenticado con su matrícula registrada en el servidor.</p>
                        <input type="text" value={rxForm.diagnosis} onChange={e => setRxForm(p => ({ ...p, diagnosis: e.target.value }))} placeholder="Diagnóstico (CIE-11 opcional)" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="space-y-2">
                            {rxForm.medications.map((m, idx) => (
                                <div key={idx} className="grid grid-cols-12 gap-2">
                                    <input type="text" required placeholder="Medicamento *" value={m.name} onChange={e => { const arr = [...rxForm.medications]; arr[idx].name = e.target.value; setRxForm(p => ({ ...p, medications: arr })); }} className="col-span-5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                    <input type="text" placeholder="Posología" value={m.dosage} onChange={e => { const arr = [...rxForm.medications]; arr[idx].dosage = e.target.value; setRxForm(p => ({ ...p, medications: arr })); }} className="col-span-5 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                    <input type="text" placeholder="Cant." value={m.quantity} onChange={e => { const arr = [...rxForm.medications]; arr[idx].quantity = e.target.value; setRxForm(p => ({ ...p, medications: arr })); }} className="col-span-2 px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                </div>
                            ))}
                            <button type="button" onClick={() => setRxForm(p => ({ ...p, medications: [...p.medications, { name: "", dosage: "", quantity: "1", instructions: "" }] }))} className="text-teal-600 font-bold hover:underline">+ Agregar medicamento</button>
                        </div>
                        <textarea rows={2} value={rxForm.observations} onChange={e => setRxForm(p => ({ ...p, observations: e.target.value }))} placeholder="Indicaciones adicionales..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setIsRxOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">{submitting ? "Emitiendo..." : "Emitir Documento Interno"}</button>
                        </div>
                    </form>
                </div>
            )}

            {/* New Order Modal */}
            {isOrdOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsOrdOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleCreateOrd} className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                            <h4 className="text-sm font-extrabold">Emitir Orden de Estudios</h4>
                            <button type="button" onClick={() => setIsOrdOpen(false)}><X className="h-4 w-4" /></button>
                        </div>
                        <select value={ordForm.category} onChange={e => setOrdForm(p => ({ ...p, category: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                            <option>Laboratorio / Análisis Clínicos</option>
                            <option>Diagnóstico por Imágenes</option>
                            <option>Estudios Cardiológicos</option>
                            <option>Estudios Oftalmológicos</option>
                            <option>Rehabilitación / Kinesiología</option>
                        </select>
                        <input type="text" value={ordForm.presumptiveDiagnosis} onChange={e => setOrdForm(p => ({ ...p, presumptiveDiagnosis: e.target.value }))} placeholder="Diagnóstico presuntivo" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="space-y-2">
                            {ordForm.studies.map((s, idx) => (
                                <div key={idx} className="grid grid-cols-12 gap-2">
                                    <input type="text" required placeholder="Estudio solicitado *" value={s.name} onChange={e => { const arr = [...ordForm.studies]; arr[idx].name = e.target.value; setOrdForm(p => ({ ...p, studies: arr })); }} className="col-span-8 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                    <input type="text" placeholder="LOINC" value={s.loincCode} onChange={e => { const arr = [...ordForm.studies]; arr[idx].loincCode = e.target.value; setOrdForm(p => ({ ...p, loincCode: e.target.value })); }} className="col-span-4 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                </div>
                            ))}
                            <button type="button" onClick={() => setOrdForm(p => ({ ...p, studies: [...p.studies, { name: "", loincCode: "", clinicalNotes: "" }] }))} className="text-cyan-600 font-bold hover:underline">+ Agregar estudio</button>
                        </div>
                        <textarea rows={2} value={ordForm.clinicalSummary} onChange={e => setOrdForm(p => ({ ...p, clinicalSummary: e.target.value }))} placeholder="Resumen clínico / justificación..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setIsOrdOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-xl bg-cyan-600 text-white font-bold">{submitting ? "Emitiendo..." : "Emitir Orden"}</button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    );
}
