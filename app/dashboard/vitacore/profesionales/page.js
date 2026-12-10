"use client";
import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
    Plus,
    Edit2,
    Trash2,
    Users,
    Calendar,
    Sliders,
    ShieldCheck,
    AlertCircle,
    CheckCircle2,
    X,
    Save
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";
import { BUILTIN_SPECIALTIES } from "@/lib/vitacore/specialties";

const DAYS_OF_WEEK = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];

export default function TeamAndConfigPage() {
    const router = useRouter();
    const [currentUser, setCurrentUser] = useState(null);
    const [activeTab, setActiveTab] = useState("equipo"); // equipo | horarios | especialidades | auditoria
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const [members, setMembers] = useState([]);
    const [rules, setRules] = useState([]);
    const [exceptions, setExceptions] = useState([]);
    const [clinicConfig, setClinicConfig] = useState({
        clinicName: "",
        enabledSpecialties: ["medicina_general"],
        customTemplates: [],
        locations: [{ id: "sede_principal", name: "Sede Principal", address: "" }],
        resources: [{ id: "consultorio_1", name: "Consultorio 1", locationId: "sede_principal", type: "consultorio" }],
        defaultSlotDuration: 30,
        allowOverbooking: false,
        regulatoryAdapterStatus: "no_homologado_interno"
    });
    const [auditLogs, setAuditLogs] = useState([]);

    // Member modal
    const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
    const [editingMember, setEditingMember] = useState(null);
    const [memberForm, setMemberForm] = useState({
        nombre: "",
        email: "",
        password: "",
        role: "vitacore-professional",
        specialty: "medicina_general",
        matricula: "",
        matriculaTipo: "MP",
        matriculaJurisdiccion: "",
        matriculaVerified: false,
        canPrescribe: true,
        canOrderStudies: true,
        canSignClinicalNotes: true,
        canCoverOtherProfessionals: false,
        canManageBilling: false
    });

    // Schedule rule / exception forms
    const [newRule, setNewRule] = useState({
        professionalId: "",
        dayOfWeek: 1,
        startTime: "09:00",
        endTime: "17:00",
        slotDurationMinutes: 30,
        locationId: "sede_principal",
        resourceId: ""
    });
    const [newException, setNewException] = useState({
        professionalId: "",
        date: new Date().toISOString().split("T")[0],
        type: "feriado",
        startTime: "",
        endTime: "",
        resourceId: "",
        reason: ""
    });

    // Custom specialty template builder
    const [newTmpl, setNewTmpl] = useState({ name: "", version: "1.0", fieldsText: "motivo_especifico:Motivo específico:text, puntaje:Puntaje clínico:number" });
    const [newResource, setNewResource] = useState({ name: "", locationId: "sede_principal" });

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role) ? u.parentId : u.id;
    };

    const loadAll = useCallback(async (user) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        setLoading(true);
        setError("");
        try {
            const [mRes, sRes, cRes, aRes] = await Promise.all([
                fetch(`/api/vitacore/professionals?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/schedules?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/clinic-config?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/audit?userId=${encodeURIComponent(tenantId)}&limit=50`)
            ]);
            const [mData, sData, cData, aData] = await Promise.all([mRes.json(), sRes.json(), cRes.json(), aRes.json()]);
            if (mData.success) setMembers(mData.professionals || []);
            if (sData.success) {
                setRules(sData.rules || []);
                setExceptions(sData.exceptions || []);
            }
            if (cData.success && cData.config) setClinicConfig(cData.config);
            if (aData.success) setAuditLogs(aData.logs || []);
        } catch {
            setError("Error al cargar la configuración del consultorio.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        const raw = localStorage.getItem("neoconta_user");
        if (!raw) {
            router.push("/login");
            return;
        }
        const user = JSON.parse(raw);
        if (!["cliente", "admin", "user", "vitacore-admin"].includes(user.role)) {
            router.push("/dashboard/vitacore");
            return;
        }
        setCurrentUser(user);
        loadAll(user);
    }, [router, loadAll]);

    const tenantId = getTenantId(currentUser);

    const openAddMember = () => {
        setEditingMember(null);
        setMemberForm({
            nombre: "", email: "", password: "", role: "vitacore-professional", specialty: "medicina_general",
            matricula: "", matriculaTipo: "MP", matriculaJurisdiccion: "", matriculaVerified: false,
            canPrescribe: true, canOrderStudies: true, canSignClinicalNotes: true, canCoverOtherProfessionals: false, canManageBilling: false
        });
        setIsMemberModalOpen(true);
    };

    const openEditMember = (m) => {
        setEditingMember(m);
        setMemberForm({
            nombre: m.nombre || "",
            email: m.email || "",
            password: "",
            role: m.role || "vitacore-professional",
            specialty: m.specialty || "medicina_general",
            matricula: m.matricula || "",
            matriculaTipo: m.matriculaTipo || "MP",
            matriculaJurisdiccion: m.matriculaJurisdiccion || "",
            matriculaVerified: Boolean(m.matriculaVerified),
            canPrescribe: m.canPrescribe !== false,
            canOrderStudies: m.canOrderStudies !== false,
            canSignClinicalNotes: m.canSignClinicalNotes !== false,
            canCoverOtherProfessionals: Boolean(m.canCoverOtherProfessionals),
            canManageBilling: Boolean(m.canManageBilling)
        });
        setIsMemberModalOpen(true);
    };

    const handleSaveMember = async (e) => {
        e.preventDefault();
        setError("");
        const method = editingMember ? "PUT" : "POST";
        const body = editingMember
            ? { userId: tenantId, professionalId: editingMember.id, updatedData: memberForm }
            : { userId: tenantId, professional: memberForm };

        const res = await fetch("/api/vitacore/professionals", {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "Error al guardar miembro del equipo.");
            return;
        }
        setIsMemberModalOpen(false);
        setNotice(editingMember ? "Permisos y perfil actualizados." : "Miembro agregado al equipo con credenciales bcrypt.");
        await loadAll(currentUser);
    };

    const handleDeleteMember = async (id) => {
        if (!confirm("¿Eliminar esta cuenta del equipo? Perderá acceso a Vitacore.")) return;
        const res = await fetch(`/api/vitacore/professionals?userId=${encodeURIComponent(tenantId)}&professionalId=${encodeURIComponent(id)}`, { method: "DELETE" });
        if (res.ok) {
            setNotice("Usuario eliminado.");
            await loadAll(currentUser);
        }
    };

    const handleAddRule = async (e) => {
        e.preventDefault();
        setError("");
        const loc = (clinicConfig.locations || []).find(l => l.id === newRule.locationId);
        const resItem = (clinicConfig.resources || []).find(r => r.id === newRule.resourceId);
        const res = await fetch("/api/vitacore/schedules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: tenantId,
                kind: "rule",
                rule: {
                    ...newRule,
                    locationName: loc?.name || "Sede Principal",
                    resourceName: resItem?.name || null
                }
            })
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "No se pudo guardar la franja horaria.");
            return;
        }
        setNotice("Franja horaria agregada.");
        await loadAll(currentUser);
    };

    const handleAddException = async (e) => {
        e.preventDefault();
        setError("");
        const res = await fetch("/api/vitacore/schedules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: tenantId,
                kind: "exception",
                exception: newException
            })
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "No se pudo guardar la excepción.");
            return;
        }
        setNotice("Excepción/feriado registrado en agenda.");
        await loadAll(currentUser);
    };

    const handleDeleteScheduleItem = async (kind, id) => {
        const res = await fetch(`/api/vitacore/schedules?userId=${encodeURIComponent(tenantId)}&kind=${kind}&id=${encodeURIComponent(id)}`, { method: "DELETE" });
        if (res.ok) await loadAll(currentUser);
    };

    const handleSaveClinicConfig = async (cfgToSave = clinicConfig) => {
        setError("");
        const res = await fetch("/api/vitacore/clinic-config", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: tenantId, config: cfgToSave })
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "Error al guardar configuración.");
            return;
        }
        setClinicConfig(data.config);
        setNotice("Configuración de especialidades, sedes y recursos guardada.");
    };

    const toggleSpecialty = (specId) => {
        const exists = (clinicConfig.enabledSpecialties || []).includes(specId);
        const next = exists
            ? clinicConfig.enabledSpecialties.filter(s => s !== specId)
            : [...(clinicConfig.enabledSpecialties || []), specId];
        if (next.length === 0) return;
        setClinicConfig(prev => ({ ...prev, enabledSpecialties: next }));
    };

    const addCustomTemplate = () => {
        if (!newTmpl.name.trim()) return;
        const fields = newTmpl.fieldsText
            .split(",")
            .map(part => part.trim())
            .filter(Boolean)
            .map(part => {
                const [key, label, type] = part.split(":").map(s => s.trim());
                return { key: key || "campo", label: label || key || "Campo", type: type || "text" };
            });
        const id = newTmpl.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
        const nextTemplates = [...(clinicConfig.customTemplates || []), { id, name: newTmpl.name.trim(), version: newTmpl.version || "1.0", fields }];
        const nextEnabled = Array.from(new Set([...(clinicConfig.enabledSpecialties || []), id]));
        const nextCfg = { ...clinicConfig, customTemplates: nextTemplates, enabledSpecialties: nextEnabled };
        setClinicConfig(nextCfg);
        setNewTmpl({ name: "", version: "1.0", fieldsText: "" });
        handleSaveClinicConfig(nextCfg);
    };

    const addResource = () => {
        if (!newResource.name.trim()) return;
        const id = `res_${Date.now().toString(36)}`;
        const nextCfg = {
            ...clinicConfig,
            resources: [...(clinicConfig.resources || []), { id, name: newResource.name.trim(), locationId: newResource.locationId, type: "consultorio" }]
        };
        setClinicConfig(nextCfg);
        setNewResource({ name: "", locationId: "sede_principal" });
        handleSaveClinicConfig(nextCfg);
    };

    return (
        <div className="max-w-7xl mx-auto space-y-6 text-slate-900 dark:text-slate-100 text-xs">
            <VitacoreHeader
                activeTab="profesionales"
                actionButton={
                    <button type="button" onClick={openAddMember} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold shadow-sm cursor-pointer">
                        <Plus className="h-4 w-4" />
                        <span>Nuevo Integrante</span>
                    </button>
                }
            />

            {error && <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold flex items-center gap-2"><AlertCircle className="h-4 w-4" />{error}</div>}
            {notice && <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between"><span className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4" />{notice}</span><button type="button" onClick={() => setNotice("")}><X className="h-3.5 w-3.5" /></button></div>}

            {/* Sub-Tabs */}
            <div className="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold overflow-x-auto">
                {[
                    ["equipo", "Equipo y Roles", Users],
                    ["horarios", "Horarios y Excepciones", Calendar],
                    ["especialidades", "Especialidades y Sedes", Sliders],
                    ["auditoria", "Auditoría Clínica", ShieldCheck]
                ].map(([id, label, Icon]) => (
                    <button
                        key={id}
                        type="button"
                        onClick={() => setActiveTab(id)}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg whitespace-nowrap ${
                            activeTab === id ? "bg-teal-600 text-white" : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                        }`}
                    >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{label}</span>
                    </button>
                ))}
            </div>

            {loading ? (
                <div className="py-16 text-center text-slate-400">Cargando configuración...</div>
            ) : activeTab === "equipo" ? (
                <div className="space-y-4">
                    <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300">
                        <strong>Separación estricta de roles:</strong> <strong>Profesionales Clínicos</strong> realizan actos médicos según sus atribuciones y matrícula verificada · <strong>Recepción</strong> gestiona pacientes y turnos sin acceso a evoluciones · <strong>Administración</strong> gestiona caja, cobranzas, facturación ARCA y reportes sin acceso a historia clínica privada.
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                        {members.map(m => (
                            <div key={m.id} className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-4 space-y-3">
                                <div className="flex items-start justify-between gap-2">
                                    <div>
                                        <div className="font-extrabold text-sm">{m.nombre}</div>
                                        <div className="text-[11px] text-slate-500">{m.email}</div>
                                    </div>
                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                        m.role === "vitacore-receptionist"
                                            ? "bg-blue-100 text-blue-700"
                                            : m.role === "vitacore-admin"
                                                ? "bg-amber-100 text-amber-800"
                                                : "bg-teal-100 text-teal-800"
                                    }`}>
                                        {m.role === "vitacore-receptionist" ? "Recepción" : m.role === "vitacore-admin" ? "Administración" : "Profesional"}
                                    </span>
                                </div>
                                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 space-y-1 text-[11px]">
                                    <div>Especialidad / Área: <strong>{m.specialty || "General"}</strong></div>
                                    {m.role === "vitacore-professional" && (
                                        <>
                                            <div>Matrícula: <strong>{m.matricula || "No cargada"}</strong> {m.matriculaVerified ? "✓ Verificada" : ""}</div>
                                            <div className="flex flex-wrap gap-1 pt-1">
                                                {m.canSignClinicalNotes && <span className="px-1.5 py-0.5 rounded bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 text-[10px] font-bold">Evoluciones</span>}
                                                {m.canPrescribe && <span className="px-1.5 py-0.5 rounded bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 text-[10px] font-bold">Prescripciones</span>}
                                                {m.canOrderStudies && <span className="px-1.5 py-0.5 rounded bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 text-[10px] font-bold">Órdenes</span>}
                                                {m.canCoverOtherProfessionals && <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold">Suplencias</span>}
                                            </div>
                                        </>
                                    )}
                                </div>
                                <div className="flex justify-end gap-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                                    <button type="button" onClick={() => openEditMember(m)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-teal-600"><Edit2 className="h-3.5 w-3.5" /></button>
                                    <button type="button" onClick={() => handleDeleteMember(m.id)} className="p-1.5 rounded-lg hover:bg-rose-50 text-slate-500 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            ) : activeTab === "horarios" ? (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    {/* Weekly Rules */}
                    <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-4">
                        <h3 className="text-sm font-extrabold">Reglas Horarias por Profesional y Sede</h3>
                        <form onSubmit={handleAddRule} className="grid grid-cols-2 gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                            <select required value={newRule.professionalId} onChange={e => setNewRule(p => ({ ...p, professionalId: e.target.value }))} className="col-span-2 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option value="">Seleccionar profesional *</option>
                                {members.filter(m => m.role === "vitacore-professional").map(m => (
                                    <option key={m.id} value={m.accountId || m.id}>{m.nombre}</option>
                                ))}
                            </select>
                            <select value={newRule.dayOfWeek} onChange={e => setNewRule(p => ({ ...p, dayOfWeek: Number(e.target.value) }))} className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                {DAYS_OF_WEEK.map((d, idx) => <option key={idx} value={idx}>{d}</option>)}
                            </select>
                            <input type="number" min={10} max={180} value={newRule.slotDurationMinutes} onChange={e => setNewRule(p => ({ ...p, slotDurationMinutes: Number(e.target.value) }))} placeholder="Duración min" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <input type="time" value={newRule.startTime} onChange={e => setNewRule(p => ({ ...p, startTime: e.target.value }))} className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <input type="time" value={newRule.endTime} onChange={e => setNewRule(p => ({ ...p, endTime: e.target.value }))} className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <select value={newRule.resourceId} onChange={e => setNewRule(p => ({ ...p, resourceId: e.target.value }))} className="col-span-2 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option value="">Sin recurso compartido fijo</option>
                                {(clinicConfig.resources || []).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                            </select>
                            <button type="submit" className="col-span-2 py-2 rounded-lg bg-teal-600 text-white font-bold">+ Agregar Franja Horaria</button>
                        </form>
                        <div className="space-y-2">
                            {rules.length === 0 ? <p className="text-slate-400">Sin franjas configuradas (se usa ventana por defecto 08:00-20:00).</p> : rules.map(r => (
                                <div key={r.id} className="p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
                                    <div>
                                        <span className="font-bold">{DAYS_OF_WEEK[r.dayOfWeek]} {r.startTime}–{r.endTime}</span> ({r.slotDurationMinutes} min)
                                        <div className="text-[11px] text-slate-500">Prof: {members.find(m => m.id === r.professionalId)?.nombre || r.professionalId} · {r.locationName} {r.resourceName ? `· ${r.resourceName}` : ""}</div>
                                    </div>
                                    <button type="button" onClick={() => handleDeleteScheduleItem("rule", r.id)} className="text-slate-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            ))}
                        </div>
                    </section>

                    {/* Exceptions / Holidays */}
                    <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-4">
                        <h3 className="text-sm font-extrabold">Feriados, Ausencias y Cambios de Horario</h3>
                        <form onSubmit={handleAddException} className="grid grid-cols-2 gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                            <input type="date" required value={newException.date} onChange={e => setNewException(p => ({ ...p, date: e.target.value }))} className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <select value={newException.type} onChange={e => setNewException(p => ({ ...p, type: e.target.value }))} className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option value="feriado">Feriado / Cierre consultorio</option>
                                <option value="ausencia">Ausencia profesional</option>
                                <option value="cambio_horario">Cambio de horario</option>
                                <option value="bloqueo_recurso">Bloqueo de recurso</option>
                            </select>
                            <select value={newException.professionalId} onChange={e => setNewException(p => ({ ...p, professionalId: e.target.value }))} className="col-span-2 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option value="">Aplica a todo el consultorio</option>
                                {members.filter(m => m.role === "vitacore-professional").map(m => (
                                    <option key={m.id} value={m.accountId || m.id}>{m.nombre}</option>
                                ))}
                            </select>
                            <input type="time" value={newException.startTime} onChange={e => setNewException(p => ({ ...p, startTime: e.target.value }))} placeholder="Desde (opcional)" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <input type="time" value={newException.endTime} onChange={e => setNewException(p => ({ ...p, endTime: e.target.value }))} placeholder="Hasta (opcional)" className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <input type="text" value={newException.reason} onChange={e => setNewException(p => ({ ...p, reason: e.target.value }))} placeholder="Motivo (ej. Feriado nacional, congreso médico...)" className="col-span-2 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <button type="submit" className="col-span-2 py-2 rounded-lg bg-slate-800 dark:bg-teal-600 text-white font-bold">+ Registrar Excepción</button>
                        </form>
                        <div className="space-y-2">
                            {exceptions.length === 0 ? <p className="text-slate-400">Sin excepciones cargadas.</p> : exceptions.map(ex => (
                                <div key={ex.id} className="p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
                                    <div>
                                        <span className="font-bold">{ex.date}</span> · <span className="uppercase text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">{ex.type}</span>
                                        <div className="text-[11px] text-slate-500">{ex.reason || "Sin detalle"} {ex.startTime ? `(${ex.startTime}-${ex.endTime})` : ""}</div>
                                    </div>
                                    <button type="button" onClick={() => handleDeleteScheduleItem("exception", ex.id)} className="text-slate-400 hover:text-rose-600"><Trash2 className="h-3.5 w-3.5" /></button>
                                </div>
                            ))}
                        </div>
                    </section>
                </div>
            ) : activeTab === "especialidades" ? (
                <div className="space-y-5">
                    <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-4">
                        <div className="flex items-center justify-between">
                            <div>
                                <h3 className="text-sm font-extrabold">Especialidades Habilitadas en el Consultorio</h3>
                                <p className="text-[11px] text-slate-500">Las plantillas clínicas habilitadas estarán disponibles en cada historia clínica sin mezclar datos entre especialidades.</p>
                            </div>
                            <button type="button" onClick={() => handleSaveClinicConfig(clinicConfig)} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">
                                <Save className="h-3.5 w-3.5" />
                                <span>Guardar Configuración</span>
                            </button>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                            {Object.values(BUILTIN_SPECIALTIES).map(spec => {
                                const enabled = (clinicConfig.enabledSpecialties || []).includes(spec.id);
                                return (
                                    <label key={spec.id} className={`p-3.5 rounded-xl border cursor-pointer flex items-start gap-3 ${enabled ? "border-teal-500 bg-teal-50/40 dark:bg-teal-950/20" : "border-slate-200 dark:border-slate-800"}`}>
                                        <input type="checkbox" checked={enabled} onChange={() => toggleSpecialty(spec.id)} className="mt-1" />
                                        <div>
                                            <div className="font-extrabold">{spec.name} <span className="text-[10px] font-mono text-slate-400">v{spec.version}</span></div>
                                            <div className="text-[11px] text-slate-500">{spec.description}</div>
                                        </div>
                                    </label>
                                );
                            })}
                        </div>
                    </section>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                        {/* Extensible Custom Specialty Templates */}
                        <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-3">
                            <h3 className="text-sm font-extrabold">Nueva Especialidad Versionada (Configurable)</h3>
                            <input type="text" value={newTmpl.name} onChange={e => setNewTmpl(p => ({ ...p, name: e.target.value }))} placeholder="Ej. Nutrición Clínica, Dermatología..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                            <input type="text" value={newTmpl.fieldsText} onChange={e => setNewTmpl(p => ({ ...p, fieldsText: e.target.value }))} placeholder="Campos: clave:Etiqueta:tipo (text|number|textarea|checkbox)" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                            <button type="button" onClick={addCustomTemplate} className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-teal-600 text-white font-bold">+ Crear Plantilla Versionada</button>
                            {(clinicConfig.customTemplates || []).length > 0 && (
                                <div className="space-y-1.5 pt-2">
                                    {clinicConfig.customTemplates.map(t => (
                                        <div key={t.id} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex justify-between">
                                            <span><strong>{t.name}</strong> (v{t.version}) · {(t.fields || []).length} campos</span>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </section>

                        {/* Shared Resources & Regulatory Adapter */}
                        <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-3">
                            <h3 className="text-sm font-extrabold">Consultorios y Recursos Compartidos</h3>
                            <div className="flex gap-2">
                                <input type="text" value={newResource.name} onChange={e => setNewResource(p => ({ ...p, name: e.target.value }))} placeholder="Ej. Sillón 2, Box Kinesiología, Equipo OCT..." className="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                                <button type="button" onClick={addResource} className="px-3.5 py-2 rounded-xl bg-teal-600 text-white font-bold">Agregar</button>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                {(clinicConfig.resources || []).map(r => (
                                    <span key={r.id} className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 font-semibold">{r.name}</span>
                                ))}
                            </div>
                            <div className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50 text-[11px] text-amber-900 dark:text-amber-200">
                                <strong>Estado Receta Electrónica Oficial (Ley 27.553 / REFEPS):</strong>{" "}
                                <span className="font-mono font-bold">interno_no_homologado</span>. Los documentos actuales son internos del consultorio hasta configurar un integrador oficial homologado.
                            </div>
                        </section>
                    </div>
                </div>
            ) : (
                <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-100 dark:border-slate-800 font-extrabold text-sm">
                        Registro Inmutable de Auditoría Clínica y Operativa (Últimos {auditLogs.length} eventos)
                    </div>
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                        {auditLogs.length === 0 ? (
                            <p className="p-8 text-center text-slate-400">Sin eventos registrados aún.</p>
                        ) : (
                            auditLogs.map(log => (
                                <div key={log.id} className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                    <div>
                                        <span className="font-mono font-bold text-teal-600 dark:text-teal-400">{log.action}</span>
                                        <span className="ml-2 text-slate-500">({log.entityType}: {log.entityId})</span>
                                    </div>
                                    <div className="text-[11px] text-slate-500">
                                        {log.actorName || log.actorId} [{log.actorRole}] · {new Date(log.createdAt).toLocaleString("es-AR")}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </section>
            )}

            {/* Add / Edit Team Member Modal */}
            {isMemberModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsMemberModalOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleSaveMember} className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-3.5 max-h-[90vh] overflow-y-auto">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                            <h3 className="text-sm font-extrabold">{editingMember ? "Editar Integrante y Permisos" : "Nuevo Integrante del Equipo"}</h3>
                            <button type="button" onClick={() => setIsMemberModalOpen(false)}><X className="h-4 w-4" /></button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="sm:col-span-2">
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nombre y Apellido *</label>
                                <input type="text" required value={memberForm.nombre} onChange={e => setMemberForm(p => ({ ...p, nombre: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Email de acceso *</label>
                                <input type="email" required value={memberForm.email} onChange={e => setMemberForm(p => ({ ...p, email: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Contraseña {editingMember ? "(opcional)" : "*"}</label>
                                <input type="password" required={!editingMember} minLength={6} value={memberForm.password} onChange={e => setMemberForm(p => ({ ...p, password: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div className="sm:col-span-2">
                                <label className="font-bold text-slate-500 uppercase block mb-1">Rol Funcional *</label>
                                <select value={memberForm.role} onChange={e => setMemberForm(p => ({ ...p, role: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold">
                                    <option value="vitacore-professional">Profesional Clínico (Atención, evoluciones y documentos)</option>
                                    <option value="vitacore-receptionist">Recepción / Secretaría (Pacientes y agenda, sin historia clínica)</option>
                                    <option value="vitacore-admin">Administración / Caja (Cobros, facturación ARCA y reportes, sin clínica)</option>
                                </select>
                            </div>
                            {memberForm.role === "vitacore-professional" && (
                                <>
                                    <div>
                                        <label className="font-bold text-slate-500 uppercase block mb-1">Especialidad</label>
                                        <select value={memberForm.specialty} onChange={e => setMemberForm(p => ({ ...p, specialty: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                            {Object.values(BUILTIN_SPECIALTIES).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                                            {(clinicConfig.customTemplates || []).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="font-bold text-slate-500 uppercase block mb-1">Matrícula Profesional</label>
                                        <input type="text" value={memberForm.matricula} onChange={e => setMemberForm(p => ({ ...p, matricula: e.target.value }))} placeholder="Ej. MN-123456" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                    </div>
                                    <div className="sm:col-span-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2">
                                        <span className="font-bold text-slate-500 uppercase text-[10px] block">Atribuciones Clínicas Efectivas</span>
                                        <div className="flex flex-wrap gap-4">
                                            <label className="inline-flex items-center gap-1.5 font-semibold"><input type="checkbox" checked={memberForm.canSignClinicalNotes} onChange={e => setMemberForm(p => ({ ...p, canSignClinicalNotes: e.target.checked }))} /> Firmar evoluciones</label>
                                            <label className="inline-flex items-center gap-1.5 font-semibold"><input type="checkbox" checked={memberForm.canPrescribe} onChange={e => setMemberForm(p => ({ ...p, canPrescribe: e.target.checked }))} /> Emitir indicaciones/recetas</label>
                                            <label className="inline-flex items-center gap-1.5 font-semibold"><input type="checkbox" checked={memberForm.canOrderStudies} onChange={e => setMemberForm(p => ({ ...p, canOrderStudies: e.target.checked }))} /> Emitir órdenes</label>
                                            <label className="inline-flex items-center gap-1.5 font-semibold"><input type="checkbox" checked={memberForm.canCoverOtherProfessionals} onChange={e => setMemberForm(p => ({ ...p, canCoverOtherProfessionals: e.target.checked }))} /> Habilitar suplencias clínicas auditables</label>
                                            <label className="inline-flex items-center gap-1.5 font-semibold"><input type="checkbox" checked={memberForm.matriculaVerified} onChange={e => setMemberForm(p => ({ ...p, matriculaVerified: e.target.checked }))} /> Matrícula verificada</label>
                                        </div>
                                    </div>
                                </>
                            )}
                        </div>
                        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                            <button type="button" onClick={() => setIsMemberModalOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" className="px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">Guardar</button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    );
}
