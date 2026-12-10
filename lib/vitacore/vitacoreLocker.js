import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { getDataRoot } from '../dataPaths.js';

const inProcessQueues = new Map();
const DEFAULT_LEASE_MS = 30 * 1000;
const DEFAULT_HEARTBEAT_MS = 5 * 1000;
const CORRUPT_GRACE_MS = 5 * 1000;

function sanitizeLockKey(key) {
    return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 32);
}

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Checks whether an OS process with the given PID is currently alive.
 * Uses signal 0 (no signal delivered; throws ESRCH when process does not exist,
 * returns true or EPERM when process exists).
 */
export function isPidAlive(pid) {
    const num = Number(pid);
    if (!Number.isInteger(num) || num <= 0) return false;
    try {
        process.kill(num, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

async function readLockMetadata(lockFile) {
    try {
        const raw = await fs.readFile(lockFile, 'utf-8');
        if (!raw || !raw.trim()) return { empty: true, data: null };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return { empty: true, data: null };
        return { empty: false, data: parsed };
    } catch (err) {
        if (err.code === 'ENOENT') return { missing: true, data: null };
        return { empty: true, data: null };
    }
}

async function refreshLockLease(lockFile, payload, leaseMs) {
    const current = await readLockMetadata(lockFile);
    if (current.missing || !current.data || current.data.token !== payload.token) {
        return false;
    }
    const nowMs = Date.now();
    const updated = {
        ...payload,
        heartbeatAt: new Date(nowMs).toISOString(),
        heartbeatMs: nowMs,
        expiresAt: nowMs + leaseMs
    };
    const serialized = JSON.stringify(updated);
    // Open with 'r+' (NEVER creates a new file if already unlinked)
    let handle;
    try {
        handle = await fs.open(lockFile, 'r+');
        await handle.truncate(0);
        await handle.write(serialized, 0, 'utf-8');
        const nowDate = new Date(nowMs);
        await handle.utimes(nowDate, nowDate).catch(() => {});
        return true;
    } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
    } finally {
        if (handle) await handle.close().catch(() => {});
    }
}

/**
 * Determines whether an existing lockfile can be safely reclaimed.
 *
 * Strict liveness invariant:
 * - NEVER reclaim a lock belonging to an active OS process on this host,
 *   regardless of how long the operation has been running (>30s, minutes, etc.).
 * - Only reclaim if:
 *   (a) Same host and the owner PID is verified dead (`!isPidAlive(pid)`), OR
 *   (b) Different host AND both `expiresAt` and mtime have passed `leaseMs`, OR
 *   (c) Lockfile is empty/unparseable beyond `CORRUPT_GRACE_MS` (crash during creation).
 */
async function tryReclaimDeadLock(lockFile, leaseMs) {
    let stat;
    try {
        stat = await fs.stat(lockFile);
    } catch {
        return true; // Already removed
    }

    const meta = await readLockMetadata(lockFile);
    if (meta.missing) return true;

    const nowMs = Date.now();
    if (meta.empty || !meta.data) {
        if (nowMs - stat.mtimeMs > CORRUPT_GRACE_MS) {
            await fs.unlink(lockFile).catch(() => {});
            return true;
        }
        return false;
    }

    const { pid, hostname, token, expiresAt } = meta.data;
    const localHost = os.hostname();
    const sameHost = !hostname || hostname === localHost;

    if (sameHost) {
        // Active process on this host -> NEVER steal its lock!
        if (isPidAlive(pid)) {
            return false;
        }
        // Owner PID is confirmed dead -> verify lock token didn't change before unlinking
        const recheck = await readLockMetadata(lockFile);
        if (!recheck.missing && recheck.data && recheck.data.token === token && !isPidAlive(recheck.data.pid)) {
            await fs.unlink(lockFile).catch(() => {});
            return true;
        }
        return false;
    }

    // Remote host (shared FS): require BOTH expired lease and stale mtime
    const leaseExpired = typeof expiresAt === 'number' && nowMs > expiresAt;
    const mtimeStale = nowMs - stat.mtimeMs > leaseMs;
    if (leaseExpired && mtimeStale) {
        const recheck = await readLockMetadata(lockFile);
        if (!recheck.missing && recheck.data && recheck.data.token === token) {
            await fs.unlink(lockFile).catch(() => {});
            return true;
        }
    }
    return false;
}

/**
 * Serializes critical Vitacore operations (concurrent appointment booking / rescheduling,
 * concurrent partial payments, and migrations) both in-process (FIFO promise chain)
 * and across OS processes (atomic O_CREAT | O_EXCL lockfile under `<dataRoot>/.vitacore_locks`),
 * with automatic lease renewal heartbeat and strict live-PID protection.
 */
export async function withVitacoreLock(
    lockKey,
    fn,
    {
        timeoutMs = 15000,
        leaseMs = DEFAULT_LEASE_MS,
        heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS
    } = {}
) {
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
    const lockToken = crypto.randomUUID();
    let fileLockAcquired = false;
    let heartbeatTimer = null;
    let inFlightHeartbeat = null;
    let releasing = false;

    try {
        await fs.mkdir(locksDir, { recursive: true });
        const deadline = Date.now() + timeoutMs;
        let lockPayload = null;

        while (!fileLockAcquired) {
            const nowMs = Date.now();
            lockPayload = {
                token: lockToken,
                pid: process.pid,
                hostname: os.hostname(),
                key: lockKey,
                acquiredAt: new Date(nowMs).toISOString(),
                heartbeatAt: new Date(nowMs).toISOString(),
                heartbeatMs: nowMs,
                expiresAt: nowMs + leaseMs
            };

            try {
                const handle = await fs.open(lockFile, 'wx');
                try {
                    await handle.writeFile(JSON.stringify(lockPayload), 'utf-8');
                } finally {
                    await handle.close();
                }
                fileLockAcquired = true;
            } catch (err) {
                if (err.code !== 'EEXIST') throw err;

                const reclaimed = await tryReclaimDeadLock(lockFile, leaseMs);
                if (reclaimed) {
                    continue;
                }

                if (Date.now() >= deadline) {
                    const timeoutErr = new Error('Operación concurrente en curso; reintentá en unos instantes.');
                    timeoutErr.status = 423;
                    timeoutErr.code = 'VITACORE_LOCK_TIMEOUT';
                    throw timeoutErr;
                }
                await sleep(20 + Math.floor(Math.random() * 25));
            }
        }

        // Start lease-renewal heartbeat so long-running operations (>30s) keep their lock alive
        const effectiveHeartbeatMs = Math.max(250, Math.min(heartbeatIntervalMs, Math.floor(leaseMs / 3)));
        heartbeatTimer = setInterval(() => {
            if (releasing || inFlightHeartbeat) return;
            inFlightHeartbeat = refreshLockLease(lockFile, lockPayload, leaseMs)
                .catch(() => {})
                .finally(() => {
                    inFlightHeartbeat = null;
                });
        }, effectiveHeartbeatMs);
        if (typeof heartbeatTimer.unref === 'function') {
            heartbeatTimer.unref();
        }

        return await fn();
    } finally {
        releasing = true;
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        if (inFlightHeartbeat) {
            await inFlightHeartbeat.catch(() => {});
        }
        if (fileLockAcquired) {
            // Only unlink if we still own the lock token
            const currentMeta = await readLockMetadata(lockFile);
            if (!currentMeta.missing && (!currentMeta.data || currentMeta.data.token === lockToken)) {
                await fs.unlink(lockFile).catch(() => {});
            }
        }
        releaseInProcess();
        if (inProcessQueues.get(cleanKey) === chained) {
            inProcessQueues.delete(cleanKey);
        }
    }
}
