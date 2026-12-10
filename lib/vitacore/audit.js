import prisma from '../db.js';
import { getClientIp } from '../rateLimit.js';

/**
 * Records an immutable audit trail entry in `VitacoreAuditLog`.
 */
export async function logVitacoreAudit({
    tenantId,
    session,
    action,
    entityType,
    entityId,
    patientId = null,
    details = null,
    request = null
}) {
    try {
        const ipAddress = request ? getClientIp(request) : null;
        await prisma.vitacoreAuditLog.create({
            data: {
                userId: String(tenantId),
                actorId: String(session?.id || session?.userId || 'system'),
                actorName: session?.nombre ? String(session.nombre) : null,
                actorRole: String(session?.role || 'system'),
                action: String(action),
                entityType: String(entityType),
                entityId: String(entityId),
                patientId: patientId ? String(patientId) : null,
                detailsJson: details ? JSON.stringify(details) : null,
                ipAddress
            }
        });
    } catch (err) {
        console.error('VITACORE_AUDIT_LOG_ERROR:', err.message);
    }
}
