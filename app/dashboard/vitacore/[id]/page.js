"use client";
import React, { useState, useEffect, useCallback, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
    ArrowLeft,
    User,
    Phone,
    Mail,
    ShieldAlert,
    Plus,
    Edit2,
    Lock,
    FilePlus,
    Ban,
    Calendar,
    Receipt,
    Sparkles,
    CheckCircle2,
    AlertCircle,
    X,
    FileText
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";
import ClinicalCorePanel from "@/app/components/vitacore/ClinicalCorePanel";
import DocumentsPanel from "@/app/components/vitacore/DocumentsPanel";
import SpecialtyClinicalForm from "@/app/components/vitacore/SpecialtyClinicalForm";
import SpecialtyDataView from "@/app/components/vitacore/SpecialtyDataView";
import { BUILTIN_SPECIALTIES, getDefaultSpecialtyData } from "@/lib/vitacore/specialties";

function PatientDetailContent({ patientId }) {
    const router = useRouter();
    const searchParams = useSearchParams();
    const activeAppointmentId = searchParams?.get("appointmentId") || "";

    const [currentUser, setCurrentUser] = useState(null);
    const [patient, setPatient] = useState(null);
    const [prescriptions, setPrescriptions] = useState([]);
    const [orders, setOrders] = useState([]);
    const [clinicConfig, setClinicConfig] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const [activeTab, setActiveTab] = useState("evoluciones");
    const [specialtyFilter, setSpecialtyFilter] = useState("all");

    // Edit Patient Modal
    const [isEditOpen, setIsEditOpen] = useState(false);
    const [editForm, setEditForm] = useState({ name: "", dni: "", birthDate: "", phone: "", email: "", obraSocial: "", affiliateNumber: "", address: "" });

    // New/Edit Consultation Modal
    const [isConsOpen, setIsConsOpen] = useState(false);
    const [editingDraftId, setEditingDraftId] = useState(null);
    const [consForm, setConsForm] = useState({
        date: new Date().toISOString().split("T")[0],
        specialty: "medicina_general",
        reason: "",
        observations: "",
        prescription: "",
        clinicalPlan: "",
        followUpDate: "",
        followUpNotes: "",
        status: "cerrada",
        vitals: { ta: "", fc: "", temp: "", spo2: "", weight: "", height: "" },
        specialtyData: getDefaultSpecialtyData("medicina_general"),
        aiAssisted: false,
        aiApproved: false
    });
    const [submitting, setSubmitting] = useState(false);

    // AI Assistant States
    const [aiLoading, setAiLoading] = useState(false);
    const [aiDisclaimer, setAiDisclaimer] = useState("");
    const [aiSummary, setAiSummary] = useState(null);

    // Addendum Modal
    const [addendumTarget, setAddendumTarget] = useState(null);
    const [addendumForm, setAddendumForm] = useState({ type: "aclaracion", text: "" });

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role)
            ? u.parentId
            : u.id;
    };

    const canClinical = ["cliente", "admin", "user", "vitacore-professional"].includes(currentUser?.role);
    const canBilling = ["cliente", "admin", "user", "vitacore-admin", "vitacore-receptionist"].includes(currentUser?.role);

    const loadAll = useCallback(async (user) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        const userCanClinical = ["cliente", "admin", "user", "vitacore-professional"].includes(user.role);
        try {
            setLoading(true);
            setError("");
            const reqs = [
                fetch(`/api/vitacore/patients?userId=${encodeURIComponent(tenantId)}&patientId=${encodeURIComponent(patientId)}&includeArchived=true`),
                fetch(`/api/vitacore/clinic-config?userId=${encodeURIComponent(tenantId)}`)
            ];
            if (userCanClinical) {
                reqs.push(fetch(`/api/vitacore/prescriptions?userId=${encodeURIComponent(tenantId)}&patientId=${encodeURIComponent(patientId)}`));
                reqs.push(fetch(`/api/vitacore/orders?userId=${encodeURIComponent(tenantId)}&patientId=${encodeURIComponent(patientId)}`));
            }

            const responses = await Promise.all(reqs);
            const patData = await responses[0].json();
            const cfgData = await responses[1].json();

            if (!responses[0].ok || !patData.success) {
                setError(patData.error || "Paciente no encontrado.");
                setPatient(null);
            } else {
                const p = patData.patient;
                setPatient(p);
                setEditForm({
                    name: p.name || "",
                    dni: p.dni || "",
                    birthDate: p.birthDate || "",
                    phone: p.phone || "",
                    email: p.email || "",
                    obraSocial: p.obraSocial || "",
                    affiliateNumber: p.affiliateNumber || "",
                    address: p.address || ""
                });
            }
            if (cfgData.success) setClinicConfig(cfgData.config || null);

            if (userCanClinical && responses[2] && responses[3]) {
                const rxData = await responses[2].json();
                const ordData = await responses[3].json();
                if (rxData.success) setPrescriptions(rxData.prescriptions || []);
                if (ordData.success) setOrders(ordData.orders || []);
            }
        } catch {
            setError("Error de conexión al cargar la historia clínica.");
        } finally {
            setLoading(false);
        }
    }, [patientId]);

    useEffect(() => {
        const raw = localStorage.getItem("neoconta_user");
        if (!raw) {
            router.push("/login");
            return;
        }
        const user = JSON.parse(raw);
        setCurrentUser(user);
        loadAll(user);
    }, [router, loadAll]);

    const tenantId = getTenantId(currentUser);
    const enabledSpecs = clinicConfig?.enabledSpecialties?.length
        ? clinicConfig.enabledSpecialties
        : ["medicina_general", "odontologia", "oftalmologia", "kinesiologia"];
    const customTemplates = clinicConfig?.customTemplates || [];

    const specialtyOptions = [
        ...enabledSpecs.filter(id => BUILTIN_SPECIALTIES[id]).map(id => ({
            id,
            name: BUILTIN_SPECIALTIES[id].name,
            version: BUILTIN_SPECIALTIES[id].version
        })),
        ...customTemplates.map(t => ({ id: t.id, name: t.name, version: t.version || "1.0" }))
    ];

    const handleUpdateDemographics = async (e) => {
        e.preventDefault();
        setError("");
        setSubmitting(true);
        try {
            const res = await fetch("/api/vitacore/patients", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    patientId: patient.id,
                    updatedData: editForm
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "Error al actualizar paciente.");
                return;
            }
            setIsEditOpen(false);
            setNotice("Datos del paciente actualizados correctamente.");
            await loadAll(currentUser);
        } finally {
            setSubmitting(false);
        }
    };

    const openNewConsultation = () => {
        const defaultSpec = specialtyOptions[0]?.id || "medicina_general";
        setEditingDraftId(null);
        setAiDisclaimer("");
        setConsForm({
            date: new Date().toISOString().split("T")[0],
            specialty: defaultSpec,
            reason: "",
            observations: "",
            prescription: "",
            clinicalPlan: "",
            followUpDate: "",
            followUpNotes: "",
            status: "cerrada",
            vitals: { ta: "", fc: "", temp: "", spo2: "", weight: "", height: "" },
            specialtyData: getDefaultSpecialtyData(defaultSpec),
            aiAssisted: false,
            aiApproved: false
        });
        setIsConsOpen(true);
    };

    const openEditDraft = (c) => {
        setEditingDraftId(c.id);
        setAiDisclaimer("");
        setConsForm({
            date: String(c.date || "").slice(0, 10) || new Date().toISOString().split("T")[0],
            specialty: c.specialty || "medicina_general",
            reason: c.reason || "",
            observations: c.observations || "",
            prescription: c.prescription || "",
            clinicalPlan: c.clinicalPlan || "",
            followUpDate: c.followUpDate || "",
            followUpNotes: c.followUpNotes || "",
            status: "borrador",
            vitals: c.vitals || { ta: "", fc: "", temp: "", spo2: "", weight: "", height: "" },
            specialtyData: c.specialtyData || getDefaultSpecialtyData(c.specialty || "medicina_general"),
            aiAssisted: Boolean(c.aiAssisted),
            aiApproved: Boolean(c.aiApprovedBy)
        });
        setIsConsOpen(true);
    };

    const handleSaveConsultation = async (targetStatus) => {
        setError("");
        if (!consForm.reason.trim()) {
            setError("El motivo de consulta es obligatorio.");
            return;
        }
        if (consForm.aiAssisted && targetStatus === "cerrada" && !consForm.aiApproved) {
            setError("Debe marcar la revisión y aprobación profesional del contenido asistido por IA antes de cerrar la evolución.");
            return;
        }

        setSubmitting(true);
        try {
            const payload = {
                date: consForm.date,
                appointmentId: activeAppointmentId || null,
                specialty: consForm.specialty,
                reason: consForm.reason,
                observations: consForm.observations,
                prescription: consForm.prescription,
                clinicalPlan: consForm.clinicalPlan,
                followUpDate: consForm.followUpDate || null,
                followUpNotes: consForm.followUpNotes || null,
                vitals: consForm.vitals,
                specialtyData: consForm.specialtyData,
                status: targetStatus,
                aiAssisted: consForm.aiAssisted,
                aiApproved: consForm.aiApproved
            };

            const res = editingDraftId
                ? await fetch("/api/vitacore/consultations", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        userId: tenantId,
                        patientId: patient.id,
                        consultationId: editingDraftId,
                        action: targetStatus === "cerrada" ? "close" : "update",
                        updatedData: payload
                    })
                })
                : await fetch("/api/vitacore/consultations", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        userId: tenantId,
                        patientId: patient.id,
                        consultation: payload
                    })
                });

            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "No se pudo guardar la evolución.");
                return;
            }

            // If we came from an appointment and closed the encounter, transition appointment to atendido (NO auto-invoicing!)
            if (activeAppointmentId && targetStatus === "cerrada") {
                await fetch("/api/vitacore/appointments", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        userId: tenantId,
                        appointmentId: activeAppointmentId,
                        updatedData: { status: "atendido", consultationId: data.consultation?.id }
                    })
                }).catch(() => {});
            }

            setIsConsOpen(false);
            setNotice(
                targetStatus === "cerrada"
                    ? "Evolución clínica firmada y cerrada. El registro original queda protegido de forma inmutable."
                    : "Borrador clínico guardado con versionado automático."
            );
            await loadAll(currentUser);
        } finally {
            setSubmitting(false);
        }
    };

    const handleAddAddendum = async (e) => {
        e.preventDefault();
        if (!addendumTarget || !addendumForm.text.trim()) return;
        setSubmitting(true);
        try {
            const res = await fetch("/api/vitacore/consultations", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    patientId: patient.id,
                    consultationId: addendumTarget.id,
                    action: "add_addendum",
                    addendum: addendumForm
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "No se pudo registrar la adenda.");
                return;
            }
            setAddendumTarget(null);
            setAddendumForm({ type: "aclaracion", text: "" });
            setNotice("Adenda clínica agregada conservando intacta la evolución original.");
            await loadAll(currentUser);
        } finally {
            setSubmitting(false);
        }
    };

    const handleAnnulConsultation = async (c) => {
        const reason = prompt("Motivo de anulación (el registro original se conservará trazado como anulado):");
        if (!reason) return;
        const res = await fetch(
            `/api/vitacore/consultations?userId=${encodeURIComponent(tenantId)}&patientId=${encodeURIComponent(patient.id)}&consultationId=${encodeURIComponent(c.id)}&reason=${encodeURIComponent(reason)}`,
            { method: "DELETE" }
        );
        if (res.ok) {
            setNotice("Evolución marcada como anulada conservando su registro original.");
            await loadAll(currentUser);
        }
    };

    const handleAiSoep = async () => {
        if (!consForm.observations.trim()) {
            setError("Escribí notas clínicas previas antes de solicitar ordenamiento SOEP con IA.");
            return;
        }
        setAiLoading(true);
        setError("");
        try {
            const res = await fetch("/api/vitacore/ai", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    patientId: patient.id,
                    action: "soep",
                    reason: consForm.reason,
                    draftText: consForm.observations
                })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                setError(data.error || "Servicio de IA no disponible.");
                return;
            }
            setConsForm(prev => ({
                ...prev,
                observations: data.data?.formattedSOEP || prev.observations,
                aiAssisted: true,
                aiApproved: false
            }));
            setAiDisclaimer(data.disclaimer || "Borrador asistido por IA: requiere revisión y aprobación profesional.");
        } finally {
            setAiLoading(false);
        }
    };

    const handleAiSummary = async () => {
        setAiLoading(true);
        setError("");
        try {
            const res = await fetch("/api/vitacore/ai", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    patientId: patient.id,
                    action: "summary"
                })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                setError(data.error || "No se pudo generar el resumen asistido.");
                return;
            }
            setAiSummary({ ...data.data, disclaimer: data.disclaimer, minimizedFields: data.minimizedFields });
        } finally {
            setAiLoading(false);
        }
    };

    if (loading) {
        return <div className="p-12 text-center text-xs text-slate-400">Cargando ficha del paciente...</div>;
    }

    if (!patient) {
        return (
            <div className="max-w-4xl mx-auto space-y-4">
                <VitacoreHeader activeTab="pacientes" />
                <div className="p-10 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-center space-y-3">
                    <AlertCircle className="h-8 w-8 text-rose-500 mx-auto" />
                    <p className="text-sm font-bold">{error || "Paciente no encontrado."}</p>
                    <Link href="/dashboard/vitacore/pacientes" className="text-xs font-bold text-teal-600 hover:underline">
                        ← Volver al directorio de pacientes
                    </Link>
                </div>
            </div>
        );
    }

    const consultations = (patient.consultations || []).filter(c =>
        specialtyFilter === "all" ? true : (c.specialty || "medicina_general") === specialtyFilter
    );

    return (
        <div className="max-w-7xl mx-auto space-y-5 text-slate-900 dark:text-slate-100">
            <VitacoreHeader
                activeTab="pacientes"
                actionButton={
                    <Link
                        href="/dashboard/vitacore/pacientes"
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 text-xs font-bold hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                        <ArrowLeft className="h-3.5 w-3.5" />
                        <span>Pacientes</span>
                    </Link>
                }
            />

            {error && (
                <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                </div>
            )}
            {notice && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4" />{notice}</span>
                    <button type="button" onClick={() => setNotice("")}><X className="h-3.5 w-3.5" /></button>
                </div>
            )}

            {/* Unified Patient Header Banner */}
            <div className="bg-white dark:bg-slate-900/70 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-start gap-4">
                    <div className="h-12 w-12 rounded-2xl bg-teal-50 dark:bg-teal-950/40 text-teal-600 dark:text-teal-400 flex items-center justify-center shrink-0">
                        <User className="h-6 w-6" />
                    </div>
                    <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                            <h2 className="text-xl font-black">{patient.name}</h2>
                            <span className="px-2 py-0.5 rounded-lg bg-slate-100 dark:bg-slate-800 font-mono text-xs font-bold">DNI {patient.dni}</span>
                            <span className="px-2 py-0.5 rounded-lg bg-teal-50 dark:bg-teal-950/40 text-teal-700 dark:text-teal-300 text-xs font-bold">
                                {patient.obraSocial || "Particular"} {patient.affiliateNumber ? `· ${patient.affiliateNumber}` : ""}
                            </span>
                        </div>
                        <div className="flex items-center gap-4 text-xs text-slate-500 flex-wrap">
                            {patient.birthDate && <span>Nac: {patient.birthDate}</span>}
                            {patient.phone && <span className="inline-flex items-center gap-1"><Phone className="h-3 w-3" />{patient.phone}</span>}
                            {patient.email && <span className="inline-flex items-center gap-1"><Mail className="h-3 w-3" />{patient.email}</span>}
                        </div>
                        {canClinical && patient.importantDetails && (
                            <div className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-300 text-xs font-bold">
                                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                                <span>{patient.importantDetails}</span>
                            </div>
                        )}
                    </div>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <button
                        type="button"
                        onClick={() => setIsEditOpen(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                        <Edit2 className="h-3.5 w-3.5" />
                        <span>Editar Datos</span>
                    </button>
                    <Link
                        href={`/dashboard/vitacore/turnos?new=1&patientId=${encodeURIComponent(patient.id)}`}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-bold hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                        <Calendar className="h-3.5 w-3.5" />
                        <span>Seguimiento / Turno</span>
                    </Link>
                    {canBilling && (
                        <Link
                            href={`/dashboard/vitacore/administracion?patientId=${encodeURIComponent(patient.id)}${activeAppointmentId ? `&appointmentId=${encodeURIComponent(activeAppointmentId)}` : ""}`}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-xs font-bold hover:bg-indigo-50 dark:hover:bg-indigo-950/30"
                        >
                            <Receipt className="h-3.5 w-3.5" />
                            <span>Cobrar / Facturar</span>
                        </Link>
                    )}
                    {canClinical && (
                        <button
                            type="button"
                            onClick={openNewConsultation}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-sm cursor-pointer"
                        >
                            <Plus className="h-4 w-4" />
                            <span>Nueva Evolución</span>
                        </button>
                    )}
                </div>
            </div>

            {/* Role Gate for Non-Clinical Staff */}
            {!canClinical ? (
                <div className="p-6 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 space-y-2">
                    <div className="font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
                        <Lock className="h-4 w-4 text-teal-600" />
                        <span>Acceso Clínico Restringido por Rol</span>
                    </div>
                    <p>
                        Tu perfil ({currentUser?.role}) está habilitado para gestionar datos demográficos, turnos y/o cobranza administrativa del paciente, sin acceso a evoluciones médicas, alergias ni documentos clínicos privados.
                    </p>
                </div>
            ) : (
                <>
                    {/* Clinical Workspace Sub-Tabs */}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-bold">
                            {[
                                ["evoluciones", `Evoluciones (${(patient.consultations || []).length})`],
                                ["nucleo", "Antecedentes y Alergias"],
                                ["documentos", `Documentos (${prescriptions.length + orders.length})`]
                            ].map(([id, label]) => (
                                <button
                                    key={id}
                                    type="button"
                                    onClick={() => setActiveTab(id)}
                                    className={`px-3.5 py-1.5 rounded-lg transition-colors ${
                                        activeTab === id ? "bg-teal-600 text-white" : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                                    }`}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>

                        {activeTab === "evoluciones" && (
                            <div className="flex items-center gap-2">
                                <select
                                    value={specialtyFilter}
                                    onChange={(e) => setSpecialtyFilter(e.target.value)}
                                    aria-label="Filtrar evoluciones por especialidad"
                                    className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-semibold"
                                >
                                    <option value="all">Todas las especialidades</option>
                                    {Object.values(BUILTIN_SPECIALTIES).map(s => (
                                        <option key={s.id} value={s.id}>{s.name}</option>
                                    ))}
                                    {customTemplates.map(t => (
                                        <option key={t.id} value={t.id}>{t.name}</option>
                                    ))}
                                </select>
                                <button
                                    type="button"
                                    disabled={aiLoading}
                                    onClick={handleAiSummary}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-xs font-bold hover:bg-indigo-50 dark:hover:bg-indigo-950/30 disabled:opacity-50"
                                >
                                    <Sparkles className="h-3.5 w-3.5" />
                                    <span>{aiLoading ? "Generando..." : "Síntesis IA (Minimizada)"}</span>
                                </button>
                            </div>
                        )}
                    </div>

                    {/* AI Summary Panel (Explicitly labeled as AI-assisted & non-diagnostic) */}
                    {aiSummary && (
                        <div className="p-4 rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/50 space-y-2 text-xs">
                            <div className="flex items-center justify-between">
                                <span className="font-extrabold text-indigo-800 dark:text-indigo-300 flex items-center gap-1.5">
                                    <Sparkles className="h-4 w-4" />
                                    <span>Resumen Asistido por IA (requiere validación profesional)</span>
                                </span>
                                <button type="button" onClick={() => setAiSummary(null)}><X className="h-4 w-4" /></button>
                            </div>
                            <p className="text-slate-800 dark:text-slate-200 leading-relaxed">{aiSummary.summary}</p>
                            <p className="text-[11px] text-amber-800 dark:text-amber-300 font-semibold">{aiSummary.disclaimer}</p>
                        </div>
                    )}

                    {/* Tab 1: Chronological Clinical Evolutions */}
                    {activeTab === "evoluciones" && (
                        <div className="space-y-4">
                            {consultations.length === 0 ? (
                                <div className="p-12 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-center space-y-2">
                                    <FileText className="h-8 w-8 text-slate-300 mx-auto" />
                                    <p className="text-sm font-bold text-slate-600 dark:text-slate-300">Sin evoluciones clínicas registradas</p>
                                    <button type="button" onClick={openNewConsultation} className="text-xs font-bold text-teal-600 hover:underline">
                                        + Registrar primera evolución clínica
                                    </button>
                                </div>
                            ) : (
                                consultations.map(c => {
                                    const specLabel = BUILTIN_SPECIALTIES[c.specialty]?.name || customTemplates.find(t => t.id === c.specialty)?.name || c.specialty || "Medicina General";
                                    const isClosed = c.status === "cerrada";
                                    const isAnnulled = c.status === "anulada" || c.isError;
                                    return (
                                        <article
                                            key={c.id}
                                            className={`bg-white dark:bg-slate-900/60 rounded-2xl border p-5 space-y-3 text-xs ${
                                                isAnnulled
                                                    ? "border-rose-200 dark:border-rose-900/40 opacity-70"
                                                    : "border-slate-200/80 dark:border-slate-800"
                                            }`}
                                        >
                                            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                                                <div className="space-y-1">
                                                    <div className="flex items-center gap-2 flex-wrap">
                                                        <span className="font-extrabold text-sm">{c.reason}</span>
                                                        <span className="px-2 py-0.5 rounded-full bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 text-[10px] font-bold">
                                                            {specLabel}
                                                        </span>
                                                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                                            isAnnulled
                                                                ? "bg-rose-100 text-rose-700"
                                                                : isClosed
                                                                    ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                                                                    : "bg-amber-100 text-amber-800"
                                                        }`}>
                                                            {c.status || "cerrada"} · v{c.version || 1}
                                                        </span>
                                                        {c.aiAssisted && (
                                                            <span className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold">
                                                                Asistido por IA {c.aiApprovedBy ? "· Aprobado por profesional" : ""}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="text-[11px] text-slate-500">
                                                        Fecha: <strong>{String(c.date || "").slice(0, 10)}</strong> · Autor: <strong>{c.professionalName || "Profesional"}</strong>
                                                        {c.professionalMatricula ? ` (${c.professionalMatricula})` : ""}
                                                        {c.closedAt ? ` · Cerrada ${new Date(c.closedAt).toLocaleString("es-AR")}` : ""}
                                                    </div>
                                                </div>

                                                {!isAnnulled && (
                                                    <div className="flex items-center gap-1.5">
                                                        {!isClosed ? (
                                                            <button type="button" onClick={() => openEditDraft(c)} className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-bold hover:bg-slate-50 dark:hover:bg-slate-800">
                                                                Continuar borrador
                                                            </button>
                                                        ) : (
                                                            <button type="button" onClick={() => setAddendumTarget(c)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300 font-bold hover:bg-teal-50 dark:hover:bg-teal-950/30">
                                                                <FilePlus className="h-3.5 w-3.5" />
                                                                <span>Agregar Adenda</span>
                                                            </button>
                                                        )}
                                                        <button type="button" onClick={() => handleAnnulConsultation(c)} className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600" title="Anular lógicamente">
                                                            <Ban className="h-3.5 w-3.5" />
                                                        </button>
                                                    </div>
                                                )}
                                            </div>

                                            {/* Vitals strip */}
                                            {c.vitals && Object.values(c.vitals).some(Boolean) && (
                                                <div className="flex flex-wrap gap-3 text-[11px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200/70 dark:border-slate-800">
                                                    {c.vitals.ta && <span>TA: <strong>{c.vitals.ta}</strong></span>}
                                                    {c.vitals.fc && <span>FC: <strong>{c.vitals.fc} lpm</strong></span>}
                                                    {c.vitals.temp && <span>Temp: <strong>{c.vitals.temp} °C</strong></span>}
                                                    {c.vitals.spo2 && <span>SpO2: <strong>{c.vitals.spo2}%</strong></span>}
                                                    {c.vitals.weight && <span>Peso: <strong>{c.vitals.weight} kg</strong></span>}
                                                    {c.vitals.height && <span>Talla: <strong>{c.vitals.height} cm</strong></span>}
                                                </div>
                                            )}

                                            {c.observations && (
                                                <div className="whitespace-pre-wrap text-slate-700 dark:text-slate-200 leading-relaxed">
                                                    {c.observations}
                                                </div>
                                            )}

                                            {/* Specialty-Specific Structured View */}
                                            {c.specialtyData && (
                                                <SpecialtyDataView
                                                    specialty={c.specialty || "medicina_general"}
                                                    data={c.specialtyData}
                                                    schemaVersion={c.specialtySchemaVersion || "1.0"}
                                                />
                                            )}

                                            {(c.prescription || c.clinicalPlan || c.followUpDate) && (
                                                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                                                    {c.prescription && <div><span className="font-bold text-slate-500">Indicaciones:</span> {c.prescription}</div>}
                                                    {c.clinicalPlan && <div><span className="font-bold text-slate-500">Plan:</span> {c.clinicalPlan}</div>}
                                                    {c.followUpDate && <div><span className="font-bold text-teal-600">Seguimiento:</span> {c.followUpDate} {c.followUpNotes ? `(${c.followUpNotes})` : ""}</div>}
                                                </div>
                                            )}

                                            {/* Immutable Addenda */}
                                            {(c.addenda || []).length > 0 && (
                                                <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                                                    <div className="text-[10px] font-extrabold uppercase tracking-wider text-teal-600">Adendas Clínicas Inmutables</div>
                                                    {c.addenda.map(ad => (
                                                        <div key={ad.id} className="p-2.5 rounded-xl bg-teal-50/50 dark:bg-teal-950/20 border border-teal-200/60 dark:border-teal-900/40">
                                                            <div className="flex items-center justify-between text-[10px] text-slate-500 mb-1">
                                                                <span className="font-bold uppercase text-teal-700 dark:text-teal-300">{ad.type}</span>
                                                                <span>{ad.authorName} {ad.authorMatricula ? `(${ad.authorMatricula})` : ""} · {new Date(ad.createdAt).toLocaleString("es-AR")}</span>
                                                            </div>
                                                            <p className="text-slate-800 dark:text-slate-200">{ad.text}</p>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}

                                            {isAnnulled && c.annulledReason && (
                                                <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-[11px] font-semibold">
                                                    Anulada: {c.annulledReason}
                                                </div>
                                            )}
                                        </article>
                                    );
                                })
                            )}
                        </div>
                    )}

                    {activeTab === "nucleo" && (
                        <ClinicalCorePanel
                            patient={patient}
                            tenantId={tenantId}
                            onUpdated={(updatedPat) => setPatient(prev => ({ ...prev, ...updatedPat }))}
                        />
                    )}

                    {activeTab === "documentos" && (
                        <DocumentsPanel
                            patient={patient}
                            tenantId={tenantId}
                            prescriptions={prescriptions}
                            orders={orders}
                            onRefresh={() => loadAll(currentUser)}
                        />
                    )}
                </>
            )}

            {/* Edit Patient Demographics Modal */}
            {isEditOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsEditOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleUpdateDemographics} className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4 text-xs">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                            <h3 className="text-sm font-extrabold">Editar Datos del Paciente</h3>
                            <button type="button" onClick={() => setIsEditOpen(false)}><X className="h-4 w-4" /></button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="sm:col-span-2">
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nombre completo *</label>
                                <input type="text" required value={editForm.name} onChange={e => setEditForm(p => ({ ...p, name: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">DNI *</label>
                                <input type="text" required value={editForm.dni} onChange={e => setEditForm(p => ({ ...p, dni: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Fecha de Nacimiento</label>
                                <input type="date" value={editForm.birthDate} onChange={e => setEditForm(p => ({ ...p, birthDate: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Teléfono</label>
                                <input type="text" value={editForm.phone} onChange={e => setEditForm(p => ({ ...p, phone: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Email</label>
                                <input type="email" value={editForm.email} onChange={e => setEditForm(p => ({ ...p, email: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Obra Social</label>
                                <input type="text" value={editForm.obraSocial} onChange={e => setEditForm(p => ({ ...p, obraSocial: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">N° Afiliado</label>
                                <input type="text" value={editForm.affiliateNumber} onChange={e => setEditForm(p => ({ ...p, affiliateNumber: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <button type="button" onClick={() => setIsEditOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">Guardar Cambios</button>
                        </div>
                    </form>
                </div>
            )}

            {/* Multi-Specialty Consultation Modal */}
            {isConsOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsConsOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <div className="relative z-10 w-full max-w-4xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4 text-xs max-h-[92vh] overflow-y-auto">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                            <div>
                                <h3 className="text-base font-extrabold">{editingDraftId ? "Continuar Borrador Clínico" : "Nueva Evolución Clínica"}</h3>
                                <p className="text-[11px] text-slate-500">Paciente: {patient.name} · Autor verificado por sesión autenticada</p>
                            </div>
                            <button type="button" onClick={() => setIsConsOpen(false)}><X className="h-4 w-4" /></button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Fecha *</label>
                                <input type="date" value={consForm.date} onChange={e => setConsForm(p => ({ ...p, date: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div className="sm:col-span-2">
                                <label className="font-bold text-slate-500 uppercase block mb-1">Especialidad / Plantilla Clínica</label>
                                <select
                                    value={consForm.specialty}
                                    onChange={(e) => {
                                        const nextSpec = e.target.value;
                                        setConsForm(p => ({
                                            ...p,
                                            specialty: nextSpec,
                                            specialtyData: getDefaultSpecialtyData(nextSpec)
                                        }));
                                    }}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold"
                                >
                                    {specialtyOptions.map(s => (
                                        <option key={s.id} value={s.id}>{s.name} (v{s.version})</option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        <div>
                            <label className="font-bold text-slate-500 uppercase block mb-1">Motivo de Consulta *</label>
                            <input type="text" required value={consForm.reason} onChange={e => setConsForm(p => ({ ...p, reason: e.target.value }))} placeholder="Ej. Control periódico, dolor lumbar, evaluación oftalmológica..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-semibold" />
                        </div>

                        {/* Vital Signs */}
                        <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                            {[
                                ["ta", "TA (mmHg)", "120/80"],
                                ["fc", "FC (lpm)", "72"],
                                ["temp", "Temp (°C)", "36.5"],
                                ["spo2", "SpO2 (%)", "98"],
                                ["weight", "Peso (kg)", "70"],
                                ["height", "Talla (cm)", "172"]
                            ].map(([k, lbl, ph]) => (
                                <div key={k}>
                                    <label className="text-[10px] font-bold text-slate-500 block mb-0.5">{lbl}</label>
                                    <input type="text" value={consForm.vitals[k] || ""} onChange={e => setConsForm(p => ({ ...p, vitals: { ...p.vitals, [k]: e.target.value } }))} placeholder={ph} className="w-full px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                </div>
                            ))}
                        </div>

                        {/* Clinical Observations + Optional AI SOEP */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label className="font-bold text-slate-500 uppercase">Evolución / Notas Clínicas</label>
                                <button
                                    type="button"
                                    disabled={aiLoading}
                                    onClick={handleAiSoep}
                                    className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline disabled:opacity-50"
                                >
                                    <Sparkles className="h-3.5 w-3.5" />
                                    <span>{aiLoading ? "Ordenando..." : "Ordenar borrador en SOEP (IA)"}</span>
                                </button>
                            </div>
                            <textarea
                                rows={4}
                                value={consForm.observations}
                                onChange={e => setConsForm(p => ({ ...p, observations: e.target.value }))}
                                placeholder="Hallazgos clínicos, anamnesis, examen físico y evolución..."
                                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                            />
                            {consForm.aiAssisted && (
                                <div className="p-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/20 border border-indigo-200 dark:border-indigo-900/40 space-y-1.5">
                                    <div className="text-[11px] text-indigo-800 dark:text-indigo-300 font-semibold">
                                        {aiDisclaimer || "Contenido asistido por IA. La IA nunca reemplaza el criterio clínico ni garantiza ausencia de alergias o contraindicaciones."}
                                    </div>
                                    <label className="inline-flex items-center gap-2 font-bold cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={consForm.aiApproved}
                                            onChange={e => setConsForm(p => ({ ...p, aiApproved: e.target.checked }))}
                                        />
                                        <span>Revisé y apruebo como profesional el contenido asistido por IA</span>
                                    </label>
                                </div>
                            )}
                        </div>

                        {/* Dynamic Specialty Template Section */}
                        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                            <div className="text-[11px] font-extrabold uppercase tracking-wider text-teal-600 dark:text-teal-400">
                                Datos Estructurados de Especialidad ({specialtyOptions.find(s => s.id === consForm.specialty)?.name || consForm.specialty})
                            </div>
                            <SpecialtyClinicalForm
                                specialty={consForm.specialty}
                                value={consForm.specialtyData}
                                onChange={(nextData) => setConsForm(p => ({ ...p, specialtyData: nextData }))}
                                customTemplates={customTemplates}
                            />
                        </div>

                        {/* Plan & Follow-up */}
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Indicaciones / Conducta</label>
                                <input type="text" value={consForm.prescription} onChange={e => setConsForm(p => ({ ...p, prescription: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Fecha de Seguimiento</label>
                                <input type="date" value={consForm.followUpDate} onChange={e => setConsForm(p => ({ ...p, followUpDate: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nota de Seguimiento</label>
                                <input type="text" value={consForm.followUpNotes} onChange={e => setConsForm(p => ({ ...p, followUpNotes: e.target.value }))} placeholder="Ej. Traer laboratorio" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                            <button type="button" onClick={() => setIsConsOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">
                                Cancelar
                            </button>
                            <button type="button" disabled={submitting} onClick={() => handleSaveConsultation("borrador")} className="px-4 py-2 rounded-xl border border-teal-300 dark:border-teal-800 text-teal-700 dark:text-teal-300 font-bold">
                                Guardar Borrador
                            </button>
                            <button type="button" disabled={submitting} onClick={() => handleSaveConsultation("cerrada")} className="px-5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold">
                                {submitting ? "Guardando..." : "Firmar y Cerrar Evolución"}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Addendum Modal */}
            {addendumTarget && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setAddendumTarget(null)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleAddAddendum} className="relative z-10 w-full max-w-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-3 text-xs">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-extrabold">Registrar Adenda Clínica Inmutable</h3>
                            <button type="button" onClick={() => setAddendumTarget(null)}><X className="h-4 w-4" /></button>
                        </div>
                        <p className="text-[11px] text-slate-500">La evolución cerrada original permanecerá inalterada; esta adenda quedará anexada con fecha y autoría verificada.</p>
                        <select value={addendumForm.type} onChange={e => setAddendumForm(p => ({ ...p, type: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                            <option value="aclaracion">Aclaración</option>
                            <option value="rectificacion">Rectificación</option>
                            <option value="resultado_estudio">Resultado de Estudio</option>
                            <option value="seguimiento">Nota de Seguimiento</option>
                        </select>
                        <textarea required rows={3} value={addendumForm.text} onChange={e => setAddendumForm(p => ({ ...p, text: e.target.value }))} placeholder="Texto de la adenda..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setAddendumTarget(null)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">Guardar Adenda</button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    );
}

export default function PatientDetailPage({ params }) {
    const { id: patientId } = React.use(params);
    return (
        <Suspense fallback={<div className="p-8 text-center text-xs text-slate-400">Cargando historia clínica...</div>}>
            <PatientDetailContent patientId={patientId} />
        </Suspense>
    );
}
