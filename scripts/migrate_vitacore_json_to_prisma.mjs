import fs from 'fs/promises';
import path from 'path';
import {
    migrateAllVitacoreJsonToPrisma,
    migrateTenantVitacoreJsonToPrisma,
    rollbackVitacoreMigration
} from '../lib/vitacore/migrationService.js';
import { getDataRoot } from '../lib/dataPaths.js';

function parseArgs(argv) {
    const args = { dryRun: false, tenant: null, rollback: null, manifest: null };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dry-run') args.dryRun = true;
        else if (a === '--tenant' && argv[i + 1]) args.tenant = argv[++i];
        else if (a === '--rollback' && argv[i + 1]) args.rollback = argv[++i];
        else if (a === '--manifest' && argv[i + 1]) args.manifest = argv[++i];
    }
    return args;
}

async function backupSqliteIfPossible(backupDir) {
    const dbUrl = process.env.DATABASE_URL || 'file:./prisma/neoconta.db';
    if (!dbUrl.startsWith('file:')) return null;
    const relPath = dbUrl.slice('file:'.length);
    const dbAbs = path.isAbsolute(relPath) ? relPath : path.resolve(process.cwd(), relPath.replace(/^\.\//, ''));
    try {
        await fs.access(dbAbs);
        await fs.mkdir(backupDir, { recursive: true });
        const dest = path.join(backupDir, `neoconta_pre_vitacore_migration_${Date.now()}.db`);
        await fs.copyFile(dbAbs, dest);
        return dest;
    } catch {
        return null;
    }
}

async function main() {
    const args = parseArgs(process.argv);
    const backupDir = path.join(getDataRoot(), 'migration_backups');

    if (args.rollback) {
        console.log(`[Vitacore Migration] Ejecutando rollback desde manifiesto: ${args.rollback}`);
        const res = await rollbackVitacoreMigration(path.resolve(args.rollback));
        console.log(JSON.stringify(res, null, 2));
        return;
    }

    let dbBackupPath = null;
    if (!args.dryRun) {
        dbBackupPath = await backupSqliteIfPossible(backupDir);
        if (dbBackupPath) {
            console.log(`[Vitacore Migration] Respaldo SQLite creado en: ${dbBackupPath}`);
        }
    }

    const manifestPath = args.manifest
        ? path.resolve(args.manifest)
        : path.join(backupDir, `vitacore_migration_manifest_${Date.now()}.json`);

    let result;
    if (args.tenant) {
        const tenantReport = await migrateTenantVitacoreJsonToPrisma(args.tenant, { dryRun: args.dryRun });
        result = {
            version: '4.0.0',
            dryRun: args.dryRun,
            executedAt: new Date().toISOString(),
            dbBackupPath,
            tenantsProcessed: 1,
            tenants: [tenantReport]
        };
        if (!args.dryRun) {
            await fs.mkdir(path.dirname(manifestPath), { recursive: true });
            await fs.writeFile(manifestPath, JSON.stringify(result, null, 2), 'utf-8');
        }
    } else {
        result = await migrateAllVitacoreJsonToPrisma({
            dryRun: args.dryRun,
            manifestPath: args.dryRun ? null : manifestPath
        });
        result.dbBackupPath = dbBackupPath;
    }

    result.manifestPath = args.dryRun ? null : manifestPath;
    console.log(JSON.stringify(result, null, 2));
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('[Vitacore Migration] ERROR:', err);
        process.exit(1);
    });
