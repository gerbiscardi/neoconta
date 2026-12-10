import { NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { getServerSession } from '@/lib/auth';
import { authorizeVitacoreAccess } from '@/lib/vitacore/permissions';
import { logVitacoreAudit } from '@/lib/vitacore/audit';

const DEFAULT_LOCATIONS = [
    { id: 'sede_principal', name: 'Sede Principal', address: '' }
];

const DEFAULT_RESOURCES = [
    { id: 'consultorio_1', name: 'Consultorio 1', locationId: 'sede_principal', type: 'consultorio' }
];

function parseJson(str, fallback) {
    if (!str) return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

export async function GET(request) {
    try {
        const session = await getServerSession(request);
        const { searchParams } = new URL(request.url);
        const auth = authorizeVitacoreAccess(session, searchParams.get('userId'), 'clinic_config_read');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }

        const [config, userConfig] = await Promise.all([
            prisma.vitacoreClinicConfig.findUnique({ where: { userId: auth.tenantId } }),
            prisma.userConfig.findUnique({ where: { userId: auth.tenantId } })
        ]);

        const hydrated = {
            userId: auth.tenantId,
            clinicName: config?.clinicName || userConfig?.razonSocial || 'Mi Consultorio',
            enabledSpecialties: parseJson(config?.enabledSpecialtiesJson, ['medicina_general']),
            customTemplates: parseJson(config?.customTemplatesJson, []),
            locations: parseJson(config?.locationsJson, DEFAULT_LOCATIONS),
            resources: parseJson(config?.resourcesJson, DEFAULT_RESOURCES),
            defaultSlotDuration: config?.defaultSlotDuration || 30,
            allowOverbooking: config?.allowOverbooking === true,
            regulatoryAdapterStatus: config?.regulatoryAdapterStatus || 'no_homologado_interno'
        };

        return NextResponse.json({ success: true, config: hydrated });
    } catch (error) {
        console.error('Error in /api/vitacore/clinic-config GET:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}

export async function PUT(request) {
    try {
        const session = await getServerSession(request);
        const body = await request.json();
        const { userId, config } = body || {};

        const auth = authorizeVitacoreAccess(session, userId, 'clinic_config_manage');
        if (!auth.authorized) {
            return NextResponse.json({ error: auth.error }, { status: auth.status });
        }
        if (!config || typeof config !== 'object') {
            return NextResponse.json({ error: 'config es requerido' }, { status: 400 });
        }

        const enabledSpecialties = Array.isArray(config.enabledSpecialties) && config.enabledSpecialties.length > 0
            ? config.enabledSpecialties.map(s => String(s).trim()).filter(Boolean)
            : ['medicina_general'];

        // Validate custom specialty templates have version + id + fields
        const customTemplates = Array.isArray(config.customTemplates)
            ? config.customTemplates
                .filter(t => t && t.id && t.name)
                .map(t => ({
                    id: String(t.id).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_'),
                    name: String(t.name).trim(),
                    version: String(t.version || '1.0'),
                    fields: Array.isArray(t.fields)
                        ? t.fields
                            .filter(f => f && f.key && f.label)
                            .map(f => ({
                                key: String(f.key).trim().replace(/[^a-zA-Z0-9_]/g, '_'),
                                label: String(f.label).trim(),
                                type: ['text', 'textarea', 'number', 'select', 'checkbox'].includes(f.type) ? f.type : 'text',
                                options: Array.isArray(f.options) ? f.options.map(String) : [],
                                unit: f.unit ? String(f.unit) : ''
                            }))
                        : []
                }))
            : undefined;

        const locations = Array.isArray(config.locations) && config.locations.length > 0
            ? config.locations.filter(l => l && l.id && l.name)
            : undefined;

        const resources = Array.isArray(config.resources)
            ? config.resources.filter(r => r && r.id && r.name)
            : undefined;

        const existing = await prisma.vitacoreClinicConfig.findUnique({ where: { userId: auth.tenantId } });

        const saved = await prisma.vitacoreClinicConfig.upsert({
            where: { userId: auth.tenantId },
            create: {
                userId: auth.tenantId,
                clinicName: config.clinicName ? String(config.clinicName).trim() : null,
                enabledSpecialtiesJson: JSON.stringify(enabledSpecialties),
                customTemplatesJson: customTemplates ? JSON.stringify(customTemplates) : JSON.stringify([]),
                locationsJson: locations ? JSON.stringify(locations) : JSON.stringify(DEFAULT_LOCATIONS),
                resourcesJson: resources ? JSON.stringify(resources) : JSON.stringify(DEFAULT_RESOURCES),
                defaultSlotDuration: Math.max(5, Math.min(240, Number(config.defaultSlotDuration) || 30)),
                allowOverbooking: config.allowOverbooking === true,
                regulatoryAdapterStatus: 'no_homologado_interno'
            },
            update: {
                ...(config.clinicName !== undefined && { clinicName: String(config.clinicName).trim() }),
                enabledSpecialtiesJson: JSON.stringify(enabledSpecialties),
                ...(customTemplates !== undefined && { customTemplatesJson: JSON.stringify(customTemplates) }),
                ...(locations !== undefined && { locationsJson: JSON.stringify(locations) }),
                ...(resources !== undefined && { resourcesJson: JSON.stringify(resources) }),
                ...(config.defaultSlotDuration !== undefined && {
                    defaultSlotDuration: Math.max(5, Math.min(240, Number(config.defaultSlotDuration) || 30))
                }),
                ...(config.allowOverbooking !== undefined && { allowOverbooking: config.allowOverbooking === true })
            }
        });

        await logVitacoreAudit({
            tenantId: auth.tenantId,
            session,
            action: 'clinic_config.update',
            entityType: 'clinic_config',
            entityId: saved.id,
            details: { enabledSpecialties, customTemplatesCount: customTemplates?.length ?? parseJson(existing?.customTemplatesJson, []).length },
            request
        });

        return NextResponse.json({
            success: true,
            config: {
                userId: auth.tenantId,
                clinicName: saved.clinicName,
                enabledSpecialties: parseJson(saved.enabledSpecialtiesJson, ['medicina_general']),
                customTemplates: parseJson(saved.customTemplatesJson, []),
                locations: parseJson(saved.locationsJson, DEFAULT_LOCATIONS),
                resources: parseJson(saved.resourcesJson, DEFAULT_RESOURCES),
                defaultSlotDuration: saved.defaultSlotDuration,
                allowOverbooking: saved.allowOverbooking,
                regulatoryAdapterStatus: saved.regulatoryAdapterStatus
            }
        });
    } catch (error) {
        console.error('Error in /api/vitacore/clinic-config PUT:', error);
        return NextResponse.json({ error: 'Error interno del servidor' }, { status: 500 });
    }
}
