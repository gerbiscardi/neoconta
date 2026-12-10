import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { buildReconstructibleReport } from '@/lib/vitacore/billingEngine';

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'reports_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const tenantId = auth.tenantId;
        const today = new Date().toISOString().split('T')[0];
        const firstOfMonth = `${today.slice(0, 7)}-01`;
        const dateFrom = searchParams.get('dateFrom') || firstOfMonth;
        const dateTo = searchParams.get('dateTo') || today;
        const professionalId = searchParams.get('professionalId') || null;

        const [appointments, billingRecords] = await Promise.all([
            prisma.appointment.findMany({
                where: {
                    userId: tenantId,
                    date: { gte: dateFrom, lte: dateTo },
                    ...(professionalId ? { professionalId } : {})
                },
                orderBy: [{ date: 'asc' }, { time: 'asc' }]
            }),
            prisma.vitacoreBillingRecord.findMany({
                where: {
                    userId: tenantId,
                    date: { gte: dateFrom, lte: dateTo },
                    ...(professionalId ? { professionalId } : {})
                },
                orderBy: [{ date: 'asc' }]
            })
        ]);

        const report = buildReconstructibleReport({ appointments, billingRecords });

        return NextResponse.json({
            success: true,
            period: { dateFrom, dateTo, professionalId },
            report
        });
    } catch (error) {
        console.error('Error in /api/vitacore/reports GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
