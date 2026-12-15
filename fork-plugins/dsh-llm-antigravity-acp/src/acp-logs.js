/**
 * Bounded retention for per-process `acp.log.<pid>` files produced by `agy acp --process-per-session`.
 * Never removes logs owned by a live PID or non-matching files.
 * @module dsh-llm-antigravity-acp/acp-logs
 */
import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const ACP_LOG_PATTERN = /^acp\.log\.(\d+)$/;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FILES = 50;

/** Default liveness probe: treats EPERM as alive so unowned elevated PIDs are never pruned. */
export function defaultIsPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error?.code === 'EPERM';
    }
}

/** Remove stale `acp.log.<pid>` files while keeping live-PID logs and up to `maxFiles` recent dead-PID logs. */
export async function pruneStaleAcpLogs(directories, options = {}) {
    const now = options.now ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    const seen = new Set();
    let deleted = 0;
    for (const dir of directories) {
        if (typeof dir !== 'string' || dir.length === 0 || seen.has(dir))
            continue;
        seen.add(dir);
        let names;
        try { names = await readdir(dir); } catch { continue; }
        const dead = [];
        for (const name of names) {
            const match = ACP_LOG_PATTERN.exec(name);
            if (match === null) continue;
            if (isPidAlive(Number(match[1]))) continue;
            const filePath = join(dir, name);
            try {
                const info = await stat(filePath);
                if (info.isFile()) dead.push({ filePath, mtimeMs: info.mtimeMs });
            } catch { /* vanished */ }
        }
        dead.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (let i = 0; i < dead.length; i++) {
            const entry = dead[i];
            if (i < maxFiles && (now - entry.mtimeMs) < maxAgeMs) continue;
            try { await unlink(entry.filePath); deleted++; } catch { /* locked */ }
        }
    }
    return deleted;
}
