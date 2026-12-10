"use client";
import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
    Receipt,
    Plus,
    DollarSign,
    FileText,
    BarChart3,
    ListChecks,
    Users,
    AlertCircle,
    CheckCircle2,
    X
} from "lucide-react";
import VitacoreHeader from "@/app/components/VitacoreHeader";
import MedicalInvoiceModal from "@/app/components/MedicalInvoiceModal";
import { BUILTIN_SPECIALTIES } from "@/lib/vitacore/specialties";

function AdministracionContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const [currentUser, setCurrentUser] = useState(null);
    const [activeTab, setActiveTab] = useState("caja"); // caja | catalogo | cuentas | reportes
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const [records, setRecords] = useState([]);
    const [summary, setSummary] = useState({});
    const [accounts, setAccounts] = useState([]);
    const [services, setServices] = useState([]);
    const [patients, setPatients] = useState([]);
    const [professionals, setProfessionals] = useState([]);
    const [report, setReport] = useState(null);

    const today = new Date().toISOString().split("T")[0];
    const [reportPeriod, setReportPeriod] = useState({ dateFrom: `${today.slice(0, 7)}-01`, dateTo: today });

    // New Charge Modal
    const [isChargeOpen, setIsChargeOpen] = useState(false);
    const [chargeModalError, setChargeModalError] = useState("");
    const [savingCharge, setSavingCharge] = useState(false);
    const [chargeSuccessBanner, setChargeSuccessBanner] = useState(null);
    const chargeSubmitLockRef = useRef(false);
    const chargePrefillConsumedRef = useRef("");

    const defaultChargeForm = () => ({
        patientId: "",
        professionalId: "",
        appointmentId: "",
        serviceId: "",
        serviceName: "Consulta Médica",
        coverageType: "particular",
        obraSocial: "",
        totalAmount: "",
        coverageAmount: "",
        patientCopay: "",
        initialPayAmount: "",
        initialPayMethod: "Efectivo",
        notes: ""
    });
    const [chargeForm, setChargeForm] = useState(defaultChargeForm);

    // Payment Modal
    const [payTarget, setPayTarget] = useState(null);
    const [payModalError, setPayModalError] = useState("");
    const [savingPay, setSavingPay] = useState(false);
    const [payForm, setPayForm] = useState({ amount: "", method: "Efectivo", payerType: "paciente", reference: "" });

    // Coverage Assignment Modal (for pendiente_determinar)
    const [coverageTarget, setCoverageTarget] = useState(null);
    const [coverageModalError, setCoverageModalError] = useState("");
    const [savingCoverage, setSavingCoverage] = useState(false);
    const [coverageForm, setCoverageForm] = useState({ coverageType: "mixto", obraSocial: "", coverageAmount: "", patientCopay: "" });

    // ARCA Invoice Modal (reuses NeoConta Gestión ARCA engine!)
    const [invoiceTarget, setInvoiceTarget] = useState(null);

    // New Service Form
    const [newService, setNewService] = useState({
        code: "",
        name: "",
        specialty: "medicina_general",
        durationMinutes: 30,
        basePrice: ""
    });

    const getTenantId = (u) => {
        if (!u) return null;
        return ["vitacore-professional", "vitacore-receptionist", "vitacore-admin"].includes(u.role) ? u.parentId : u.id;
    };

    const canManageCatalogAndReports = ["cliente", "admin", "user", "vitacore-admin"].includes(currentUser?.role);

    const loadAll = useCallback(async (user, period = reportPeriod, { silent = false } = {}) => {
        const tenantId = getTenantId(user);
        if (!tenantId) return;
        if (!silent) setLoading(true);
        setError("");
        try {
            const isAdmin = ["cliente", "admin", "user", "vitacore-admin"].includes(user.role);
            const reqs = [
                fetch(`/api/vitacore/billing?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/billing?userId=${encodeURIComponent(tenantId)}&mode=accounts`),
                fetch(`/api/vitacore/services?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/patients?userId=${encodeURIComponent(tenantId)}`),
                fetch(`/api/vitacore/professionals?userId=${encodeURIComponent(tenantId)}`)
            ];
            if (isAdmin) {
                reqs.push(fetch(`/api/vitacore/reports?userId=${encodeURIComponent(tenantId)}&dateFrom=${period.dateFrom}&dateTo=${period.dateTo}`));
            }
            const resList = await Promise.all(reqs);
            const dataList = await Promise.all(resList.map(r => r.json()));

            if (dataList[0].success) {
                setRecords(dataList[0].records || []);
                setSummary(dataList[0].summary || {});
            } else {
                setError(dataList[0].error || "Error al cargar caja.");
            }
            if (dataList[1].success) setAccounts(dataList[1].accounts || []);
            if (dataList[2].success) setServices(dataList[2].services || []);
            if (dataList[3].success) setPatients(dataList[3].patients || []);
            if (dataList[4].success) setProfessionals(dataList[4].professionals || []);
            if (isAdmin && dataList[5]?.success) setReport(dataList[5].report || null);
        } catch {
            setError("Error de conexión al cargar administración.");
        } finally {
            if (!silent) setLoading(false);
        }
    }, [reportPeriod]);

    useEffect(() => {
        const raw = localStorage.getItem("neoconta_user");
        if (!raw) {
            router.push("/login");
            return;
        }
        const user = JSON.parse(raw);
        if (!["cliente", "admin", "user", "vitacore-admin", "vitacore-receptionist"].includes(user.role)) {
            router.push("/dashboard/vitacore");
            return;
        }
        setCurrentUser(user);
        loadAll(user);
    }, [router, loadAll]);

    const openNewChargeModal = useCallback((overrides = {}) => {
        setChargeModalError("");
        setChargeForm({ ...defaultChargeForm(), ...overrides });
        setIsChargeOpen(true);
    }, []);

    const closeNewChargeModal = useCallback(() => {
        setIsChargeOpen(false);
        setChargeModalError("");
        if (searchParams?.get("patientId") || searchParams?.get("appointmentId")) {
            router.replace("/dashboard/vitacore/administracion", { scroll: false });
        }
    }, [router, searchParams]);

    // Prefill from ?patientId=... STRICTLY ONCE on initialization — NEVER overrides manual coverageType!
    useEffect(() => {
        const prePat = searchParams?.get("patientId") || "";
        const preApp = searchParams?.get("appointmentId") || "";
        if (!prePat) {
            chargePrefillConsumedRef.current = "";
            return;
        }
        const key = `${prePat}:${preApp}`;
        if (chargePrefillConsumedRef.current === key) return;
        if (patients.length === 0) return;

        chargePrefillConsumedRef.current = key;
        const p = patients.find(x => x.id === prePat);
        openNewChargeModal({
            patientId: prePat,
            appointmentId: preApp,
            obraSocial: p?.obraSocial || "",
            // Patient's obraSocial is informative only — NEVER forces 'mixto' over user's explicit choice!
            coverageType: "particular"
        });
        router.replace("/dashboard/vitacore/administracion", { scroll: false });
    }, [searchParams, patients, openNewChargeModal, router]);

    const tenantId = getTenantId(currentUser);

    const handleCoverageTypeChange = (nextType) => {
        setChargeModalError("");
        const selectedPat = patients.find(p => p.id === chargeForm.patientId);
        setChargeForm(prev => ({
            ...prev,
            coverageType: nextType,
            // Switching to Particular MUST clear previous coverage/copay amounts immediately
            coverageAmount: nextType === "particular" ? "" : prev.coverageAmount,
            patientCopay: nextType === "particular" ? "" : prev.patientCopay,
            obraSocial: nextType === "particular" ? "" : (prev.obraSocial || selectedPat?.obraSocial || "")
        }));
    };

    const handleCreateCharge = async (e) => {
        e.preventDefault();
        if (chargeSubmitLockRef.current || savingCharge) return;
        setChargeModalError("");
        setError("");

        const isParticular = chargeForm.coverageType === "particular";
        const totalNum = chargeForm.totalAmount !== "" ? Number(chargeForm.totalAmount) : NaN;
        if (!Number.isFinite(totalNum) || totalNum <= 0) {
            setChargeModalError("Ingresá un importe total mayor a $0.");
            return;
        }

        const initPayNum = chargeForm.initialPayAmount !== "" ? Number(chargeForm.initialPayAmount) : 0;
        if (initPayNum < 0 || initPayNum > totalNum) {
            setChargeModalError("El cobro en el acto debe estar entre $0 y el importe total.");
            return;
        }

        chargeSubmitLockRef.current = true;
        setSavingCharge(true);
        try {
            const prof = professionals.find(p => p.id === chargeForm.professionalId || p.accountId === chargeForm.professionalId);
            const res = await fetch("/api/vitacore/billing", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    charge: {
                        patientId: chargeForm.patientId,
                        professionalId: prof?.accountId || prof?.id || null,
                        professionalName: prof?.nombre || null,
                        appointmentId: chargeForm.appointmentId || null,
                        serviceId: chargeForm.serviceId || null,
                        serviceName: chargeForm.serviceName,
                        coverageType: chargeForm.coverageType,
                        obraSocial: isParticular ? "" : chargeForm.obraSocial,
                        totalAmount: totalNum,
                        coverageAmount: !isParticular && chargeForm.coverageAmount !== "" ? Number(chargeForm.coverageAmount) : undefined,
                        patientCopay: !isParticular && chargeForm.patientCopay !== "" ? Number(chargeForm.patientCopay) : undefined,
                        initialPayment: initPayNum > 0
                            ? { amount: initPayNum, method: chargeForm.initialPayMethod, payerType: "paciente" }
                            : null,
                        notes: chargeForm.notes
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setChargeModalError(data.error || "No se pudo registrar la prestación.");
                return;
            }
            const saved = data.record;
            closeNewChargeModal();
            setNotice("");
            setChargeSuccessBanner({
                id: saved.id,
                patientName: saved.patientName,
                serviceName: saved.serviceName,
                coverageType: saved.coverageType,
                coverageStatus: saved.coverageStatus,
                totalAmount: saved.totalAmount,
                coverageAmount: saved.coverageAmount,
                paidAmount: saved.paidAmount,
                balanceAmount: saved.balanceAmount
            });
            await loadAll(currentUser, reportPeriod, { silent: true });
        } catch {
            setChargeModalError("Error de conexión al registrar la prestación.");
        } finally {
            chargeSubmitLockRef.current = false;
            setSavingCharge(false);
        }
    };

    const handleRecordPayment = async (e) => {
        e.preventDefault();
        if (!payTarget || savingPay) return;
        setPayModalError("");
        setError("");
        setSavingPay(true);
        try {
            const res = await fetch("/api/vitacore/billing", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    recordId: payTarget.id,
                    action: "record_payment",
                    payment: {
                        amount: Number(payForm.amount),
                        method: payForm.method,
                        payerType: payForm.payerType,
                        reference: payForm.reference
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setPayModalError(data.error || "Error al registrar el cobro.");
                return;
            }
            setPayTarget(null);
            setNotice("Cobro registrado y saldo actualizado.");
            await loadAll(currentUser, reportPeriod, { silent: true });
        } catch {
            setPayModalError("Error de conexión al registrar el cobro.");
        } finally {
            setSavingPay(false);
        }
    };

    const handleAssignCoverage = async (e) => {
        e.preventDefault();
        if (!coverageTarget || savingCoverage) return;
        setCoverageModalError("");
        setError("");
        setSavingCoverage(true);
        try {
            const total = Number(coverageTarget.totalAmount) || 0;
            const explicitCov =
                coverageForm.coverageType === "particular"
                    ? 0
                    : coverageForm.coverageType === "obra_social"
                        ? total
                        : (coverageForm.coverageAmount !== "" ? Number(coverageForm.coverageAmount) : undefined);
            const explicitCopay =
                coverageForm.coverageType === "particular"
                    ? total
                    : coverageForm.coverageType === "obra_social"
                        ? 0
                        : (coverageForm.patientCopay !== "" ? Number(coverageForm.patientCopay) : undefined);

            const res = await fetch("/api/vitacore/billing", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    userId: tenantId,
                    recordId: coverageTarget.id,
                    action: "assign_coverage",
                    coverage: {
                        coverageType: coverageForm.coverageType,
                        obraSocial: coverageForm.coverageType === "particular" ? "" : coverageForm.obraSocial,
                        coverageAmount: explicitCov,
                        patientCopay: explicitCopay
                    }
                })
            });
            const data = await res.json();
            if (!res.ok) {
                setCoverageModalError(data.error || "No se pudo asignar la cobertura.");
                return;
            }
            setCoverageTarget(null);
            setNotice("Cobertura y copago asignados explícitamente.");
            await loadAll(currentUser, reportPeriod, { silent: true });
        } catch {
            setCoverageModalError("Error de conexión al asignar cobertura.");
        } finally {
            setSavingCoverage(false);
        }
    };

    const handleLinkArcaInvoice = async (arcaResult) => {
        if (!invoiceTarget || !arcaResult?.cae) return;
        setError("");
        const cbteNum = arcaResult.cbteNro ? `00001-${String(arcaResult.cbteNro).padStart(8, "0")}` : "";
        const res = await fetch("/api/vitacore/billing", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: tenantId,
                recordId: invoiceTarget.id,
                action: "link_arca_invoice",
                invoice: {
                    cae: arcaResult.cae,
                    invoiceNumber: cbteNum
                }
            })
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "El comprobante no pudo verificarse y quedó pendiente de conciliación.");
            await loadAll(currentUser);
            return;
        }
        setNotice(`Comprobante ARCA (CAE ${arcaResult.cae}) verificado y vinculado correctamente.`);
        await loadAll(currentUser);
    };

    const handleCreateService = async (e) => {
        e.preventDefault();
        setError("");
        const res = await fetch("/api/vitacore/services", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                userId: tenantId,
                service: {
                    ...newService,
                    basePrice: Number(newService.basePrice) || 0
                }
            })
        });
        const data = await res.json();
        if (!res.ok) {
            setError(data.error || "Error al crear prestación.");
            return;
        }
        setNewService({ code: "", name: "", specialty: "medicina_general", durationMinutes: 30, basePrice: "" });
        setNotice("Prestación agregada al catálogo.");
        await loadAll(currentUser);
    };

    const selectedChargePatient = patients.find(p => p.id === chargeForm.patientId) || null;
    const selectedChargeService = services.find(s => s.id === chargeForm.serviceId) || null;
    const matchedServiceRule = (() => {
        if (!selectedChargeService || chargeForm.coverageType === "particular") return null;
        const osName = String(chargeForm.obraSocial || selectedChargePatient?.obraSocial || "").trim().toLowerCase();
        if (!osName) return null;
        const rules = Array.isArray(selectedChargeService.coverageRules) ? selectedChargeService.coverageRules : [];
        return rules.find(r => r && String(r.obraSocial || "").trim().toLowerCase() === osName) || null;
    })();

    const fmt = (n) => `$${(Number(n) || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    return (
        <div className="max-w-7xl mx-auto space-y-6 text-slate-900 dark:text-slate-100 text-xs">
            <VitacoreHeader
                activeTab="administracion"
                actionButton={
                    <button type="button" onClick={() => openNewChargeModal()} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold shadow-sm cursor-pointer">
                        <Plus className="h-4 w-4" />
                        <span>Registrar Prestación / Cobro</span>
                    </button>
                }
            />

            {error && <div role="alert" className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold flex items-center gap-2"><AlertCircle className="h-4 w-4" />{error}</div>}
            {chargeSuccessBanner && (
                <div
                    role="status"
                    data-testid="charge-confirmed-banner"
                    className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border-2 border-emerald-400 dark:border-emerald-700 text-emerald-900 dark:text-emerald-100 flex items-start justify-between gap-3 shadow-sm"
                >
                    <div className="flex items-start gap-2.5">
                        <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        <div className="space-y-1">
                            <div className="font-extrabold text-sm text-emerald-800 dark:text-emerald-200">
                                {chargeSuccessBanner.coverageStatus === "pendiente_determinar"
                                    ? "Prestación registrada (cobertura pendiente de determinar)"
                                    : "Prestación registrada correctamente"}
                            </div>
                            <div className="font-semibold">
                                Paciente: <strong>{chargeSuccessBanner.patientName}</strong> · Prestación: <strong>{chargeSuccessBanner.serviceName}</strong>
                            </div>
                            <div className="flex flex-wrap gap-3 text-[11px] font-mono">
                                <span>Importe: <strong>{fmt(chargeSuccessBanner.totalAmount)}</strong></span>
                                <span>Cobertura OS: <strong>{fmt(chargeSuccessBanner.coverageAmount)}</strong></span>
                                <span>Cobrado: <strong className="text-emerald-700 dark:text-emerald-300">{fmt(chargeSuccessBanner.paidAmount)}</strong></span>
                                <span>Saldo: <strong>{fmt(chargeSuccessBanner.balanceAmount)}</strong></span>
                            </div>
                            <div className="text-[11px] text-emerald-700 dark:text-emerald-300">
                                Comprobante fiscal ARCA: sin emitir (la facturación fiscal es una acción separada y explícita).
                            </div>
                        </div>
                    </div>
                    <button type="button" onClick={() => setChargeSuccessBanner(null)} className="p-1 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 rounded-lg">
                        <X className="h-4 w-4" />
                    </button>
                </div>
            )}
            {notice && <div role="status" className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between"><span className="flex items-center gap-2"><CheckCircle2 className="h-4 w-4" />{notice}</span><button type="button" onClick={() => setNotice("")}><X className="h-3.5 w-3.5" /></button></div>}

            {/* Summary KPIs separating Charges, Collections, Pending & ARCA Fiscal Invoicing */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] font-bold uppercase text-slate-500">Prestaciones Registradas</div>
                    <div className="mt-1.5 text-xl font-black">{fmt(summary.totalCharged)}</div>
                    <div className="text-[11px] text-slate-500">Obras Sociales: {fmt(summary.totalCoverage)}</div>
                </div>
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] font-bold uppercase text-slate-500">Cobranza Efectiva</div>
                    <div className="mt-1.5 text-xl font-black text-emerald-600 dark:text-emerald-400">{fmt(summary.totalPaid)}</div>
                    <div className="text-[11px] text-slate-500">Cobros registrados en caja</div>
                </div>
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] font-bold uppercase text-slate-500">Saldo Pendiente</div>
                    <div className="mt-1.5 text-xl font-black text-amber-600 dark:text-amber-400">{fmt(summary.totalBalance)}</div>
                    <div className="text-[11px] text-slate-500">Cuentas corrientes activas</div>
                </div>
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-800">
                    <div className="text-[11px] font-bold uppercase text-slate-500">Facturado ARCA (CAE)</div>
                    <div className="mt-1.5 text-xl font-black text-blue-600 dark:text-blue-400">{fmt(summary.totalInvoicedArca)}</div>
                    <div className="text-[11px] text-slate-500">Emisión fiscal explícita</div>
                </div>
            </div>

            {/* Sub-Tabs */}
            <div className="inline-flex p-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold overflow-x-auto">
                {[
                    ["caja", "Caja y Movimientos", Receipt, true],
                    ["cuentas", "Cuentas Corrientes", Users, true],
                    ["catalogo", "Catálogo de Prestaciones", ListChecks, canManageCatalogAndReports],
                    ["reportes", "Reportes Operativos", BarChart3, canManageCatalogAndReports]
                ].filter(t => t[3]).map(([id, label, Icon]) => (
                    <button key={id} type="button" onClick={() => setActiveTab(id)} className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg whitespace-nowrap ${activeTab === id ? "bg-teal-600 text-white" : "text-slate-600 dark:text-slate-400"}`}>
                        <Icon className="h-3.5 w-3.5" />
                        <span>{label}</span>
                    </button>
                ))}
            </div>

            {loading ? (
                <div className="py-12 text-center text-slate-400">Cargando administración...</div>
            ) : activeTab === "caja" ? (
                <div className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase text-slate-500">
                            <tr>
                                <th className="px-4 py-3">Fecha</th>
                                <th className="px-4 py-3">Paciente / Prestación</th>
                                <th className="px-4 py-3">Cobertura</th>
                                <th className="px-4 py-3 text-right">Total</th>
                                <th className="px-4 py-3 text-right">Cobrado</th>
                                <th className="px-4 py-3 text-right">Saldo</th>
                                <th className="px-4 py-3">ARCA</th>
                                <th className="px-4 py-3 text-right">Acciones</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {records.length === 0 ? (
                                <tr><td colSpan={8} className="py-10 text-center text-slate-400">Sin movimientos registrados.</td></tr>
                            ) : records.map(r => (
                                <tr key={r.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                                    <td className="px-4 py-3 font-mono">{r.date}</td>
                                    <td className="px-4 py-3">
                                        <div className="font-bold">{r.patientName}</div>
                                        <div className="text-[11px] text-slate-500">{r.serviceName} {r.professionalName ? `· ${r.professionalName}` : ""}</div>
                                    </td>
                                    <td className="px-4 py-3">
                                        {r.coverageStatus === "pendiente_determinar" || r.coverageType === "pendiente_determinar" ? (
                                            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">Pendiente determinar</span>
                                        ) : (
                                            <span className="capitalize font-semibold">{r.coverageType.replace("_", " ")}</span>
                                        )}
                                        {r.obraSocial && <div className="text-[11px] text-slate-500">{r.obraSocial}</div>}
                                    </td>
                                    <td className="px-4 py-3 text-right font-mono font-bold">{fmt(r.totalAmount)}</td>
                                    <td className="px-4 py-3 text-right font-mono text-emerald-600 font-bold">{fmt(r.paidAmount)}</td>
                                    <td className="px-4 py-3 text-right font-mono text-amber-600 font-bold">{fmt(r.balanceAmount)}</td>
                                    <td className="px-4 py-3">
                                        {r.invoiceStatus === "facturado_arca" ? (
                                            <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 font-mono text-[10px] font-bold">CAE {r.invoiceCae}</span>
                                        ) : r.invoiceStatus === "pendiente_conciliacion" ? (
                                            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold" title={r.reconciliationNote || ""}>Pend. conciliación</span>
                                        ) : (
                                            <span className="text-[11px] text-slate-400">Sin facturar</span>
                                        )}
                                    </td>
                                    <td className="px-4 py-3 text-right">
                                        <div className="inline-flex gap-1.5">
                                            {(r.coverageStatus === "pendiente_determinar" || r.coverageType === "pendiente_determinar") && r.paymentStatus !== "anulado" && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setCoverageTarget(r);
                                                        setCoverageForm({
                                                            coverageType: "mixto",
                                                            obraSocial: r.obraSocial || "",
                                                            coverageAmount: "",
                                                            patientCopay: ""
                                                        });
                                                    }}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500 text-white font-bold text-[11px]"
                                                >
                                                    Asignar cobertura
                                                </button>
                                            )}
                                            {r.balanceAmount > 0 && r.paymentStatus !== "anulado" && r.coverageStatus !== "pendiente_determinar" && r.coverageType !== "pendiente_determinar" && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setPayTarget(r);
                                                        setPayForm({ amount: String(r.balanceAmount), method: "Efectivo", payerType: "paciente", reference: "" });
                                                    }}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold text-[11px]"
                                                >
                                                    <DollarSign className="h-3 w-3" /> Cobrar
                                                </button>
                                            )}
                                            {r.invoiceStatus !== "facturado_arca" && r.paymentStatus !== "anulado" && (
                                                <button
                                                    type="button"
                                                    onClick={() => setInvoiceTarget(r)}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 font-bold text-[11px]"
                                                >
                                                    <FileText className="h-3 w-3" /> Facturar ARCA
                                                </button>
                                            )}
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : activeTab === "cuentas" ? (
                <div className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase text-slate-500">
                            <tr>
                                <th className="px-4 py-3">Paciente</th>
                                <th className="px-4 py-3 text-center">Prestaciones</th>
                                <th className="px-4 py-3 text-right">Total</th>
                                <th className="px-4 py-3 text-right">Cobertura OS</th>
                                <th className="px-4 py-3 text-right">Cobrado</th>
                                <th className="px-4 py-3 text-right">Saldo Pendiente</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                            {accounts.length === 0 ? (
                                <tr><td colSpan={6} className="py-10 text-center text-slate-400">Sin cuentas corrientes registradas.</td></tr>
                            ) : accounts.map(acc => (
                                <tr key={acc.patientId}>
                                    <td className="px-4 py-3 font-bold">{acc.patientName}</td>
                                    <td className="px-4 py-3 text-center">{acc.recordsCount}</td>
                                    <td className="px-4 py-3 text-right font-mono">{fmt(acc.totalAmount)}</td>
                                    <td className="px-4 py-3 text-right font-mono">{fmt(acc.coverageAmount)}</td>
                                    <td className="px-4 py-3 text-right font-mono text-emerald-600 font-bold">{fmt(acc.paidAmount)}</td>
                                    <td className="px-4 py-3 text-right font-mono text-amber-600 font-bold">{fmt(acc.balanceAmount)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : activeTab === "catalogo" ? (
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                    <form onSubmit={handleCreateService} className="bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-3">
                        <h3 className="text-sm font-extrabold">Nueva Prestación / Tarifa</h3>
                        <input type="text" required value={newService.name} onChange={e => setNewService(p => ({ ...p, name: e.target.value }))} placeholder="Nombre (ej. Consulta Oftalmológica)" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        <div className="grid grid-cols-2 gap-2">
                            <input type="text" value={newService.code} onChange={e => setNewService(p => ({ ...p, code: e.target.value }))} placeholder="Código (opcional)" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                            <input type="number" min={5} value={newService.durationMinutes} onChange={e => setNewService(p => ({ ...p, durationMinutes: Number(e.target.value) }))} placeholder="Duración min" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        </div>
                        <select value={newService.specialty} onChange={e => setNewService(p => ({ ...p, specialty: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                            {Object.values(BUILTIN_SPECIALTIES).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                        </select>
                        <input type="number" min={0} step="100" required value={newService.basePrice} onChange={e => setNewService(p => ({ ...p, basePrice: e.target.value }))} placeholder="Arancel base ($ ARS)" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-bold" />
                        <button type="submit" className="w-full py-2.5 rounded-xl bg-teal-600 text-white font-bold">+ Guardar Prestación</button>
                    </form>
                    <div className="lg:col-span-2 bg-white dark:bg-slate-900/60 rounded-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-2.5">
                        <h3 className="text-sm font-extrabold">Prestaciones Activas ({services.length})</h3>
                        {services.length === 0 ? <p className="text-slate-400">Sin prestaciones cargadas aún.</p> : services.map(s => (
                            <div key={s.id} className="p-3 rounded-xl border border-slate-200/70 dark:border-slate-800 flex items-center justify-between">
                                <div>
                                    <span className="font-mono text-[11px] text-slate-400 mr-2">{s.code}</span>
                                    <span className="font-bold">{s.name}</span>
                                    <div className="text-[11px] text-slate-500">{s.specialty} · {s.durationMinutes} min</div>
                                </div>
                                <span className="font-mono font-extrabold text-teal-600">{fmt(s.basePrice)}</span>
                            </div>
                        ))}
                    </div>
                </div>
            ) : (
                <div className="space-y-4">
                    <div className="bg-white dark:bg-slate-900/60 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center gap-3">
                        <label className="font-bold text-slate-500">Desde:</label>
                        <input type="date" value={reportPeriod.dateFrom} onChange={e => setReportPeriod(p => ({ ...p, dateFrom: e.target.value }))} className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        <label className="font-bold text-slate-500">Hasta:</label>
                        <input type="date" value={reportPeriod.dateTo} onChange={e => setReportPeriod(p => ({ ...p, dateTo: e.target.value }))} className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800" />
                        <button type="button" onClick={() => loadAll(currentUser, reportPeriod)} className="px-4 py-1.5 rounded-xl bg-teal-600 text-white font-bold">Actualizar Reporte</button>
                    </div>
                    {report && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                            <section className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 space-y-2">
                                <h3 className="text-sm font-extrabold">Actividad, Ocupación y Ausentismo</h3>
                                <div className="grid grid-cols-2 gap-2 pt-1">
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Turnos totales: <strong>{report.activity.totalAppointments}</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Atendidos: <strong>{report.activity.byStatus.atendido} ({report.activity.attendanceRate}%)</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Ausentismo: <strong>{report.activity.byStatus.ausente} ({report.activity.absenteeismRate}%)</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Ocupación efectiva: <strong>{report.activity.occupancyRate}%</strong></div>
                                </div>
                            </section>
                            <section className="bg-white dark:bg-slate-900/60 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 space-y-2">
                                <h3 className="text-sm font-extrabold">Facturación vs Cobranza (Reconstruible)</h3>
                                <div className="grid grid-cols-2 gap-2 pt-1">
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Prestaciones: <strong>{fmt(report.financial.totalCharged)}</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Cobrado efectivo: <strong>{fmt(report.financial.totalCollected)}</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Saldo pendiente: <strong>{fmt(report.financial.totalPendingBalance)}</strong></div>
                                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950">Facturado ARCA: <strong>{fmt(report.financial.totalInvoicedArca)} ({report.financial.invoicedCount})</strong></div>
                                </div>
                                <div className="text-[11px] text-slate-500">
                                    Control de conciliación (Delta): <strong className="font-mono">{fmt(report.reconciliation.balanceCheckDelta)}</strong>
                                </div>
                            </section>
                        </div>
                    )}
                </div>
            )}

            {/* New Charge Modal */}
            {isChargeOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={closeNewChargeModal} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleCreateCharge} className="relative z-10 w-full max-w-lg bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-2xl space-y-3.5 max-h-[90vh] overflow-y-auto">
                        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                            <h3 className="text-sm font-extrabold">Registrar Prestación en Caja / Cuenta Corriente</h3>
                            <button type="button" onClick={closeNewChargeModal}><X className="h-4 w-4" /></button>
                        </div>
                        {chargeModalError && (
                            <div role="alert" className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
                                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                                <span>{chargeModalError}</span>
                            </div>
                        )}
                        <div className="space-y-1">
                            <select
                                aria-label="Paciente"
                                required
                                value={chargeForm.patientId}
                                onChange={e => {
                                    const p = patients.find(x => x.id === e.target.value);
                                    setChargeForm(prev => ({
                                        ...prev,
                                        patientId: e.target.value,
                                        // Informative only: NEVER overwrite manual coverageType when selecting a patient!
                                        obraSocial: prev.coverageType === "particular" ? "" : (p?.obraSocial || "")
                                    }));
                                }}
                                className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                            >
                                <option value="">Seleccionar paciente *</option>
                                {patients.map(p => <option key={p.id} value={p.id}>{p.name} (DNI {p.dni})</option>)}
                            </select>
                            {selectedChargePatient?.obraSocial && (
                                <p className="text-[11px] text-slate-500 px-1">
                                    Obra social en ficha (informativo): <strong>{selectedChargePatient.obraSocial}</strong> — no obliga ni cambia la modalidad de pago elegida.
                                </p>
                            )}
                        </div>
                        <select
                            aria-label="Prestación del catálogo"
                            value={chargeForm.serviceId}
                            onChange={e => {
                                const s = services.find(x => x.id === e.target.value);
                                setChargeForm(prev => ({
                                    ...prev,
                                    serviceId: e.target.value,
                                    serviceName: s ? s.name : prev.serviceName,
                                    totalAmount: s ? String(s.basePrice) : prev.totalAmount
                                }));
                            }}
                            className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                        >
                            <option value="">Prestación personalizada / Consulta</option>
                            {services.map(s => <option key={s.id} value={s.id}>{s.name} ({fmt(s.basePrice)})</option>)}
                        </select>
                        <input type="text" required value={chargeForm.serviceName} onChange={e => setChargeForm(p => ({ ...p, serviceName: e.target.value }))} placeholder="Descripción de prestación *" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="grid grid-cols-2 gap-2.5">
                            <select
                                aria-label="Modalidad de cobertura"
                                value={chargeForm.coverageType}
                                onChange={e => handleCoverageTypeChange(e.target.value)}
                                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-semibold"
                            >
                                <option value="particular">Particular</option>
                                <option value="mixto">Mixto (Cobertura + Copago)</option>
                                <option value="obra_social">Obra Social (convenio / explícito)</option>
                            </select>
                            <input type="number" min={1} required value={chargeForm.totalAmount} onChange={e => setChargeForm(p => ({ ...p, totalAmount: e.target.value }))} placeholder="Importe total ($)" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold" />
                        </div>
                        {chargeForm.coverageType === "particular" ? (
                            <div className="p-2.5 rounded-xl bg-teal-50/60 dark:bg-teal-950/20 border border-teal-200 dark:border-teal-900/50 text-[11px] text-teal-800 dark:text-teal-200 flex flex-wrap justify-between gap-2">
                                <span>Modalidad <strong>Particular</strong>: Cobertura OS <strong>{fmt(0)}</strong> · A cargo Paciente <strong>{fmt(chargeForm.totalAmount || 0)}</strong></span>
                                {Number(chargeForm.initialPayAmount) > 0 && Number(chargeForm.totalAmount) > 0 && (
                                    <span>Saldo tras cobro: <strong>{fmt(Math.max(0, Number(chargeForm.totalAmount) - Number(chargeForm.initialPayAmount)))}</strong></span>
                                )}
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 gap-2.5 p-2.5 rounded-xl bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50">
                                <input
                                    type="text"
                                    value={chargeForm.obraSocial}
                                    onChange={e => setChargeForm(p => ({ ...p, obraSocial: e.target.value }))}
                                    placeholder="Obra Social / Prepaga"
                                    className="col-span-2 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                                />
                                <input type="number" min={0} step="0.01" value={chargeForm.coverageAmount} onChange={e => setChargeForm(p => ({ ...p, coverageAmount: e.target.value }))} placeholder="Monto Obra Social ($)" className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                <input type="number" min={0} step="0.01" value={chargeForm.patientCopay} onChange={e => setChargeForm(p => ({ ...p, patientCopay: e.target.value }))} placeholder="Copago Paciente ($)" className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                <p className="col-span-2 text-[10px] text-amber-800 dark:text-amber-200">
                                    {matchedServiceRule
                                        ? `Convenio configurado para ${matchedServiceRule.obraSocial}: ${matchedServiceRule.coveragePercent ?? ""}% de cobertura automática si dejás los montos vacíos.`
                                        : "Sin convenio configurado para esta obra social: si dejás los montos vacíos, quedará como Pendiente determinar (sin inventar 50/50 ni 100%)."}
                                </p>
                            </div>
                        )}
                        <div className="grid grid-cols-2 gap-2.5">
                            <input type="number" min={0} value={chargeForm.initialPayAmount} onChange={e => setChargeForm(p => ({ ...p, initialPayAmount: e.target.value }))} placeholder="Cobro en el acto (opcional $)" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            <select value={chargeForm.initialPayMethod} onChange={e => setChargeForm(p => ({ ...p, initialPayMethod: e.target.value }))} className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option>Efectivo</option><option>Transferencia</option><option>Tarjeta de Débito</option><option>Tarjeta de Crédito</option><option>Obra Social</option>
                            </select>
                        </div>
                        <div className="flex justify-end gap-2 pt-2">
                            <button type="button" onClick={closeNewChargeModal} disabled={savingCharge} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold disabled:opacity-50">Cancelar</button>
                            <button type="submit" disabled={savingCharge} className="px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-bold disabled:opacity-50">
                                {savingCharge ? "Registrando..." : "Registrar"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Record Partial/Full Payment Modal */}
            {payTarget && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => { setPayTarget(null); setPayModalError(""); }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleRecordPayment} className="relative z-10 w-full max-w-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-3">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-extrabold">Registrar Cobro — Saldo {fmt(payTarget.balanceAmount)}</h3>
                            <button type="button" onClick={() => { setPayTarget(null); setPayModalError(""); }}><X className="h-4 w-4" /></button>
                        </div>
                        {payModalError && (
                            <div role="alert" className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold">{payModalError}</div>
                        )}
                        <input type="number" required min={1} max={payTarget.balanceAmount} step="0.01" value={payForm.amount} onChange={e => setPayForm(p => ({ ...p, amount: e.target.value }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-bold" />
                        <div className="grid grid-cols-2 gap-2">
                            <select value={payForm.method} onChange={e => setPayForm(p => ({ ...p, method: e.target.value }))} className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option>Efectivo</option><option>Transferencia</option><option>Tarjeta de Débito</option><option>Tarjeta de Crédito</option><option>Obra Social</option>
                            </select>
                            <select value={payForm.payerType} onChange={e => setPayForm(p => ({ ...p, payerType: e.target.value }))} className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                                <option value="paciente">Paciente</option><option value="obra_social">Obra Social</option>
                            </select>
                        </div>
                        <input type="text" value={payForm.reference} onChange={e => setPayForm(p => ({ ...p, reference: e.target.value }))} placeholder="N° comprobante / transferencia (opcional)" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => { setPayTarget(null); setPayModalError(""); }} disabled={savingPay} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold disabled:opacity-50">Cancelar</button>
                            <button type="submit" disabled={savingPay} className="px-4 py-2 rounded-xl bg-emerald-600 text-white font-bold disabled:opacity-50">
                                {savingPay ? "Guardando..." : "Confirmar Cobro"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Assign Explicit Coverage Modal */}
            {coverageTarget && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <div onClick={() => { setCoverageTarget(null); setCoverageModalError(""); }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
                    <form onSubmit={handleAssignCoverage} className="relative z-10 w-full max-w-md bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xl space-y-3">
                        <div className="flex items-center justify-between">
                            <h3 className="text-sm font-extrabold">Asignar Cobertura — Total {fmt(coverageTarget.totalAmount)}</h3>
                            <button type="button" onClick={() => { setCoverageTarget(null); setCoverageModalError(""); }}><X className="h-4 w-4" /></button>
                        </div>
                        {coverageModalError && (
                            <div role="alert" className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 font-semibold">{coverageModalError}</div>
                        )}
                        <select value={coverageForm.coverageType} onChange={e => setCoverageForm(p => ({ ...p, coverageType: e.target.value, coverageAmount: e.target.value === "particular" ? "" : p.coverageAmount, patientCopay: e.target.value === "particular" ? "" : p.patientCopay }))} className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                            <option value="particular">Particular (100% paciente · OS $0)</option>
                            <option value="obra_social">Obra Social (asignación explícita 100% OS)</option>
                            <option value="mixto">Mixto (indicar montos exactos)</option>
                        </select>
                        {coverageForm.coverageType !== "particular" && (
                            <input type="text" value={coverageForm.obraSocial} onChange={e => setCoverageForm(p => ({ ...p, obraSocial: e.target.value }))} placeholder="Obra Social / Prepaga" className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                        )}
                        {coverageForm.coverageType === "mixto" && (
                            <div className="grid grid-cols-2 gap-2">
                                <input type="number" required min={0} step="0.01" value={coverageForm.coverageAmount} onChange={e => setCoverageForm(p => ({ ...p, coverageAmount: e.target.value }))} placeholder="Cobertura OS ($)" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                                <input type="number" required min={0} step="0.01" value={coverageForm.patientCopay} onChange={e => setCoverageForm(p => ({ ...p, patientCopay: e.target.value }))} placeholder="Copago Paciente ($)" className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800" />
                            </div>
                        )}
                        <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => { setCoverageTarget(null); setCoverageModalError(""); }} disabled={savingCoverage} className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-800 font-bold disabled:opacity-50">Cancelar</button>
                            <button type="submit" disabled={savingCoverage} className="px-4 py-2 rounded-xl bg-amber-600 text-white font-bold disabled:opacity-50">
                                {savingCoverage ? "Guardando..." : "Guardar Cobertura"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Reused ARCA Invoice Modal */}
            {invoiceTarget && (
                <MedicalInvoiceModal
                    isOpen={Boolean(invoiceTarget)}
                    onClose={() => setInvoiceTarget(null)}
                    patient={patients.find(p => p.id === invoiceTarget.patientId) || { name: invoiceTarget.patientName, dni: "" }}
                    currentUser={currentUser}
                    defaultAmount={String(invoiceTarget.totalAmount)}
                    consultationReason={invoiceTarget.serviceName}
                    onSuccess={handleLinkArcaInvoice}
                />
            )}
        </div>
    );
}

export default function VitacoreAdministracionPage() {
    return (
        <Suspense fallback={<div className="p-8 text-center text-xs text-slate-400">Cargando administración y caja...</div>}>
            <AdministracionContent />
        </Suspense>
    );
}
