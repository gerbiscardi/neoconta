"use client";
import { useState, useEffect, useCallback, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
    Calendar,
    Clock,
    Plus,
    ChevronLeft,
    ChevronRight,
    MessageCircle,
    RefreshCw,
    Stethoscope,
    Receipt,
    UserCheck,
    X,
    AlertCircle,
    History,
    CalendarClock
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";
import WhatsAppModal from "@/app/components/WhatsAppModal";

const STATUS_META = {
    reservado: { label: "Reservado", cls: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300" },
    confirmado: { label: "Confirmado", cls: "bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300" },
    en_espera: { label: "En espera", cls: "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300" },
    en_atencion: { label: "En atención", cls: "bg-teal-100 text-teal-800 dark:bg-teal-950/60 dark:text-teal-300" },
    atendido: { label: "Atendido", cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300" },
    ausente: { label: "Ausente", cls: "bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300" },
    cancelado: { label: "Cancelado", cls: "bg-slate-100 text-slate-500 line-through dark:bg-slate-900 dark:text-slate-500" }
};

const REMINDER_BADGE = {
    sin_enviar: { label: "Sin recordatorio", cls: "text-slate-400" },
    enlace_generado: { label: "Enlace WhatsApp generado (entrega no verificada)", cls: "text-amber-600 dark:text-amber-400" },
    confirmado_paciente: { label: "Confirmado por paciente", cls: "text-emerald-600 dark:text-emerald-400" },
    fallido: { label: "Fallido", cls: "text-rose-600" }
};

function getWeekBounds(anchorDate) {
    const d = new Date(`${anchorDate}T00:00:00Z`);
    const day = d.getUTCDay();
    const diffToMon = (day + 6) % 7;
    const mon = new Date(d);
    mon.setUTCDate(d.getUTCDate() - diffToMon);
    const days = [];
    for (let i = 0; i < 7; i++) {
        const cur = new Date(mon);
        cur.setUTCDate(mon.getUTCDate() + i);
        days.push(cur.toISOString().split("T")[0]);
    }
    return { dateFrom: days[0], dateTo: days[6], days };
}

function VitacoreTurnosContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [currentUser, setCurrentUser] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const [viewMode, setViewMode] = useState("day"); // "day" | "week"
    const [selectedDate, setSelectedDate] = useState(() => new Date().toISOString().split("T")[0]);
    const [selectedProfessional, setSelectedProfessional] = useState("");
    const [statusFilter, setStatusFilter] = useState("all");

    const [appointments, setAppointments] = useState([]);
    const [patients, setPatients] = useState([]);
    const [professionals, setProfessionals] = useState([]);
    const [services, setServices] = useState([]);
    const [clinicConfig, setClinicConfig] = useState(null);

    // New appointment modal + availability
    const [isCreateOpen, setIsCreateOpen] = useState(false);
    const [availability, setAvailability] = useState(null);
    const [loadingSlots, setLoadingSlots] = useState(false);
    const [formError, setFormError] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [newApp, setNewApp] = useState({
        patientId: "",
        patientName: "",
        patientPhone: "",
        professionalId: "",
        serviceId: "",
        locationId: "sede_principal",
        resourceId: "",
        date: new Date().toISOString().split("T")[0],
        time: "09:00",
        durationMinutes: 30,
        reason: ""
    });

    // Reschedule & History modals
    const [rescheduleTarget, setRescheduleTarget] = useState(null);
    const [rescheduleForm, setRescheduleForm] = useState({ date: "", time: "", durationMinutes: 30, reason: "" });
    const [historyTarget, setHistoryTarget] = useState(null);

    // WhatsApp modal
    const [whatsAppTarget, setWhatsAppTarget] = useState(null);

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role)
            ? u.parentId
            : u.id;
    };

    const loadData = useCallback(async (user, dateStr, mode) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        try {
            setLoading(true);
            setError("");
            const appQuery = mode === "week"
                ? (() => {
                    const { dateFrom, dateTo } = getWeekBounds(dateStr);
                    return `dateFrom=${dateFrom}&dateTo=${dateTo}`;
                })()
                : `date=${dateStr}`;

            const [appRes, patRes, profRes, cfgRes, svcRes] = await Promise.all([
                fetch(`/api/vitacore/appointments?userId=${encodeURIComponent(tenantId)}&${appQuery}`),
                fetch(`/api/vitacore/patients?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/professionals?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/clinic-config?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/services?userId=${encodeURIComponent(tenantId)}`).catch(() => ({ json: async () => ({ services: [] }) }))
            ]);

            const [appData, patData, profData, cfgData, svcData] = await Promise.all([
                appRes.json(),
                patRes.json(),
                profRes.json(),
                cfgRes.json(),
                svcRes.json ? svcRes.json() : { services: [] }
            ]);

            if (!appRes.ok) {
                setError(appData.error || "Error al cargar turnos.");
            } else {
                setAppointments(appData.appointments || []);
            }
            if (patData.success) setPatients(patData.patients || []);
            if (profData.success) setProfessionals(profData.professionals || []);
            if (cfgData.success) setClinicConfig(cfgData.config || null);
            if (svcData?.success) setServices(svcData.services || []);
        } catch {
            setError("Error de conexión al cargar la agenda.");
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
        setCurrentUser(user);
        loadData(user, selectedDate, viewMode);
    }, [router, selectedDate, viewMode, loadData]);

    useEffect(() => {
        if (searchParams?.get("new") === "1") {
            setIsCreateOpen(true);
            const prePatId = searchParams.get("patientId");
            if (prePatId && patients.length > 0) {
                const found = patients.find(p => p.id === prePatId);
                if (found) {
                    setNewApp(prev => ({
                        ...prev,
                        patientId: found.id,
                        patientName: found.name,
                        patientPhone: found.phone || ""
                    }));
                }
            }
        }
    }, [searchParams, patients]);

    // Load live slot availability when date/professional/duration changes in create modal
    useEffect(() => {
        if (!isCreateOpen || !currentUser || !newApp.date) return;
        const tenantId = getTenantId(currentUser);
        if (!tenantId) return;

        let cancelled = false;
        setLoadingSlots(true);
        const qs = new URLSearchParams({
            userId: tenantId,
            mode: "availability",
            date: newApp.date,
            durationMinutes: String(newApp.durationMinutes || 30)
        });
        if (newApp.professionalId) qs.set("professionalId", newApp.professionalId);
        if (newApp.locationId) qs.set("locationId", newApp.locationId);
        if (newApp.resourceId) qs.set("resourceId", newApp.resourceId);

        fetch(`/api/vitacore/schedules?${qs.toString()}`)
            .then(r => r.json())
            .then(d => {
                if (!cancelled && d.success) setAvailability(d.availability);
            })
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setLoadingSlots(false);
            });
        return () => { cancelled = true; };
    }, [isCreateOpen, currentUser, newApp.date, newApp.professionalId, newApp.locationId, newApp.resourceId, newApp.durationMinutes]);

    const tenantId = getTenantId(currentUser);
    const canClinical = ["cliente", "admin", "user", "vitacore-professional"].includes(currentUser?.role);
    const canBilling = ["cliente", "admin", "user", "vitacore-admin", "vitacore-receptionist"].includes(currentUser?.role);

    const shiftDate = (days) => {
        const d = new Date(`${selectedDate}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + days);
        setSelectedDate(d.toISOString().split("T")[0]);
    };

    const handleStatusChange = async (app, nextStatus, openFicha = false) => {
        setError("");
        setNotice("");
        try {
            const res = await fetch("/api/vitacore/appointments", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    appointmentId: app.id,
                    updatedData: { status: nextStatus }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "Transición de estado rechazada.");
                return;
            }
            if (openFicha && app.patientId) {
                router.push(`/dashboard/vitacore/${app.patientId}?appointmentId=${encodeURIComponent(app.id)}`);
                return;
            }
            await loadData(currentUser, selectedDate, viewMode);
        } catch {
            setError("Error de conexión al actualizar estado.");
        }
    };

    const handleCreate = async (e) => {
        e.preventDefault();
        setFormError("");
        if (!newApp.patientName.trim() || !newApp.date || !newApp.time) {
            setFormError("Paciente, fecha y hora son obligatorios.");
            return;
        }
        try {
            setSubmitting(true);
            const prof = professionals.find(p => p.id === newApp.professionalId || p.accountId === newApp.professionalId);
            const loc = (clinicConfig?.locations || []).find(l => l.id === newApp.locationId);
            const resItem = (clinicConfig?.resources || []).find(r => r.id === newApp.resourceId);
            const svc = services.find(s => s.id === newApp.serviceId);

            const res = await fetch("/api/vitacore/appointments", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    appointment: {
                        patientId: newApp.patientId || null,
                        patientName: newApp.patientName.trim(),
                        patientPhone: newApp.patientPhone,
                        professionalId: prof?.accountId || prof?.id || null,
                        professionalName: prof?.nombre || currentUser?.nombre || "Director Clínico",
                        professionalSpecialty: prof?.specialty || svc?.specialty || "medicina_general",
                        serviceId: svc?.id || null,
                        serviceName: svc?.name || "Consulta General",
                        consultationType: svc?.name || "Consulta General",
                        locationId: newApp.locationId || "sede_principal",
                        locationName: loc?.name || "Sede Principal",
                        resourceId: newApp.resourceId || null,
                        resourceName: resItem?.name || null,
                        date: newApp.date,
                        time: newApp.time,
                        durationMinutes: Number(newApp.durationMinutes) || 30,
                        reason: newApp.reason
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setFormError(data.error || "No se pudo agendar el turno.");
                return;
            }
            setIsCreateOpen(false);
            setNotice("Turno agendado correctamente sin solapamientos.");
            setSelectedDate(newApp.date);
            await loadData(currentUser, newApp.date, viewMode);
        } catch {
            setFormError("Error de conexión.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleRescheduleSubmit = async (e) => {
        e.preventDefault();
        if (!rescheduleTarget) return;
        setFormError("");
        try {
            setSubmitting(true);
            const res = await fetch("/api/vitacore/appointments", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    appointmentId: rescheduleTarget.id,
                    action: "reschedule",
                    reason: rescheduleForm.reason || "Reprogramación de turno",
                    updatedData: {
                        date: rescheduleForm.date,
                        time: rescheduleForm.time,
                        durationMinutes: Number(rescheduleForm.durationMinutes) || 30
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setFormError(data.error || "No se pudo reprogramar el turno.");
                return;
            }
            setRescheduleTarget(null);
            setNotice("Turno reprogramado conservando historial completo.");
            await loadData(currentUser, selectedDate, viewMode);
        } catch {
            setFormError("Error de conexión.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleRecordReminderLink = async ({ appointmentData }) => {
        if (!appointmentData?.id || !tenantId) return;
        try {
            const res = await fetch("/api/vitacore/appointments", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    appointmentId: appointmentData.id,
                    action: "record_reminder_link"
                })
            });
            const data = await res.json();
            if (res.ok && data.notice) {
                setNotice(data.notice);
                await loadData(currentUser, selectedDate, viewMode);
            }
        } catch {
            // ignore
        }
    };

    const filtered = appointments.filter(a => {
        if (selectedProfessional && a.professionalId !== selectedProfessional) return false;
        if (statusFilter !== "all" && a.status !== statusFilter) return false;
        return true;
    });

    const waitingQueue = filtered.filter(a => a.status === "en_espera" || a.status === "en_atencion");
    const weekDays = viewMode === "week" ? getWeekBounds(selectedDate).days : [selectedDate];

    return (
        <div className="max-w-7xl mx-auto space-y-6 text-slate-900 dark:text-slate-100">
            <VitacoreHeader
                activeTab="turnos"
                actionButton={
                    <button
                        type="button"
                        onClick={() => {
                            setFormError("");
                            setNewApp(prev => ({ ...prev, date: selectedDate }));
                            setIsCreateOpen(true);
                        }}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-sm cursor-pointer"
                    >
                        <Plus className="h-4 w-4" />
                        <span>Agendar Turno</span>
                    </button>
                }
            />

            {error && (
                <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                </div>
            )}
            {notice && (
                <div className="p-3.5 rounded-xl bg-teal-50 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-800 text-xs font-semibold text-teal-800 dark:text-teal-300 flex items-center justify-between gap-2">
                    <span>{notice}</span>
                    <button type="button" onClick={() => setNotice("")} className="text-teal-600 hover:text-teal-800"><X className="h-3.5 w-3.5" /></button>
                </div>
            )}

            {/* Controls Bar */}
            <div className="bg-white dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex items-center gap-2 flex-wrap">
                    <div className="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold">
                        <button
                            type="button"
                            onClick={() => setViewMode("day")}
                            className={`px-3 py-1 rounded-lg ${viewMode === "day" ? "bg-white dark:bg-slate-800 text-teal-600 shadow-sm" : "text-slate-500"}`}
                        >
                            Vista Diaria
                        </button>
                        <button
                            type="button"
                            onClick={() => setViewMode("week")}
                            className={`px-3 py-1 rounded-lg ${viewMode === "week" ? "bg-white dark:bg-slate-800 text-teal-600 shadow-sm" : "text-slate-500"}`}
                        >
                            Vista Semanal
                        </button>
                    </div>

                    <div className="flex items-center gap-1">
                        <button type="button" onClick={() => shiftDate(viewMode === "week" ? -7 : -1)} className="p-2 rounded-xl border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800">
                            <ChevronLeft className="h-4 w-4" />
                        </button>
                        <input
                            type="date"
                            value={selectedDate}
                            onChange={(e) => setSelectedDate(e.target.value)}
                            className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold"
                        />
                        <button type="button" onClick={() => shiftDate(viewMode === "week" ? 7 : 1)} className="p-2 rounded-xl border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800">
                            <ChevronRight className="h-4 w-4" />
                        </button>
                        <button
                            type="button"
                            onClick={() => setSelectedDate(new Date().toISOString().split("T")[0])}
                            className="px-2.5 py-1.5 text-xs font-bold text-teal-600 hover:underline"
                        >
                            Hoy
                        </button>
                    </div>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <select
                        value={selectedProfessional}
                        onChange={(e) => setSelectedProfessional(e.target.value)}
                        aria-label="Filtrar por profesional"
                        className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold"
                    >
                        <option value="">Todos los profesionales</option>
                        {professionals.filter(p => p.role !== "vitacore-receptionist").map(p => (
                            <option key={p.id} value={p.accountId || p.id}>{p.nombre} ({p.specialty || "General"})</option>
                        ))}
                    </select>

                    <select
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value)}
                        aria-label="Filtrar por estado"
                        className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-semibold"
                    >
                        <option value="all">Todos los estados</option>
                        {Object.entries(STATUS_META).map(([k, v]) => (
                            <option key={k} value={k}>{v.label}</option>
                        ))}
                    </select>

                    <button
                        type="button"
                        onClick={() => loadData(currentUser, selectedDate, viewMode)}
                        className="p-2 rounded-xl border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Refrescar agenda"
                    >
                        <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </div>
            </div>

            {/* Active Waiting Room Banner */}
            {waitingQueue.length > 0 && (
                <div className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50 rounded-2xl p-4 space-y-2.5">
                    <div className="flex items-center justify-between">
                        <h2 className="text-xs font-extrabold uppercase tracking-wider text-amber-800 dark:text-amber-300 flex items-center gap-2">
                            <Clock className="h-4 w-4" />
                            <span>Sala de Espera Activa ({waitingQueue.length})</span>
                        </h2>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                        {waitingQueue.map(a => (
                            <div key={a.id} className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-amber-200/70 dark:border-amber-900/40 flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="text-xs font-bold truncate">{a.patientName}</div>
                                    <div className="text-[11px] text-slate-500">
                                        {a.time} · {a.status === "en_atencion" ? "En atención" : `Esperando ${a.waitMinutes ?? 0} min`}
                                    </div>
                                </div>
                                {canClinical && a.patientId && (
                                    <button
                                        type="button"
                                        onClick={() => handleStatusChange(a, "en_atencion", true)}
                                        className="px-2.5 py-1 rounded-lg bg-teal-600 text-white text-[11px] font-bold shrink-0"
                                    >
                                        {a.status === "en_atencion" ? "Ficha" : "Llamar"}
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* Schedule View (Daily List or Weekly Columns) */}
            {viewMode === "week" ? (
                <div className="grid grid-cols-1 md:grid-cols-7 gap-3">
                    {weekDays.map(dayStr => {
                        const dayApps = filtered.filter(a => a.date === dayStr);
                        return (
                            <div key={dayStr} className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-3 space-y-2">
                                <button
                                    type="button"
                                    onClick={() => { setSelectedDate(dayStr); setViewMode("day"); }}
                                    className="w-full text-left pb-2 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between"
                                >
                                    <span className="text-xs font-extrabold">{dayStr.slice(5)}</span>
                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800">{dayApps.length}</span>
                                </button>
                                <div className="space-y-1.5">
                                    {dayApps.length === 0 ? (
                                        <p className="text-[11px] text-slate-400 py-3 text-center">Libre</p>
                                    ) : (
                                        dayApps.map(app => (
                                            <div key={app.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200/60 dark:border-slate-800 space-y-1">
                                                <div className="flex items-center justify-between text-[11px]">
                                                    <span className="font-mono font-bold">{app.time}</span>
                                                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${STATUS_META[app.status]?.cls || ""}`}>
                                                        {STATUS_META[app.status]?.label || app.status}
                                                    </span>
                                                </div>
                                                <div className="text-xs font-bold truncate">{app.patientName}</div>
                                                <div className="text-[10px] text-slate-500 truncate">{app.professionalName}</div>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            ) : (
                <div className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
                    {loading ? (
                        <div className="py-16 text-center text-xs text-slate-400">Cargando turnos...</div>
                    ) : filtered.length === 0 ? (
                        <div className="py-16 text-center space-y-2">
                            <Calendar className="h-8 w-8 text-slate-300 mx-auto" />
                            <p className="text-sm font-bold text-slate-600 dark:text-slate-300">No hay turnos registrados para {selectedDate}</p>
                            <button
                                type="button"
                                onClick={() => setIsCreateOpen(true)}
                                className="text-xs font-bold text-teal-600 hover:underline"
                            >
                                + Agendar un turno en esta fecha
                            </button>
                        </div>
                    ) : (
                        filtered.map(app => {
                            const badge = STATUS_META[app.status] || STATUS_META.reservado;
                            const rem = REMINDER_BADGE[app.reminderStatus || "sin_enviar"] || REMINDER_BADGE.sin_enviar;
                            return (
                                <div key={app.id} className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                                    <div className="flex items-start gap-3.5 min-w-0">
                                        <div className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-center shrink-0">
                                            <div className="text-sm font-black font-mono">{app.time}</div>
                                            <div className="text-[10px] text-slate-500">{app.durationMinutes || 30} min</div>
                                        </div>
                                        <div className="min-w-0 space-y-1">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span className="text-sm font-extrabold">{app.patientName}</span>
                                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.cls}`}>{badge.label}</span>
                                                {app.rescheduleHistory?.length > 0 && (
                                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
                                                        Reprogramado ({app.rescheduleHistory.length})
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-xs text-slate-500">
                                                {app.serviceName || app.consultationType || "Consulta"} · {app.professionalName || "Profesional"}
                                                {app.locationName ? ` · ${app.locationName}` : ""}
                                                {app.resourceName ? ` · Recurso: ${app.resourceName}` : ""}
                                            </div>
                                            <div className={`text-[11px] font-medium ${rem.cls}`}>
                                                Recordatorio: {rem.label}
                                            </div>
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                                        {app.status === "reservado" && (
                                            <button type="button" onClick={() => handleStatusChange(app, "confirmado")} className="px-2.5 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 text-[11px] font-bold">
                                                Confirmar
                                            </button>
                                        )}
                                        {(app.status === "reservado" || app.status === "confirmado") && (
                                            <button type="button" onClick={() => handleStatusChange(app, "en_espera")} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[11px] font-bold">
                                                <UserCheck className="h-3.5 w-3.5" />
                                                <span>En espera</span>
                                            </button>
                                        )}
                                        {canClinical && ["en_espera", "en_atencion"].includes(app.status) && app.patientId && (
                                            <button type="button" onClick={() => handleStatusChange(app, "en_atencion", true)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-teal-600 text-white text-[11px] font-bold">
                                                <Stethoscope className="h-3.5 w-3.5" />
                                                <span>Atender</span>
                                            </button>
                                        )}
                                        {app.status === "en_atencion" && (
                                            <button type="button" onClick={() => handleStatusChange(app, "atendido")} className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-[11px] font-bold">
                                                Finalizar
                                            </button>
                                        )}
                                        {canBilling && app.patientId && ["en_atencion", "atendido"].includes(app.status) && (
                                            <Link href={`/dashboard/vitacore/administracion?patientId=${encodeURIComponent(app.patientId)}&appointmentId=${encodeURIComponent(app.id)}`} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold">
                                                <Receipt className="h-3.5 w-3.5" />
                                                <span>Cobrar</span>
                                            </Link>
                                        )}
                                        {!["atendido", "cancelado"].includes(app.status) && (
                                            <>
                                                <button
                                                    type="button"
                                                    onClick={() => setWhatsAppTarget(app)}
                                                    className="p-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                                                    title="Generar enlace de recordatorio por WhatsApp"
                                                >
                                                    <MessageCircle className="h-3.5 w-3.5" />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setFormError("");
                                                        setRescheduleTarget(app);
                                                        setRescheduleForm({
                                                            date: app.date,
                                                            time: app.time,
                                                            durationMinutes: app.durationMinutes || 30,
                                                            reason: ""
                                                        });
                                                    }}
                                                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                                                    title="Reprogramar turno"
                                                >
                                                    <CalendarClock className="h-3.5 w-3.5" />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleStatusChange(app, "ausente")}
                                                    className="px-2 py-1 rounded-lg text-[11px] font-bold text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                                                >
                                                    Ausente
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleStatusChange(app, "cancelado")}
                                                    className="px-2 py-1 rounded-lg text-[11px] font-bold text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                                                >
                                                    Cancelar
                                                </button>
                                            </>
                                        )}
                                        <button
                                            type="button"
                                            onClick={() => setHistoryTarget(app)}
                                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-slate-900 dark:hover:text-white"
                                            title="Ver trazabilidad de estados y reprogramaciones"
                                        >
                                            <History className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                </div>
                            );
                        })
                    )}
                </div>
            )}

            {/* Create Appointment Modal */}
            {isCreateOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsCreateOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleCreate} className="relative z-10 w-full max-w-2xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto text-xs">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                            <h3 className="text-base font-extrabold">Agendar Nuevo Turno</h3>
                            <button type="button" onClick={() => setIsCreateOpen(false)}><X className="h-4 w-4" /></button>
                        </div>

                        {formError && (
                            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold">
                                {formError}
                            </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="sm:col-span-2 space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Paciente registrado</label>
                                <select
                                    value={newApp.patientId}
                                    onChange={(e) => {
                                        const found = patients.find(p => p.id === e.target.value);
                                        setNewApp(prev => ({
                                            ...prev,
                                            patientId: e.target.value,
                                            patientName: found ? found.name : prev.patientName,
                                            patientPhone: found ? (found.phone || "") : prev.patientPhone
                                        }));
                                    }}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                >
                                    <option value="">-- Seleccionar paciente o ingresar manualmente --</option>
                                    {patients.map(p => (
                                        <option key={p.id} value={p.id}>{p.name} (DNI {p.dni})</option>
                                    ))}
                                </select>
                            </div>

                            <div className="space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Nombre del paciente *</label>
                                <input
                                    type="text"
                                    required
                                    value={newApp.patientName}
                                    onChange={(e) => setNewApp(prev => ({ ...prev, patientName: e.target.value }))}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                />
                            </div>
                            <div className="space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Teléfono</label>
                                <input
                                    type="text"
                                    value={newApp.patientPhone}
                                    onChange={(e) => setNewApp(prev => ({ ...prev, patientPhone: e.target.value }))}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                />
                            </div>

                            <div className="space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Profesional</label>
                                <select
                                    value={newApp.professionalId}
                                    onChange={(e) => setNewApp(prev => ({ ...prev, professionalId: e.target.value }))}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                >
                                    <option value="">Director Clínico / Sin asignar</option>
                                    {professionals.filter(p => p.role !== "vitacore-receptionist").map(p => (
                                        <option key={p.id} value={p.accountId || p.id}>{p.nombre} ({p.specialty || "General"})</option>
                                    ))}
                                </select>
                            </div>

                            <div className="space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Prestación / Servicio</label>
                                <select
                                    value={newApp.serviceId}
                                    onChange={(e) => {
                                        const svc = services.find(s => s.id === e.target.value);
                                        setNewApp(prev => ({
                                            ...prev,
                                            serviceId: e.target.value,
                                            durationMinutes: svc ? svc.durationMinutes : prev.durationMinutes
                                        }));
                                    }}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                >
                                    <option value="">Consulta General (30 min)</option>
                                    {services.filter(s => s.active !== false).map(s => (
                                        <option key={s.id} value={s.id}>{s.name} ({s.durationMinutes} min · ${s.basePrice})</option>
                                    ))}
                                </select>
                            </div>

                            <div className="space-y-1">
                                <label className="font-bold text-slate-500 uppercase">Fecha *</label>
                                <input
                                    type="date"
                                    required
                                    value={newApp.date}
                                    onChange={(e) => setNewApp(prev => ({ ...prev, date: e.target.value }))}
                                    className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <div className="space-y-1">
                                    <label className="font-bold text-slate-500 uppercase">Hora *</label>
                                    <input
                                        type="time"
                                        required
                                        value={newApp.time}
                                        onChange={(e) => setNewApp(prev => ({ ...prev, time: e.target.value }))}
                                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="font-bold text-slate-500 uppercase">Duración (min)</label>
                                    <input
                                        type="number"
                                        min={10}
                                        max={240}
                                        step={5}
                                        value={newApp.durationMinutes}
                                        onChange={(e) => setNewApp(prev => ({ ...prev, durationMinutes: Number(e.target.value) || 30 }))}
                                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                    />
                                </div>
                            </div>

                            {(clinicConfig?.locations?.length > 0 || clinicConfig?.resources?.length > 0) && (
                                <>
                                    <div className="space-y-1">
                                        <label className="font-bold text-slate-500 uppercase">Sede</label>
                                        <select
                                            value={newApp.locationId}
                                            onChange={(e) => setNewApp(prev => ({ ...prev, locationId: e.target.value }))}
                                            className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                        >
                                            {(clinicConfig?.locations || [{ id: "sede_principal", name: "Sede Principal" }]).map(l => (
                                                <option key={l.id} value={l.id}>{l.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="space-y-1">
                                        <label className="font-bold text-slate-500 uppercase">Consultorio / Recurso compartido</label>
                                        <select
                                            value={newApp.resourceId}
                                            onChange={(e) => setNewApp(prev => ({ ...prev, resourceId: e.target.value }))}
                                            className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                        >
                                            <option value="">Sin recurso específico</option>
                                            {(clinicConfig?.resources || []).map(r => (
                                                <option key={r.id} value={r.id}>{r.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                </>
                            )}
                        </div>

                        {/* Live Availability Picker */}
                        <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2">
                            <div className="flex items-center justify-between">
                                <span className="font-bold text-slate-500 uppercase text-[11px]">Horarios disponibles ({newApp.date})</span>
                                {loadingSlots && <span className="text-[11px] text-teal-600">Calculando...</span>}
                            </div>
                            {availability?.reason ? (
                                <p className="text-rose-600 font-semibold">{availability.reason}</p>
                            ) : (
                                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                                    {(availability?.slots || []).map(slot => (
                                        <button
                                            key={slot.time}
                                            type="button"
                                            disabled={slot.status !== "available"}
                                            onClick={() => setNewApp(prev => ({ ...prev, time: slot.time }))}
                                            className={`px-2.5 py-1 rounded-lg text-[11px] font-mono font-bold border ${
                                                slot.status !== "available"
                                                    ? "bg-slate-100 dark:bg-slate-800 text-slate-400 border-transparent line-through cursor-not-allowed"
                                                    : newApp.time === slot.time
                                                        ? "bg-teal-600 text-white border-teal-600"
                                                        : "bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-700 hover:border-teal-500"
                                            }`}
                                            title={slot.blockReason || "Disponible"}
                                        >
                                            {slot.time}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div className="space-y-1">
                            <label className="font-bold text-slate-500 uppercase">Motivo / Notas de recepción</label>
                            <input
                                type="text"
                                value={newApp.reason}
                                onChange={(e) => setNewApp(prev => ({ ...prev, reason: e.target.value }))}
                                placeholder="Ej. Control periódico, primera consulta..."
                                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                            />
                        </div>

                        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                            <button type="button" onClick={() => setIsCreateOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">
                                Cancelar
                            </button>
                            <button type="submit" disabled={submitting} className="px-5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold disabled:opacity-50">
                                {submitting ? "Guardando..." : "Confirmar Turno"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Reschedule Modal */}
            {rescheduleTarget && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setRescheduleTarget(null)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleRescheduleSubmit} className="relative z-10 w-full max-w-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4 text-xs">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-extrabold">Reprogramar Turno — {rescheduleTarget.patientName}</h3>
                            <button type="button" onClick={() => setRescheduleTarget(null)}><X className="h-4 w-4" /></button>
                        </div>
                        {formError && <div className="p-2.5 rounded-xl bg-rose-50 text-rose-700 font-semibold">{formError}</div>}
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nueva Fecha</label>
                                <input type="date" required value={rescheduleForm.date} onChange={(e) => setRescheduleForm(p => ({ ...p, date: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nueva Hora</label>
                                <input type="time" required value={rescheduleForm.time} onChange={(e) => setRescheduleForm(p => ({ ...p, time: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                        </div>
                        <div>
                            <label className="font-bold text-slate-500 uppercase block mb-1">Motivo de reprogramación</label>
                            <input type="text" value={rescheduleForm.reason} onChange={(e) => setRescheduleForm(p => ({ ...p, reason: e.target.value }))} placeholder="Ej. Solicitud del paciente" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        </div>
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setRescheduleTarget(null)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-xl bg-teal-600 text-white font-bold">Guardar cambio</button>
                        </div>
                    </form>
                </div>
            )}

            {/* Status & Reschedule Audit History Modal */}
            {historyTarget && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setHistoryTarget(null)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <div className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-4 text-xs max-h-[85vh] overflow-y-auto">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                            <h3 className="text-sm font-extrabold">Trazabilidad del Turno — {historyTarget.patientName}</h3>
                            <button type="button" onClick={() => setHistoryTarget(null)}><X className="h-4 w-4" /></button>
                        </div>
                        <div className="space-y-2">
                            <h4 className="font-bold text-slate-500 uppercase text-[11px]">Historial de Estados</h4>
                            {(historyTarget.statusHistory || []).length === 0 ? (
                                <p className="text-slate-400">Sin cambios registrados.</p>
                            ) : (
                                (historyTarget.statusHistory || []).map((ev, i) => (
                                    <div key={i} className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 flex justify-between gap-2">
                                        <div>
                                            <span className="font-bold">{ev.from || "inicio"} → {ev.to}</span>
                                            {ev.reason && <div className="text-[11px] text-slate-500">{ev.reason}</div>}
                                        </div>
                                        <div className="text-right text-[11px] text-slate-500 shrink-0">
                                            <div className="font-semibold">{ev.actorName || ev.actorId}</div>
                                            <div>{new Date(ev.changedAt).toLocaleString("es-AR")}</div>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                        {(historyTarget.rescheduleHistory || []).length > 0 && (
                            <div className="space-y-2">
                                <h4 className="font-bold text-slate-500 uppercase text-[11px]">Reprogramaciones</h4>
                                {historyTarget.rescheduleHistory.map((r, i) => (
                                    <div key={i} className="p-2.5 rounded-xl bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200/70 dark:border-indigo-900/40">
                                        <div className="font-bold">{r.fromDate} {r.fromTime} → {r.toDate} {r.toTime}</div>
                                        <div className="text-[11px] text-slate-500">{r.reason} · {r.actorName} ({new Date(r.rescheduledAt).toLocaleString("es-AR")})</div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            )}

            <WhatsAppModal
                isOpen={Boolean(whatsAppTarget)}
                onClose={() => setWhatsAppTarget(null)}
                patientName={whatsAppTarget?.patientName || ""}
                patientPhone={whatsAppTarget?.patientPhone || ""}
                appointmentData={whatsAppTarget}
                currentUser={currentUser}
                onLinkOpened={handleRecordReminderLink}
            />
        </div>
    );
}

export default function VitacoreTurnosPage() {
    return (
        <Suspense fallback={<div className="p-8 text-center text-xs text-slate-400">Cargando agenda...</div>}>
            <VitacoreTurnosContent />
        </Suspense>
    );
}
