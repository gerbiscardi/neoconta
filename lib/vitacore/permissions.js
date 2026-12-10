import fs from 'fs/promises';
import prisma from '../db.js';
import { authorizeTenantAccess, getUsersJsonPath } from '../auth.js';

export const VITACORE_CAPABILITIES = {
    // Clinical data & acts (NEVER accessible to commercial SaaS owner, receptionists, or pure billing admins)
    clinical_read: ['cliente', 'admin', 'user', 'vitacore-professional'],
    clinical_write: ['cliente', 'admin', 'user', 'vitacore-professional'],
    prescribe: ['cliente', 'admin', 'user', 'vitacore-professional'],
    order_studies: ['cliente', 'admin', 'user', 'vitacore-professional'],
    clinical_ai: ['cliente', 'admin', 'user', 'vitacore-professional'],

    // Patient administrative/demographics management
    patient_demographics_read: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'],
    patient_demographics_write: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist'],
    patient_archive: ['cliente', 'admin', 'user', 'vitacore-professional'],

    // Scheduling & waiting room
    agenda_read: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'],
    agenda_write: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'],
    schedule_config: ['cliente', 'admin', 'user', 'vitacore-admin'],

    // Billing, cash register, tariffs & ARCA linking (NO clinical access required)
    billing_read: ['cliente', 'admin', 'user', 'vitacore-admin', 'vitacore-receptionist'],
    billing_write: ['cliente', 'admin', 'user', 'vitacore-admin', 'vitacore-receptionist'],
    billing_catalog_manage: ['cliente', 'admin', 'user', 'vitacore-admin'],
    reports_read: ['cliente', 'admin', 'user', 'vitacore-admin'],

    // Team & clinic configuration
    team_read: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'],
    team_manage: ['cliente', 'admin', 'user', 'vitacore-admin'],
    clinic_config_read: ['cliente', 'admin', 'user', 'vitacore-professional', 'vitacore-receptionist', 'vitacore-admin'],
    clinic_config_manage: ['cliente', 'admin', 'user', 'vitacore-admin'],
    audit_read: ['cliente', 'admin', 'user', 'vitacore-admin']
};

/**
 * Normalizes a DNI string to digits only for reliable duplicate detection.
 */
export function normalizeDni(dni) {
    return String(dni || '').replace(/[^0-9]/g, '').trim();
}

/**
 * Authorizes a session against a specific Vitacore capability and tenant.
 * Enforces strict separation between:
 * - Commercial SaaS `owner` (NO ordinary access to clinical health records)
 * - `vitacore-receptionist` (demographics & agenda, NO clinical records)
 * - `vitacore-admin` (billing, cash, config & reports, NO clinical records)
 * - `vitacore-professional` (clinical acts scoped to own clinic & effective permissions)
 * - Clinic owner (`cliente` / `admin` / `user`)
 */
export function authorizeVitacoreAccess(session, requestedUserId, capability) {
    if (!session) {
        return { authorized: false, status: 401, error: 'No autenticado. Por favor inicia sesión.' };
    }

    // SaaS Commercial Owner must NOT have ordinary access to clinical health data
    if (session.role === 'owner') {
        return {
            authorized: false,
            status: 403,
            error: 'El rol comercial Owner de NeoConta no tiene acceso ordinario a información sanitaria ni operativa de consultorios.'
        };
    }

    const allowedRoles = VITACORE_CAPABILITIES[capability];
    if (!allowedRoles) {
        return { authorized: false, status: 500, error: `Capacidad Vitacore desconocida: ${capability}` };
    }

    const auth = authorizeTenantAccess(session, requestedUserId, { allowedRoles });
    if (!auth.authorized) {
        return auth;
    }

    return {
        authorized: true,
        tenantId: auth.tenantId,
        role: session.role,
        canViewClinical: VITACORE_CAPABILITIES.clinical_read.includes(session.role),
        canWriteClinical: VITACORE_CAPABILITIES.clinical_write.includes(session.role),
        canManageBilling: VITACORE_CAPABILITIES.billing_write.includes(session.role)
    };
}

async function readLegacyUserMeta(userId) {
    try {
        const raw = await fs.readFile(getUsersJsonPath(), 'utf-8');
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return null;
        return list.find(u => u && u.id === userId) || null;
    } catch {
        return null;
    }
}

/**
 * Resolves the authoritative, server-verified clinical actor identity for clinical notes,
 * prescriptions, and medical orders.
 *
 * Security guarantees:
 * 1. NEVER trusts prescriber name, matricula, specialty, or CUIT from the browser payload.
 * 2. Rejects any attempt to supply a `requestedProfessionalId` different from the authenticated `session.id`
 *    when acting as a prescriber or clinical signer (prevents identity impersonation).
 * 3. Validates `VitacoreProfessionalProfile` effective permissions (`canPrescribe`, `canOrderStudies`,
 *    `canSignClinicalNotes`, `status === 'active'`).
 */
export async function resolveVerifiedClinicalActor(session, tenantId, {
    requestedProfessionalId = null,
    requirePrescribe = false,
    requireOrderStudies = false,
    requireSignClinical = false,
    requireMatricula = false
} = {}) {
    if (!session || !session.id) {
        return { ok: false, status: 401, error: 'Sesión clínica no válida.' };
    }

    // Prevent browser from impersonating another professional as prescriber / author
    if (
        requestedProfessionalId &&
        String(requestedProfessionalId).trim() !== '' &&
        String(requestedProfessionalId).trim() !== String(session.id)
    ) {
        return {
            ok: false,
            status: 403,
            error: 'No se permite atribuir actos clínicos o prescripciones a un profesional distinto del usuario autenticado.'
        };
    }

    const [profile, dbUser, userConfig, legacyMeta] = await Promise.all([
        prisma.vitacoreProfessionalProfile.findUnique({ where: { accountId: String(session.id) } }).catch(() => null),
        prisma.user.findUnique({
            where: { id: String(session.id) },
            select: { id: true, nombre: true, email: true, role: true, parentId: true, status: true }
        }),
        prisma.userConfig.findUnique({ where: { userId: String(tenantId) } }).catch(() => null),
        readLegacyUserMeta(String(session.id))
    ]);

    if (!dbUser || dbUser.status !== 'active') {
        return { ok: false, status: 403, error: 'Cuenta profesional inactiva o no encontrada.' };
    }

    if (profile && profile.userId !== String(tenantId)) {
        return { ok: false, status: 403, error: 'El perfil profesional no pertenece a esta organización.' };
    }

    if (profile && profile.status !== 'active') {
        return { ok: false, status: 403, error: 'El perfil profesional se encuentra suspendido o inactivo.' };
    }

    // Enforce granular clinical permissions from authoritative profile
    if (requirePrescribe && profile && profile.canPrescribe === false) {
        return { ok: false, status: 403, error: 'Este profesional no posee habilitación para emitir indicaciones/recetas.' };
    }
    if (requireOrderStudies && profile && profile.canOrderStudies === false) {
        return { ok: false, status: 403, error: 'Este profesional no posee habilitación para emitir órdenes de estudios.' };
    }
    if (requireSignClinical && profile && profile.canSignClinicalNotes === false) {
        return { ok: false, status: 403, error: 'Este profesional no posee habilitación para firmar o cerrar evoluciones clínicas.' };
    }

    let medicalDetails = {};
    if (userConfig?.medicalDetails) {
        try {
            medicalDetails = JSON.parse(userConfig.medicalDetails);
        } catch {
            medicalDetails = {};
        }
    }

    const matricula = String(
        profile?.matricula ||
        legacyMeta?.matricula ||
        (dbUser.id === tenantId ? medicalDetails.matricula : '') ||
        ''
    ).trim();

    const specialty = String(
        profile?.specialty ||
        legacyMeta?.specialty ||
        (dbUser.id === tenantId ? medicalDetails.specialty : '') ||
        'medicina_general'
    ).trim();

    const cuit = String(
        profile?.cuit ||
        legacyMeta?.cuit ||
        (dbUser.id === tenantId ? userConfig?.cuit : '') ||
        ''
    ).trim();

    const signatureUrl = profile?.signatureUrl || legacyMeta?.signature || null;

    if (requireMatricula && !matricula) {
        return {
            ok: false,
            status: 422,
            error: 'Matrícula profesional requerida en el perfil del profesional para emitir este documento.'
        };
    }

    return {
        ok: true,
        actor: {
            id: dbUser.id,
            nombre: profile?.nombre || dbUser.nombre,
            email: dbUser.email,
            role: dbUser.role,
            isClinicDirector: ['cliente', 'admin', 'user'].includes(dbUser.role),
            specialty,
            matricula,
            matriculaTipo: profile?.matriculaTipo || 'MP',
            matriculaJurisdiccion: profile?.matriculaJurisdiccion || '',
            matriculaVerified: profile?.matriculaVerified === true,
            cuit,
            signatureUrl,
            canPrescribe: profile ? profile.canPrescribe !== false : true,
            canOrderStudies: profile ? profile.canOrderStudies !== false : true,
            canSignClinicalNotes: profile ? profile.canSignClinicalNotes !== false : true,
            canCoverOtherProfessionals: profile
                ? profile.canCoverOtherProfessionals === true
                : ['cliente', 'admin', 'user'].includes(dbUser.role)
        }
    };
}

/**
 * Strips private clinical fields from a patient record for non-clinical roles
 * (receptionist, billing administrator).
 */
export function sanitizePatientForRole(patient, role) {
    if (!patient) return null;
    const canSeeClinical = VITACORE_CAPABILITIES.clinical_read.includes(role);
    if (canSeeClinical) {
        return patient;
    }

    return {
        id: patient.id,
        userId: patient.userId,
        name: patient.name,
        dni: patient.dni,
        birthDate: patient.birthDate,
        sex: patient.sex || null,
        phone: patient.phone,
        email: patient.email,
        address: patient.address || null,
        emergencyContact: patient.emergencyContact || null,
        obraSocial: patient.obraSocial,
        affiliateNumber: patient.affiliateNumber,
        consentStatus: patient.consentStatus || 'pendiente',
        status: patient.status || 'active',
        createdAt: patient.createdAt,
        updatedAt: patient.updatedAt,
        consultations: [],
        prescriptions: [],
        medicalOrders: [],
        clinicalAccessRestricted: true
    };
}
