import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pruneStaleAcpLogs } from '../src/acp-logs.js';

test('pruneStaleAcpLogs preserves live PIDs, recent dead PIDs within cap, and non-matching files while removing expired dead logs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-logs-test-'));
    try {
        const now = Date.now();
        const old = new Date(now - 48 * 3600 * 1000);
        const recent = new Date(now - 60 * 1000);
        await writeFile(join(dir, 'acp.log.1001'), 'live');
        await utimes(join(dir, 'acp.log.1001'), old, old);
        await writeFile(join(dir, 'acp.log.2001'), 'dead-old');
        await utimes(join(dir, 'acp.log.2001'), old, old);
        await writeFile(join(dir, 'acp.log.2002'), 'dead-recent-1');
        await utimes(join(dir, 'acp.log.2002'), recent, recent);
        await writeFile(join(dir, 'acp.log.2003'), 'dead-recent-2');
        await utimes(join(dir, 'acp.log.2003'), new Date(now - 10_000), new Date(now - 10_000));
        await writeFile(join(dir, 'catalog.json'), '{}');

        const deleted = await pruneStaleAcpLogs([dir, dir], {
            now,
            maxAgeMs: 24 * 3600 * 1000,
            maxFiles: 1,
            isPidAlive: pid => pid === 1001,
        });
        assert.equal(deleted, 2);
        const left = (await readdir(dir)).sort();
        assert.deepEqual(left, ['acp.log.1001', 'acp.log.2003', 'catalog.json']);
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
});
