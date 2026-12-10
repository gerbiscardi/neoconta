import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'audit_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const limit = Math.min(200, Math.max(1, parseInt(searchParams.get('limit') || '50', 10)));
        const entityType = searchParams.get('entityType') || null;
        const patientId = searchParams.get('patientId') || null;

        const logs = await prisma.vitacoreAuditLog.findMany({
            where: {
                userId: auth.tenantId,
                ...(entityType ? { entityType } : {}),
                ...(patientId ? { patientId } : {})
            },
            orderBy: { createdAt: 'desc' },
            take: limit
        });

        return NextResponse.json({
            success: true,
            logs: logs.map(l => ({
                ...l,
                details: l.detailsJson ? (() => { try { return JSON.parse(l.detailsJson); } catch { return null; } })() : null
            }))
        });
    } catch (error) {
        console.error('Error in /api/vitacore/audit GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
