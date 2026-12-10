import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { getDataRoot } from '../dataPaths.js';

const inProcessQueues = new Map();
const STALE_LOCK_MS = 30 * 1000;

function sanitizeLockKey(key) {
    return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 32);
}

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Serializes critical Vitacore operations (concurrent appointment booking / rescheduling,
 * concurrent partial payments, and migrations) both in-process (FIFO promise chain)
 * and across OS processes (atomic O_CREAT | O_EXCL lockfile under `<dataRoot>/.vitacore_locks`).
 */
export async function withVitacoreLock(lockKey, fn, { timeoutMs = 15000 } = {}) {
    const cleanKey = sanitizeLockKey(lockKey);

    // 1. In-process FIFO serialization
    const prev = inProcessQueues.get(cleanKey) || Promise.resolve();
    let releaseInProcess;
    const current = new Promise(resolve => {
        releaseInProcess = resolve;
    });
    const chained = prev.then(() => current);
    inProcessQueues.set(cleanKey, chained);

    await prev;

    const locksDir = path.join(getDataRoot(), '.vitacore_locks');
    const lockFile = path.join(locksDir, `${cleanKey}.lock`);
    let fileLockAcquired = false;

    try {
        await fs.mkdir(locksDir, { recursive: true });
        const deadline = Date.now() + timeoutMs;

        while (!fileLockAcquired) {
            try {
                const handle = await fs.open(lockFile, 'wx');
                try {
                    await handle.writeFile(JSON.stringify({
                        pid: process.pid,
                        key: lockKey,
                        acquiredAt: new Date().toISOString()
                    }), 'utf-8');
                } finally {
                    await handle.close();
                }
                fileLockAcquired = true;
            } catch (err) {
                if (err.code !== 'EEXIST') throw err;

                // Clean up stale lock only if older than STALE_LOCK_MS
                try {
                    const stat = await fs.stat(lockFile);
                    if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
                        await fs.unlink(lockFile).catch(() => {});
                        continue;
                    }
                } catch {
                    // Lock already disappeared
                    continue;
                }

                if (Date.now() >= deadline) {
                    const timeoutErr = new Error('Operación concurrente en curso; reintentá en unos instantes.');
                    timeoutErr.status = 423;
                    throw timeoutErr;
                }
                await sleep(15 + Math.floor(Math.random() * 25));
            }
        }

        return await fn();
    } finally {
        if (fileLockAcquired) {
            await fs.unlink(lockFile).catch(() => {});
        }
        releaseInProcess();
        if (inProcessQueues.get(cleanKey) === chained) {
            inProcessQueues.delete(cleanKey);
        }
    }
}
