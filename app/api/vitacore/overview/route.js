import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'agenda_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const tenantId = auth.tenantId;
        const today = searchParams.get('date') || new Date().toISOString().split('T')[0];

        const [
            todayAppointments,
            activePatientsCount,
            professionalsCount,
            pendingBillingCount,
            todayConsultationsCount,
            upcomingFollowUps
        ] = await Promise.all([
            prisma.appointment.findMany({
                where: { userId: tenantId, date: today },
                orderBy: [{ time: 'asc' }]
            }),
            prisma.patient.count({ where: { userId: tenantId, status: { not: 'archived' } } }),
            prisma.vitacoreProfessionalProfile.count({ where: { userId: tenantId, status: 'active' } }),
            auth.canManageBilling
                ? prisma.vitacoreBillingRecord.count({ where: { userId: tenantId, paymentStatus: { in: ['pendiente', 'parcial'] } } })
                : Promise.resolve(0),
            auth.canViewClinical
                ? prisma.consultation.count({
                    where: {
                        patient: { userId: tenantId },
                        date: { startsWith: today },
                        status: { not: 'anulada' }
                    }
                })
                : Promise.resolve(0),
            auth.canViewClinical
                ? prisma.consultation.findMany({
                    where: {
                        patient: { userId: tenantId },
                        followUpDate: { gte: today },
                        status: 'cerrada'
                    },
                    include: {
                        patient: { select: { id: true, name: true, dni: true, phone: true } }
                    },
                    orderBy: { followUpDate: 'asc' },
                    take: 6
                })
                : Promise.resolve([])
        ]);

        const waitingRoom = todayAppointments
            .filter(a => a.status === 'en_espera' || a.status === 'en_atencion')
            .map(a => ({
                id: a.id,
                patientId: a.patientId,
                patientName: a.patientName,
                time: a.time,
                status: a.status,
                professionalName: a.professionalName,
                serviceName: a.serviceName || a.consultationType,
                arrivedAt: a.arrivedAt,
                waitMinutes: a.arrivedAt
                    ? Math.max(0, Math.round((Date.now() - new Date(a.arrivedAt).getTime()) / 60000))
                    : 0
            }));

        const metrics = {
            todayTotal: todayAppointments.length,
            todayWaiting: todayAppointments.filter(a => a.status === 'en_espera').length,
            todayInCare: todayAppointments.filter(a => a.status === 'en_atencion').length,
            todayAttended: todayAppointments.filter(a => a.status === 'atendido').length,
            todayConfirmed: todayAppointments.filter(a => a.status === 'confirmado').length,
            todayAbsent: todayAppointments.filter(a => a.status === 'ausente').length,
            todayCancelled: todayAppointments.filter(a => a.status === 'cancelado').length,
            activePatientsCount,
            professionalsCount,
            pendingBillingCount: auth.canManageBilling ? pendingBillingCount : null,
            todayConsultationsCount: auth.canViewClinical ? todayConsultationsCount : null
        };

        return NextResponse.json({
            success: true,
            date: today,
            role: session.role,
            capabilities: {
                canViewClinical: auth.canViewClinical,
                canWriteClinical: auth.canWriteClinical,
                canManageBilling: auth.canManageBilling
            },
            metrics,
            waitingRoom,
            todayAppointments,
            upcomingFollowUps: upcomingFollowUps.map(c => ({
                consultationId: c.id,
                patientId: c.patient?.id,
                patientName: c.patient?.name,
                patientPhone: c.patient?.phone,
                followUpDate: c.followUpDate,
                followUpNotes: c.followUpNotes,
                professionalName: c.professionalName
            }))
        });
    } catch (error) {
        console.error('Error in /api/vitacore/overview GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
