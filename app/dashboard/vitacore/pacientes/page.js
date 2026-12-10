"use client";
import { useState, useEffect, useCallback, Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
    Users,
    Plus,
    Search,
    Archive,
    RotateCcw,
    Calendar,
    FileText,
    ShieldAlert,
    ChevronLeft,
    ChevronRight,
    X,
    AlertCircle
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";

function VitacorePatientsContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [currentUser, setCurrentUser] = useState(null);
    const [patients, setPatients] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");

    const [searchQuery, setSearchQuery] = useState("");
    const [includeArchived, setIncludeArchived] = useState(false);
    const [page, setPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [total, setTotal] = useState(0);

    const [isCreateOpen, setIsCreateOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [formError, setFormError] = useState("");
    const [duplicateId, setDuplicateId] = useState(null);
    const [newPatient, setNewPatient] = useState({
        name: "",
        dni: "",
        birthDate: "",
        sex: "",
        phone: "",
        email: "",
        address: "",
        obraSocial: "",
        affiliateNumber: "",
        importantDetails: ""
    });

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role)
            ? u.parentId
            : u.id;
    };

    const canClinical = ["cliente", "admin", "user", "vitacore-professional"].includes(currentUser?.role);
    const canWritePatients = ["cliente", "admin", "user", "vitacore-professional", "vitacore-receptionist"].includes(currentUser?.role);

    const fetchPatients = useCallback(async (user, pageNum = 1, q = "", archived = false) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        try {
            setLoading(true);
            setError("");
            const qs = new URLSearchParams({
                userId: tenantId,
                page: String(pageNum),
                limit: "12"
            });
            if (q.trim()) qs.set("search", q.trim());
            if (archived) qs.set("includeArchived", "true");

            const res = await fetch(`/api/vitacore/patients?${qs.toString()}`);
            const data = await res.json();
            if (!res.ok || !data.success) {
                setError(data.error || "No se pudo cargar el fichero de pacientes.");
            } else {
                setPatients(data.patients || []);
                setTotal(data.total || 0);
                setTotalPages(data.totalPages || 1);
                setPage(data.page || 1);
            }
        } catch {
            setError("Error de conexión.");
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
        fetchPatients(user, 1, searchQuery, includeArchived);
    }, [router, includeArchived, fetchPatients]);

    useEffect(() => {
        if (searchParams?.get("new") === "1" && canWritePatients) {
            setIsCreateOpen(true);
        }
    }, [searchParams, canWritePatients]);

    const handleSearch = (val) => {
        setSearchQuery(val);
        setPage(1);
        if (currentUser) fetchPatients(currentUser, 1, val, includeArchived);
    };

    const handleCreate = async (e) => {
        e.preventDefault();
        setFormError("");
        setDuplicateId(null);
        const tenantId = getTenantId(currentUser);
        try {
            setSubmitting(true);
            const res = await fetch("/api/vitacore/patients", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ userId: tenantId, patient: newPatient })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                setFormError(data.error || "Error al registrar paciente.");
                if (data.duplicatePatientId) setDuplicateId(data.duplicatePatientId);
                return;
            }
            setIsCreateOpen(false);
            setNewPatient({
                name: "", dni: "", birthDate: "", sex: "", phone: "", email: "",
                address: "", obraSocial: "", affiliateNumber: "", importantDetails: ""
            });
            fetchPatients(currentUser, 1, searchQuery, includeArchived);
        } catch {
            setFormError("Error de conexión.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleArchive = async (pat) => {
        if (!confirm(`¿Archivar a ${pat.name}? Su historia clínica permanecerá preservada e intacta.`)) return;
        const tenantId = getTenantId(currentUser);
        const res = await fetch(`/api/vitacore/patients?userId=${encodeURIComponent(tenantId)}&patientId=${encodeURIComponent(pat.id)}`, {
            method: "DELETE"
        });
        if (res.ok) fetchPatients(currentUser, page, searchQuery, includeArchived);
    };

    const handleRestore = async (pat) => {
        const tenantId = getTenantId(currentUser);
        const res = await fetch("/api/vitacore/patients", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: tenantId, patientId: pat.id, action: "restore" })
        });
        if (res.ok) fetchPatients(currentUser, page, searchQuery, includeArchived);
    };

    return (
        <div className="max-w-7xl mx-auto space-y-6 text-slate-900 dark:text-slate-100">
            <VitacoreHeader
                activeTab="pacientes"
                actionButton={
                    canWritePatients && (
                        <button
                            type="button"
                            onClick={() => {
                                setFormError("");
                                setDuplicateId(null);
                                setIsCreateOpen(true);
                            }}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold shadow-sm cursor-pointer"
                        >
                            <Plus className="h-4 w-4" />
                            <span>Nuevo Paciente</span>
                        </button>
                    )
                }
            />

            {error && (
                <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs font-semibold text-rose-700 dark:text-rose-300 flex items-center gap-2">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{error}</span>
                </div>
            )}

            {/* Search & Filter Bar */}
            <div className="bg-white dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="relative flex-1 max-w-md">
                    <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => handleSearch(e.target.value)}
                        placeholder="Buscar por nombre, DNI, teléfono u obra social..."
                        className="w-full pl-9 pr-4 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
                    />
                </div>
                <div className="flex items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer font-semibold text-slate-600 dark:text-slate-300">
                        <input
                            type="checkbox"
                            checked={includeArchived}
                            onChange={(e) => setIncludeArchived(e.target.checked)}
                            className="rounded border-slate-300 text-teal-600"
                        />
                        <span>Mostrar archivados</span>
                    </label>
                    <span className="font-bold text-slate-500">{total} pacientes</span>
                </div>
            </div>

            {/* Clean Responsive Table */}
            <div className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-hidden">
                {loading ? (
                    <div className="py-16 text-center text-xs text-slate-400">Cargando directorio de pacientes...</div>
                ) : patients.length === 0 ? (
                    <div className="py-16 text-center space-y-2">
                        <Users className="h-8 w-8 text-slate-300 mx-auto" />
                        <p className="text-sm font-bold text-slate-600 dark:text-slate-300">No se encontraron pacientes</p>
                    </div>
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                            <thead className="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200/80 dark:border-slate-800 text-[11px] uppercase text-slate-500">
                                <tr>
                                    <th className="px-4 py-3 font-bold">Paciente</th>
                                    <th className="px-4 py-3 font-bold">DNI</th>
                                    <th className="px-4 py-3 font-bold">Cobertura</th>
                                    <th className="px-4 py-3 font-bold">Contacto</th>
                                    {canClinical && <th className="px-4 py-3 font-bold">Resumen Clínico</th>}
                                    <th className="px-4 py-3 font-bold text-right">Acciones</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                                {patients.map(pat => (
                                    <tr key={pat.id} className={`hover:bg-slate-50/70 dark:hover:bg-slate-800/30 ${pat.status === "archived" ? "opacity-65" : ""}`}>
                                        <td className="px-4 py-3">
                                            <div className="font-bold text-slate-900 dark:text-white flex items-center gap-2">
                                                <span>{pat.name}</span>
                                                {pat.status === "archived" && (
                                                    <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400">Archivado</span>
                                                )}
                                            </div>
                                            {pat.birthDate && <div className="text-[11px] text-slate-500">Nac. {pat.birthDate}</div>}
                                        </td>
                                        <td className="px-4 py-3 font-mono font-semibold">{pat.dni}</td>
                                        <td className="px-4 py-3">
                                            <div className="font-semibold">{pat.obraSocial || "Particular"}</div>
                                            {pat.affiliateNumber && <div className="text-[11px] text-slate-500">Afil. {pat.affiliateNumber}</div>}
                                        </td>
                                        <td className="px-4 py-3">
                                            <div>{pat.phone || "—"}</div>
                                            {pat.email && <div className="text-[11px] text-slate-500 truncate max-w-[160px]">{pat.email}</div>}
                                        </td>
                                        {canClinical && (
                                            <td className="px-4 py-3">
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="px-2 py-0.5 rounded-full bg-teal-50 dark:bg-teal-950/50 text-teal-700 dark:text-teal-300 text-[10px] font-bold">
                                                        {(pat.consultations || []).filter(c => c.status !== "anulada").length} evoluciones
                                                    </span>
                                                    {pat.importantDetails && (
                                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 text-[10px] font-bold" title={pat.importantDetails}>
                                                            <ShieldAlert className="h-3 w-3" />
                                                            Alerta
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                        )}
                                        <td className="px-4 py-3 text-right">
                                            <div className="inline-flex items-center gap-1.5">
                                                <Link
                                                    href={`/dashboard/vitacore/turnos?new=1&patientId=${encodeURIComponent(pat.id)}`}
                                                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-bold hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1"
                                                >
                                                    <Calendar className="h-3 w-3" />
                                                    <span>Turno</span>
                                                </Link>
                                                <Link
                                                    href={`/dashboard/vitacore/${pat.id}`}
                                                    className="px-2.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-[11px] font-bold inline-flex items-center gap-1"
                                                >
                                                    <FileText className="h-3 w-3" />
                                                    <span>{canClinical ? "Historia Clínica" : "Ficha"}</span>
                                                </Link>
                                                {canClinical && pat.status !== "archived" && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleArchive(pat)}
                                                        className="p-1.5 rounded-lg text-slate-400 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/30"
                                                        title="Archivar paciente (conserva historia clínica)"
                                                    >
                                                        <Archive className="h-3.5 w-3.5" />
                                                    </button>
                                                )}
                                                {canClinical && pat.status === "archived" && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleRestore(pat)}
                                                        className="p-1.5 rounded-lg text-teal-600 hover:bg-teal-50 dark:hover:bg-teal-950/30"
                                                        title="Reactivar paciente"
                                                    >
                                                        <RotateCcw className="h-3.5 w-3.5" />
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}

                {totalPages > 1 && (
                    <div className="px-4 py-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                        <span className="text-slate-500">Página {page} de {totalPages}</span>
                        <div className="flex items-center gap-2">
                            <button type="button" disabled={page <= 1} onClick={() => fetchPatients(currentUser, page - 1, searchQuery, includeArchived)} className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 disabled:opacity-40"><ChevronLeft className="h-4 w-4" /></button>
                            <button type="button" disabled={page >= totalPages} onClick={() => fetchPatients(currentUser, page + 1, searchQuery, includeArchived)} className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-800 disabled:opacity-40"><ChevronRight className="h-4 w-4" /></button>
                        </div>
                    </div>
                )}
            </div>

            {/* New Patient Modal */}
            {isCreateOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => setIsCreateOpen(false)} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleCreate} className="relative z-10 w-full max-w-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-4 text-xs max-h-[90vh] overflow-y-auto">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
                            <h3 className="text-base font-extrabold">Registrar Nuevo Paciente</h3>
                            <button type="button" onClick={() => setIsCreateOpen(false)}><X className="h-4 w-4" /></button>
                        </div>
                        {formError && (
                            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold space-y-1">
                                <div>{formError}</div>
                                {duplicateId && (
                                    <Link href={`/dashboard/vitacore/${duplicateId}`} className="underline font-bold inline-block">
                                        Abrir ficha existente →
                                    </Link>
                                )}
                            </div>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="sm:col-span-2">
                                <label className="font-bold text-slate-500 uppercase block mb-1">Nombre y Apellido *</label>
                                <input type="text" required value={newPatient.name} onChange={e => setNewPatient(p => ({ ...p, name: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">DNI *</label>
                                <input type="text" required value={newPatient.dni} onChange={e => setNewPatient(p => ({ ...p, dni: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Fecha de Nacimiento</label>
                                <input type="date" value={newPatient.birthDate} onChange={e => setNewPatient(p => ({ ...p, birthDate: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Teléfono</label>
                                <input type="text" value={newPatient.phone} onChange={e => setNewPatient(p => ({ ...p, phone: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Email</label>
                                <input type="email" value={newPatient.email} onChange={e => setNewPatient(p => ({ ...p, email: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">Obra Social / Prepaga</label>
                                <input type="text" value={newPatient.obraSocial} onChange={e => setNewPatient(p => ({ ...p, obraSocial: e.target.value }))} placeholder="Particular, OSDE, Swiss Medical..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            <div>
                                <label className="font-bold text-slate-500 uppercase block mb-1">N° Afiliado</label>
                                <input type="text" value={newPatient.affiliateNumber} onChange={e => setNewPatient(p => ({ ...p, affiliateNumber: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                            {canClinical && (
                                <div className="sm:col-span-2">
                                    <label className="font-bold text-slate-500 uppercase block mb-1">Alertas / Alergias relevantes</label>
                                    <textarea rows={2} value={newPatient.importantDetails} onChange={e => setNewPatient(p => ({ ...p, importantDetails: e.target.value }))} placeholder="Ej. Alergia a penicilina, anticoagulado..." className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                </div>
                            )}
                        </div>
                        <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                            <button type="button" onClick={() => setIsCreateOpen(false)} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold">Cancelar</button>
                            <button type="submit" disabled={submitting} className="px-5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold disabled:opacity-50">
                                {submitting ? "Guardando..." : "Guardar Paciente"}
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    );
}

export default function VitacorePatientsDirectoryPage() {
    return (
        <Suspense fallback={<div className="p-8 text-center text-xs text-slate-400">Cargando fichero...</div>}>
            <VitacorePatientsContent />
        </Suspense>
    );
}
