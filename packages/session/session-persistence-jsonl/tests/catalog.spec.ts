import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { SESSION_CATALOG_FILE, SessionCatalog, type SessionCatalogEntry, type SessionLogIdentity } from '../src/catalog.ts'

const root = async (): Promise<string> => mkdtemp(join(tmpdir(), 'dsh-catalog-'))

function header(id: string, origin?: 'subagent'): SessionCatalogEntry['header'] {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 100,
    isSeeded: false,
    ...(origin === undefined ? {} : { origin }),
  }
}

function entry(id: string, origin?: 'subagent'): SessionCatalogEntry {
  return { header: header(id, origin), formatStatus: 'current', sizeBytes: 10, mtimeMs: 20 }
}

function identity(size: number, mtimeMs: number): SessionLogIdentity {
  return { size: BigInt(size), mtimeMs: BigInt(mtimeMs) }
}

describe('SessionCatalog', () => {
  it('round-trips entries and trusts only the recorded log identity', async () => {
    const dir = await root()
    try {
      const catalog = new SessionCatalog(dir, vi.fn())
      await catalog.load()
      catalog.remember('segment-a', entry('session-a'))
      expect(catalog.lookup('segment-a', identity(10, 20))).toEqual(entry('session-a'))
      expect(catalog.lookup('segment-a', identity(11, 20))).toBeUndefined()
      expect(catalog.lookup('segment-a', identity(10, 21))).toBeUndefined()
      await catalog.flush()

      const reloaded = new SessionCatalog(dir, vi.fn())
      await reloaded.load()
      expect(reloaded.lookup('segment-a', identity(10, 20))).toEqual(entry('session-a'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('discards a malformed catalog and rewrites an empty one', async () => {
    const dir = await root()
    try {
      await writeFile(join(dir, SESSION_CATALOG_FILE), '{not json')
      const warn = vi.fn()
      const catalog = new SessionCatalog(dir, warn)
      await catalog.load()
      expect(catalog.lookup('segment-a', identity(10, 20))).toBeUndefined()
      expect(warn).toHaveBeenCalledOnce()
      await catalog.flush()
      const written = JSON.parse(await readFile(join(dir, SESSION_CATALOG_FILE), 'utf8')) as { sessions: Record<string, unknown> }
      expect(written.sessions).toEqual({})
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prunes segments a full scan no longer observes', async () => {
    const dir = await root()
    try {
      const catalog = new SessionCatalog(dir, vi.fn())
      await catalog.load()
      catalog.remember('segment-a', entry('session-a'))
      catalog.remember('segment-b', entry('session-b'))
      catalog.prune(new Set(['segment-a']))
      await catalog.flush()

      const reloaded = new SessionCatalog(dir, vi.fn())
      await reloaded.load()
      expect(reloaded.lookup('segment-a', identity(10, 20))).toEqual(entry('session-a'))
      expect(reloaded.lookup('segment-b', identity(10, 20))).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports subagent segments only and tracks updates and pruning incrementally', async () => {
    const dir = await root()
    try {
      const catalog = new SessionCatalog(dir, vi.fn())
      await catalog.load()
      catalog.remember('segment-parent', entry('session-parent'))
      catalog.remember('segment-child', entry('session-child', 'subagent'))
      catalog.remember('segment-second-child', entry('session-second-child', 'subagent'))
      expect([...catalog.subagentSegments()]).toEqual(['segment-child', 'segment-second-child'])
      await catalog.flush()

      // Reload preserves subagent segment index from disk.
      const reloaded = new SessionCatalog(dir, vi.fn())
      await reloaded.load()
      expect([...reloaded.subagentSegments()]).toEqual(['segment-child', 'segment-second-child'])

      // Re-remembering a segment without subagent origin removes it from the index.
      reloaded.remember('segment-child', entry('session-child'))
      expect([...reloaded.subagentSegments()]).toEqual(['segment-second-child'])
      await reloaded.flush()

      // Pruning when every tracked segment is present keeps subagents and leaves needsFlush false.
      reloaded.prune(new Set(['segment-parent', 'segment-child', 'segment-second-child']))
      expect([...reloaded.subagentSegments()]).toEqual(['segment-second-child'])
      expect(reloaded.needsFlush).toBe(false)

      // Pruning removes departed subagent segments from the index.
      reloaded.prune(new Set(['segment-parent', 'segment-child']))
      expect([...reloaded.subagentSegments()]).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy v1 subagent entries out of sessions into compact subagentSegments and handles refreshIdentity', async () => {
    const dir = await root()
    try {
      const legacy = {
        version: 1,
        sessions: {
          'seg-ord': entry('session-ord'),
          'seg-sub': entry('session-sub', 'subagent'),
        },
      }
      await writeFile(join(dir, SESSION_CATALOG_FILE), `${JSON.stringify(legacy)}\n`)

      const catalog = new SessionCatalog(dir, vi.fn())
      await catalog.load()
      expect(catalog.entryFor('seg-ord')).toEqual(entry('session-ord'))
      expect(catalog.entryFor('seg-sub')).toBeUndefined()
      expect([...catalog.subagentSegments()]).toEqual(['seg-sub'])
      expect(catalog.needsFlush).toBe(true)
      // Subagent identity refresh is a no-op once recorded in subagentSegments.
      expect(catalog.refreshIdentity('seg-sub', entry('session-sub', 'subagent'))).toBe(true)
      // Re-remembering an already-recorded subagent is a no-op; switching ordinary -> subagent updates cleanly.
      await catalog.flush()
      expect(catalog.needsFlush).toBe(false)
      catalog.remember('seg-sub', entry('session-sub', 'subagent'))
      expect(catalog.needsFlush).toBe(false)
      catalog.remember('seg-ord', entry('session-ord', 'subagent'))
      expect(catalog.entryFor('seg-ord')).toBeUndefined()
      expect(catalog.subagentSegments().has('seg-ord')).toBe(true)
      await catalog.flush()

      const written = JSON.parse(await readFile(join(dir, SESSION_CATALOG_FILE), 'utf8')) as {
        sessions: Record<string, unknown>
        subagentSegments?: string[]
      }
      expect(written.sessions).toEqual({})
      expect(written.subagentSegments?.sort()).toEqual(['seg-ord', 'seg-sub'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects invalid version/entries, handles refreshIdentity/remember edge cases, and warns on flush failure', async () => {
    const dir = await root()
    try {
      // Unsupported version marks dirty and starts empty.
      await writeFile(join(dir, SESSION_CATALOG_FILE), JSON.stringify({ version: 99, sessions: {} }))
      const warn = vi.fn()
      const badVersion = new SessionCatalog(dir, warn)
      await badVersion.load()
      expect(badVersion.needsFlush).toBe(true)
      // Second load is a no-op.
      await badVersion.load()

      // Valid version with malformed entries and mixed subagentSegments values skips invalid entries.
      await writeFile(join(dir, SESSION_CATALOG_FILE), JSON.stringify({
        version: 1,
        sessions: {
          'seg-good': entry('session-good'),
          'seg-null': null,
          'seg-no-header': { header: null, sizeBytes: 1, mtimeMs: 1, formatStatus: 'current' },
          'seg-bad-status': { header: header('bad-status'), sizeBytes: 1, mtimeMs: 1, formatStatus: 'unknown' },
        },
        subagentSegments: ['seg-sub', 'seg-good', 123],
      }))
      const catalog = new SessionCatalog(dir, warn)
      await catalog.load()
      expect(catalog.entryFor('seg-good')).toEqual(entry('session-good'))
      expect(catalog.entryFor('seg-null')).toBeUndefined()
      expect(catalog.entryFor('seg-no-header')).toBeUndefined()
      expect(catalog.entryFor('seg-bad-status')).toBeUndefined()
      expect([...catalog.subagentSegments()]).toEqual(['seg-sub'])
      expect(catalog.needsFlush).toBe(false)
      // Flushing when not dirty is a no-op.
      await catalog.flush()

      // remember deduplicates identical ordinary entry; formatStatus or header changes mark dirty.
      catalog.remember('seg-good', entry('session-good'))
      expect(catalog.needsFlush).toBe(false)
      catalog.remember('seg-good', { ...entry('session-good'), formatStatus: 'migration-required' })
      expect(catalog.needsFlush).toBe(true)
      await catalog.flush()
      catalog.remember('seg-good', { ...entry('session-good'), formatStatus: 'migration-required', header: { ...header('session-good'), createdAt: 999 } })
      expect(catalog.needsFlush).toBe(true)
      await catalog.flush()

      // refreshIdentity handles unknown, changed header/formatStatus, unchanged identity, and updated identity.
      expect(catalog.refreshIdentity('seg-missing', entry('session-missing'))).toBe(false)
      expect(catalog.refreshIdentity('seg-good', entry('session-good'))).toBe(false)
      const current = catalog.entryFor('seg-good')!
      expect(catalog.refreshIdentity('seg-good', current)).toBe(true)
      expect(catalog.refreshIdentity('seg-good', { ...current, sizeBytes: 999 })).toBe(true)
      expect(catalog.entryFor('seg-good')?.sizeBytes).toBe(999)
      expect(catalog.needsFlush).toBe(false)

      // Flush failure warns and preserves needsFlush=true.
      const unwritableRoot = join(dir, 'missing-dir', 'nested')
      const failing = new SessionCatalog(unwritableRoot, warn)
      failing.remember('seg-fail', entry('session-fail'))
      await failing.flush()
      expect(warn).toHaveBeenCalled()
      expect(failing.needsFlush).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
