"use client";
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
    Calendar,
    Clock,
    Users,
    CheckCircle2,
    AlertCircle,
    Plus,
    ArrowRight,
    Stethoscope,
    Receipt,
    UserCheck,
    RefreshCw,
    Play
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";

const STATUS_BADGE = {
    reservado: { label: "Reservado", cls: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300" },
    confirmado: { label: "Confirmado", cls: "bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300" },
    en_espera: { label: "En espera", cls: "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300" },
    en_atencion: { label: "En atención", cls: "bg-teal-100 text-teal-800 dark:bg-teal-950/60 dark:text-teal-300" },
    atendido: { label: "Atendido", cls: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300" },
    ausente: { label: "Ausente", cls: "bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300" },
    cancelado: { label: "Cancelado", cls: "bg-slate-100 text-slate-500 line-through dark:bg-slate-900 dark:text-slate-500" }
};

export default function VitacoreOverviewPage() {
    const router = useRouter();
    const [currentUser, setCurrentUser] = useState(null);
    const [overview, setOverview] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [selectedDate, setSelectedDate] = useState(() => new Date().toISOString().split("T")[0]);
    const [busyId, setBusyId] = useState(null);

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role)
            ? u.parentId
            : u.id;
    };

    const loadOverview = useCallback(async (user, dateStr) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        try {
            setLoading(true);
            setError("");
            const res = await fetch(`/api/vitacore/overview?userId=${encodeURIComponent(tenantId)}&date=${encodeURIComponent(dateStr)}`);
            const data = await res.json();
            if (!res.ok || !data.success) {
                setError(data.error || "No se pudo cargar el inicio del consultorio.");
                setOverview(null);
            } else {
                setOverview(data);
            }
        } catch {
            setError("Error de conexión al cargar la vista operativa.");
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
        loadOverview(user, selectedDate);
    }, [router, selectedDate, loadOverview]);

    const handleTransition = async (appointmentId, nextStatus, openPatientId = null) => {
        const tenantId = getTenantId(currentUser);
        if (!tenantId) return;
        try {
            setBusyId(appointmentId);
            const res = await fetch("/api/vitacore/appointments", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    appointmentId,
                    updatedData: { status: nextStatus }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || "Transición no permitida.");
            } else if (openPatientId && nextStatus === "en_atencion") {
                router.push(`/dashboard/vitacore/${openPatientId}?appointmentId=${encodeURIComponent(appointmentId)}`);
                return;
            } else {
                await loadOverview(currentUser, selectedDate);
            }
        } catch {
            setError("Error de conexión al actualizar estado.");
        } finally {
            setBusyId(null);
        }
    };

    const canClinical = overview?.capabilities?.canViewClinical;
    const canBilling = overview?.capabilities?.canManageBilling;
    const metrics = overview?.metrics || {};
    const waitingRoom = overview?.waitingRoom || [];
    const todayApps = overview?.todayAppointments || [];
    const followUps = overview?.upcomingFollowUps || [];

    return (
        <div className="max-w-7xl mx-auto space-y-6 text-slate-900 dark:text-slate-100">
            <VitacoreHeader
                activeTab="inicio"
                actionButton={
                    <div className="flex items-center gap-2">
                        <Link
                            href="/dashboard/vitacore/pacientes?new=1"
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors"
                        >
                            <Plus className="h-3.5 w-3.5" />
                            <span>Paciente</span>
                        </Link>
                        <Link
                            href="/dashboard/vitacore/turnos?new=1"
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-sm transition-colors"
                        >
                            <Calendar className="h-3.5 w-3.5" />
                            <span>Nuevo Turno</span>
                        </Link>
                    </div>
                }
            />

            {error && (
                <div className="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex items-center gap-3 text-xs font-semibold text-rose-700 dark:text-rose-300">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                </div>
            )}

            {/* Date bar + Workflow Guide */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                <div className="flex items-center gap-3">
                    <label htmlFor="overview-date" className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Jornada
                    </label>
                    <input
                        id="overview-date"
                        type="date"
                        value={selectedDate}
                        onChange={(e) => setSelectedDate(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold"
                    />
                    <button
                        type="button"
                        onClick={() => setSelectedDate(new Date().toISOString().split("T")[0])}
                        className="text-xs font-bold text-teal-600 dark:text-teal-400 hover:underline"
                    >
                        Hoy
                    </button>
                </div>

                <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 overflow-x-auto">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">Flujo:</span>
                    <span>Paciente</span><span>→</span>
                    <span>Turno</span><span>→</span>
                    <span>Sala de espera</span><span>→</span>
                    <span>Atención clínica</span><span>→</span>
                    <span>Cobro / ARCA</span><span>→</span>
                    <span>Seguimiento</span>
                    <button
                        type="button"
                        onClick={() => loadOverview(currentUser, selectedDate)}
                        className="ml-2 p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Actualizar jornada"
                    >
                        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </div>
            </div>

            {/* 4 Clean Operational KPIs */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-500 uppercase">
                        <span>Turnos del día</span>
                        <Calendar className="h-4 w-4 text-teal-500" />
                    </div>
                    <div className="mt-2 text-2xl font-black">{loading ? "—" : (metrics.todayTotal ?? 0)}</div>
                    <div className="mt-1 text-[11px] text-slate-500">
                        {metrics.todayConfirmed ?? 0} confirmados · {metrics.todayAbsent ?? 0} ausentes
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-500 uppercase">
                        <span>Sala de espera</span>
                        <Clock className="h-4 w-4 text-amber-500" />
                    </div>
                    <div className="mt-2 text-2xl font-black text-amber-600 dark:text-amber-400">
                        {loading ? "—" : (metrics.todayWaiting ?? 0)}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500">
                        {metrics.todayInCare ?? 0} en atención ahora
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-500 uppercase">
                        <span>Atendidos hoy</span>
                        <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                    </div>
                    <div className="mt-2 text-2xl font-black text-emerald-600 dark:text-emerald-400">
                        {loading ? "—" : (metrics.todayAttended ?? 0)}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500">
                        {canClinical ? `${metrics.todayConsultationsCount ?? 0} evoluciones hoy` : "Ciclo operativo"}
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-500 uppercase">
                        <span>{canBilling ? "Saldos pendientes" : "Pacientes activos"}</span>
                        {canBilling ? <Receipt className="h-4 w-4 text-indigo-500" /> : <Users className="h-4 w-4 text-cyan-500" />}
                    </div>
                    <div className="mt-2 text-2xl font-black">
                        {loading ? "—" : (canBilling ? (metrics.pendingBillingCount ?? 0) : (metrics.activePatientsCount ?? 0))}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500">
                        {metrics.activePatientsCount ?? 0} pacientes en fichero
                    </div>
                </div>
            </div>

            {/* Main 2-Column Workspace: Waiting Room + Today's Schedule */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                {/* Waiting Room Column */}
                <section className="lg:col-span-1 bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-hidden flex flex-col">
                    <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                        <div>
                            <h2 className="text-sm font-extrabold">Sala de Espera</h2>
                            <p className="text-[11px] text-slate-500">Pacientes presentes ordenados por llegada</p>
                        </div>
                        <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                            {waitingRoom.length}
                        </span>
                    </div>

                    <div className="p-4 space-y-3 flex-1">
                        {waitingRoom.length === 0 ? (
                            <div className="py-10 text-center text-xs text-slate-400">
                                No hay pacientes aguardando en sala en este momento.
                            </div>
                        ) : (
                            waitingRoom.map((item) => (
                                <div
                                    key={item.id}
                                    className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 space-y-2.5"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div>
                                            <div className="text-xs font-extrabold">{item.patientName}</div>
                                            <div className="text-[11px] text-slate-500">
                                                Turno {item.time} · {item.professionalName}
                                            </div>
                                        </div>
                                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${STATUS_BADGE[item.status]?.cls || ""}`}>
                                            {STATUS_BADGE[item.status]?.label || item.status}
                                        </span>
                                    </div>
                                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                                        <span>Espera: {item.waitMinutes} min</span>
                                        {canClinical && item.status === "en_espera" && (
                                            <button
                                                type="button"
                                                disabled={busyId === item.id}
                                                onClick={() => handleTransition(item.id, "en_atencion", item.patientId)}
                                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-bold text-[11px]"
                                            >
                                                <Play className="h-3 w-3" />
                                                <span>Iniciar atención</span>
                                            </button>
                                        )}
                                        {canClinical && item.status === "en_atencion" && item.patientId && (
                                            <Link
                                                href={`/dashboard/vitacore/${item.patientId}?appointmentId=${encodeURIComponent(item.id)}`}
                                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-teal-600 text-white font-bold text-[11px]"
                                            >
                                                <Stethoscope className="h-3 w-3" />
                                                <span>Abrir ficha</span>
                                            </Link>
                                        )}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </section>

                {/* Today's Agenda List */}
                <section className="lg:col-span-2 bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-hidden">
                    <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                        <div>
                            <h2 className="text-sm font-extrabold">Agenda de la Jornada ({selectedDate})</h2>
                            <p className="text-[11px] text-slate-500">Acciones directas del flujo de atención</p>
                        </div>
                        <Link
                            href="/dashboard/vitacore/turnos"
                            className="inline-flex items-center gap-1 text-xs font-bold text-teal-600 dark:text-teal-400 hover:underline"
                        >
                            <span>Ver agenda completa</span>
                            <ArrowRight className="h-3.5 w-3.5" />
                        </Link>
                    </div>

                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                        {todayApps.length === 0 ? (
                            <div className="py-12 text-center text-xs text-slate-400">
                                Sin turnos programados para esta fecha.{" "}
                                <Link href="/dashboard/vitacore/turnos?new=1" className="text-teal-600 font-bold hover:underline">
                                    Agendar primer turno
                                </Link>
                            </div>
                        ) : (
                            todayApps.map((app) => {
                                const badge = STATUS_BADGE[app.status] || STATUS_BADGE.reservado;
                                return (
                                    <div
                                        key={app.id}
                                        className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/70 dark:hover:bg-slate-800/30 transition-colors"
                                    >
                                        <div className="flex items-start gap-3.5 min-w-0">
                                            <div className="px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-black font-mono shrink-0">
                                                {app.time}
                                            </div>
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="text-sm font-bold truncate">{app.patientName}</span>
                                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.cls}`}>
                                                        {badge.label}
                                                    </span>
                                                </div>
                                                <div className="text-xs text-slate-500 truncate">
                                                    {app.serviceName || app.consultationType || "Consulta"} · {app.professionalName || "Profesional"}
                                                    {app.locationName ? ` · ${app.locationName}` : ""}
                                                </div>
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                                            {app.status === "reservado" && (
                                                <button
                                                    type="button"
                                                    disabled={busyId === app.id}
                                                    onClick={() => handleTransition(app.id, "confirmado")}
                                                    className="px-2.5 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 text-[11px] font-bold hover:bg-blue-50 dark:hover:bg-blue-950/40"
                                                >
                                                    Confirmar
                                                </button>
                                            )}
                                            {(app.status === "reservado" || app.status === "confirmado") && (
                                                <button
                                                    type="button"
                                                    disabled={busyId === app.id}
                                                    onClick={() => handleTransition(app.id, "en_espera")}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[11px] font-bold hover:bg-amber-200/70"
                                                >
                                                    <UserCheck className="h-3.5 w-3.5" />
                                                    <span>Llegó</span>
                                                </button>
                                            )}
                                            {canClinical && (app.status === "en_espera" || app.status === "en_atencion") && app.patientId && (
                                                <button
                                                    type="button"
                                                    disabled={busyId === app.id}
                                                    onClick={() => handleTransition(app.id, "en_atencion", app.patientId)}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-[11px] font-bold"
                                                >
                                                    <Stethoscope className="h-3.5 w-3.5" />
                                                    <span>Atender</span>
                                                </button>
                                            )}
                                            {canBilling && app.patientId && (app.status === "atendido" || app.status === "en_atencion") && (
                                                <Link
                                                    href={`/dashboard/vitacore/administracion?patientId=${encodeURIComponent(app.patientId)}&appointmentId=${encodeURIComponent(app.id)}`}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold hover:bg-indigo-50 dark:hover:bg-indigo-950/40"
                                                >
                                                    <Receipt className="h-3.5 w-3.5" />
                                                    <span>Cobrar</span>
                                                </Link>
                                            )}
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                </section>
            </div>

            {/* Upcoming Clinical Follow-ups (Clinical roles only) */}
            {canClinical && followUps.length > 0 && (
                <section className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-3">
                    <h2 className="text-sm font-extrabold">Seguimientos Clínicos Programados</h2>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        {followUps.map((f) => (
                            <div
                                key={f.consultationId}
                                className="p-3.5 rounded-xl border border-slate-200/70 dark:border-slate-800 flex items-center justify-between gap-3"
                            >
                                <div className="min-w-0">
                                    <div className="text-xs font-bold truncate">{f.patientName}</div>
                                    <div className="text-[11px] text-teal-600 dark:text-teal-400 font-semibold">
                                        Control: {f.followUpDate}
                                    </div>
                                    {f.followUpNotes && (
                                        <div className="text-[11px] text-slate-500 truncate">{f.followUpNotes}</div>
                                    )}
                                </div>
                                {f.patientId && (
                                    <Link
                                        href={`/dashboard/vitacore/turnos?new=1&patientId=${encodeURIComponent(f.patientId)}`}
                                        className="px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-bold hover:bg-teal-600 hover:text-white transition-colors shrink-0"
                                    >
                                        Agendar
                                    </Link>
                                )}
                            </div>
                        ))}
                    </div>
                </section>
            )}
        </div>
    );
}
