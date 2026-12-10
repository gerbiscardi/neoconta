import { NextResponse } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { aiOperationLimiter, rateLimitResponse } from '@/lib/rateLimit';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';
import { buildMinimizedClinicalPrompt, wrapSafeAiResponse } from '@/lib/vitacore/aiSafety';

export async function POST(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, patientId, action, patient: incomingPatient, draftText, reason, prescription, observations } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'clinical_ai');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const limitCheck = aiOperationLimiter.check(`vitacore-ai:${auth.tenantId}`);
        if (!limitCheck.allowed) {
            return rateLimitResponse(limitCheck, 'Has superado el límite temporal de consultas clínicas asistidas por IA.');
        }

        if (!['summary', 'soep', 'patient_instructions'].includes(action)) {
            return NextResponse.json({ error: 'Acción de IA no válida.' }, { status: 400 });
        }

        if (action === 'soep' && (!draftText || !String(draftText).trim())) {
            return NextResponse.json({ error: 'El borrador de observaciones es requerido.' }, { status: 400 });
        }

        // Load authoritative patient + consultations from Prisma when patientId is supplied (scoped to tenant)
        let dbPatient = null;
        if (patientId) {
            dbPatient = await prisma.patient.findFirst({
                where: { id: String(patientId), userId: auth.tenantId },
                include: {
                    consultations: {
                        where: { status: { not: 'anulada' }, isError: false },
                        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
                        take: 20
                    }
                }
            });
            if (!dbPatient) {
                return NextResponse.json({ error: 'Paciente no encontrado en esta organización.' }, { status: 404 });
            }
        }

        const effectivePatient = dbPatient || incomingPatient || null;
        const effectiveConsultations = dbPatient?.consultations || incomingPatient?.consultations || [];

        if (action === 'summary' && (!effectivePatient || !Array.isArray(effectiveConsultations))) {
            return NextResponse.json({ error: 'Se requiere información clínica del paciente para resumir.' }, { status: 400 });
        }

        const apiKey = process.env.GEMINI_API_KEY;
        if (!apiKey || apiKey.trim() === '') {
            return NextResponse.json({
                error: 'La API Key de Gemini (GEMINI_API_KEY) no está configurada en el servidor.'
            }, { status: 503 });
        }

        const { prompt, minimizedFields, recordsSentCount } = buildMinimizedClinicalPrompt({
            action,
            patient: effectivePatient,
            consultations: effectiveConsultations,
            draftText,
            reason,
            prescription,
            observations
        });

        const ai = new GoogleGenerativeAI(apiKey);
        const model = ai.getGenerativeModel({ model: 'gemini-2.5-flash' });

        const result = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' }
        });

        const responseText = result.response.text().trim();
        let parsedData;
        try {
            parsedData = JSON.parse(responseText);
        } catch {
            return NextResponse.json({ error: 'Respuesta estructurada inválida del proveedor de IA.' }, { status: 502 });
        }

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: `ai.assist_${action}`,
            entityType: 'clinical_ai',
            entityId: patientId || 'draft',
            patientId: patientId || null,
            details: {
                minimizedFields,
                recordsSentCount,
                piiStripped: true,
                requiresHumanApproval: true
            },
            request
        });

        return NextResponse.json(wrapSafeAiResponse(action, parsedData, { minimizedFields }));
    } catch (error) {
        console.error('Error in /api/vitacore/ai:', error);
        return NextResponse.json({ error: error.message || 'Error en el servicio de IA clínica.' }, { status: 500 });
    }
}
