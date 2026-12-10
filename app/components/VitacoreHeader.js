"use client";
import { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
    LayoutDashboard,
    Calendar,
    Users,
    Receipt,
    Settings,
    HeartPulse,
    Search,
    X
} from "lucide-react";

export default function VitacoreHeader({ activeTab = "inicio", actionButton = null }) {
    const router = useRouter();
    const [currentUser, setCurrentUser] = useState(null);
    const [globalQuery, setGlobalQuery] = useState("");
    const [searchResults, setSearchResults] = useState([]);
    const [showResults, setShowResults] = useState(false);

    useEffect(() => {
        try {
            const raw = localStorage.getItem("neoconta_user");
            if (raw) setCurrentUser(JSON.parse(raw));
        } catch {
            // ignore
        }
    }, []);

    const role = currentUser?.role || "cliente";
    const isSubAccount = ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(role);
    const tenantId = isSubAccount ? currentUser?.parentId : currentUser?.id;

    const subtitles = {
        inicio: "Resumen operativo diario, sala de espera y accesos directos del consultorio.",
        turnos: "Agenda diaria y semanal, disponibilidad, prevención de solapamientos y sala de espera.",
        pacientes: "Directorio de pacientes e historia clínica electrónica multiespecialidad.",
        administracion: "Prestaciones, tarifas, cobros, cuentas corrientes, facturación ARCA y reportes.",
        profesionales: "Equipo clínico/administrativo, permisos, horarios, sedes y especialidades."
    };

    const navTabs = [
        { id: "inicio", label: "Inicio", href: "/dashboard/vitacore", icon: LayoutDashboard, visible: true },
        { id: "turnos", label: "Agenda y Espera", href: "/dashboard/vitacore/turnos", icon: Calendar, visible: true },
        { id: "pacientes", label: "Pacientes", href: "/dashboard/vitacore/pacientes", icon: Users, visible: true },
        {
            id: "administracion",
            label: "Administración y Caja",
            href: "/dashboard/vitacore/administracion",
            icon: Receipt,
            visible: ["cliente", "admin", "user", "vitacore-admin", "vitacore-receptionist"].includes(role)
        },
        {
            id: "profesionales",
            label: "Equipo y Config.",
            href: "/dashboard/vitacore/profesionales",
            icon: Settings,
            visible: ["cliente", "admin", "user", "vitacore-admin"].includes(role)
        }
    ].filter(t => t.visible);

    const handleGlobalSearch = async (value) => {
        setGlobalQuery(value);
        if (!value || value.trim().length < 2 || !tenantId) {
            setSearchResults([]);
            setShowResults(false);
            return;
        }
        try {
            const res = await fetch(
                `/api/vitacore/patients?userId=${encodeURIComponent(tenantId)}&search=${encodeURIComponent(value.trim())}&limit=6`
            );
            const data = await res.json();
            if (data.success) {
                setSearchResults(data.patients || []);
                setShowResults(true);
            }
        } catch {
            setSearchResults([]);
        }
    };

    return (
        <div className="space-y-4">
            {/* Compact Header Bar */}
            <div className="bg-white dark:bg-slate-900/70 backdrop-blur-md px-5 py-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                    <div className="p-2.5 bg-gradient-to-tr from-teal-600 to-cyan-500 text-white rounded-xl shadow-sm">
                        <HeartPulse className="h-5 w-5" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white">
                                Vitacore <span className="text-teal-600 dark:text-teal-400">Medical</span>
                            </h1>
                            {role === "vitacore-receptionist" && (
                                <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-full bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                                    Recepción
                                </span>
                            )}
                            {role === "vitacore-admin" && (
                                <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-full bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
                                    Administración
                                </span>
                            )}
                            {role === "vitacore-professional" && (
                                <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-full bg-teal-100 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300">
                                    Clínico
                                </span>
                            )}
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                            {subtitles[activeTab] || subtitles.inicio}
                        </p>
                    </div>
                </div>

                {/* Global Patient Quick-Search + Primary Action */}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                    <div className="relative w-full sm:w-64">
                        <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                            type="text"
                            value={globalQuery}
                            onChange={(e) => handleGlobalSearch(e.target.value)}
                            onFocus={() => searchResults.length > 0 && setShowResults(true)}
                            placeholder="Buscar paciente por nombre o DNI..."
                            aria-label="Buscar paciente en Vitacore"
                            className="w-full pl-9 pr-8 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-teal-500/40 focus:border-teal-500"
                        />
                        {globalQuery && (
                            <button
                                type="button"
                                onClick={() => {
                                    setGlobalQuery("");
                                    setSearchResults([]);
                                    setShowResults(false);
                                }}
                                aria-label="Limpiar búsqueda"
                                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                            >
                                <X className="h-3.5 w-3.5" />
                            </button>
                        )}
                        {showResults && searchResults.length > 0 && (
                            <div className="absolute right-0 mt-1.5 w-full sm:w-80 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl z-50 overflow-hidden">
                                <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400 bg-slate-50 dark:bg-slate-950 border-b border-slate-100 dark:border-slate-800">
                                    Pacientes encontrados
                                </div>
                                {searchResults.map(p => (
                                    <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => {
                                            setShowResults(false);
                                            setGlobalQuery("");
                                            router.push(`/dashboard/vitacore/${p.id}`);
                                        }}
                                        className="w-full text-left px-3 py-2.5 hover:bg-teal-50 dark:hover:bg-teal-950/30 flex items-center justify-between gap-2 border-b last:border-b-0 border-slate-100 dark:border-slate-800 transition-colors"
                                    >
                                        <div className="min-w-0">
                                            <div className="text-xs font-bold text-slate-900 dark:text-white truncate">{p.name}</div>
                                            <div className="text-[11px] text-slate-500">DNI {p.dni} · {p.obraSocial || "Particular"}</div>
                                        </div>
                                        <span className="text-[10px] font-bold text-teal-600 dark:text-teal-400 shrink-0">Abrir ficha →</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    {actionButton && <div className="flex items-center gap-2 shrink-0">{actionButton}</div>}
                </div>
            </div>

            {/* 5-Area Navigation Bar */}
            <nav
                aria-label="Navegación de Vitacore"
                className="flex items-center gap-1.5 p-1.5 bg-white dark:bg-slate-900/80 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm overflow-x-auto"
            >
                {navTabs.map((tab) => {
                    const Icon = tab.icon;
                    const active = activeTab === tab.id;
                    return (
                        <Link
                            key={tab.id}
                            href={tab.href}
                            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                                active
                                    ? "bg-teal-600 text-white shadow-sm"
                                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800/70"
                            }`}
                        >
                            <Icon className="h-4 w-4 shrink-0" />
                            <span>{tab.label}</span>
                        </Link>
                    );
                })}
            </nav>
        </div>
    );
}
