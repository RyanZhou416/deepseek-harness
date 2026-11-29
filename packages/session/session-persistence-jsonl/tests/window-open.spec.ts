/** A window open reads only trailing events, keeps every write contract of `open`, and declines what it cannot serve. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { meta } from '../../session-persistence/tests/contract.ts'

const tail = vi.hoisted(() => ({ shift: 0 }))

vi.mock('../src/window.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/window.ts')>()
  return {
    ...actual,
    async readJsonlTailWindow(...args: Parameters<typeof actual.readJsonlTailWindow>) {
      // A positive shift makes every read look as if the log had grown by that many events since the hint.
      if (tail.shift === 0) return actual.readJsonlTailWindow(...args)
      const read = await actual.readJsonlTailWindow(args[0], args[1], args[2], args[3], Math.max(1, args[4] - tail.shift), args[5])
      return read
    },
  }
})

interface Mounted {
  readonly persistence: SessionPersistence
  readonly ctx: Context
  readonly root: string
}

const mounts: Mounted[] = []

async function mount(compression: 'none' | 'zstd'): Promise<Mounted & { compression: 'none' | 'zstd' }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-window-open-'))
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  const mounted = { persistence: ctx.sessionPersistence, ctx, root, compression }
  mounts.push(mounted)
  return mounted
}

afterEach(async () => {
  tail.shift = 0
  for (const mounted of mounts.splice(0)) {
    await mounted.ctx.fiber.dispose()
    await rm(mounted.root, { recursive: true, force: true })
  }
})

function turnLog(count: number, startSeq = 0): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = startSeq + index
    const turn = Math.floor(seq / 2) + 1
    return seq % 2 === 0
      ? { type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn } }
      : { type: 'turn/end', seq: SessionSeq(seq), time: seq, data: { turn, reason: { kind: 'completed' } } }
  })
}

async function store(persistence: SessionPersistence, id: string, events: readonly SessionEvent[], batch = 37): Promise<void> {
  const handle = await persistence.create(meta(id, '/work'))
  try {
    for (let index = 0; index < events.length; index += batch) await handle.append(events.slice(index, index + batch))
  } finally {
    await handle.close()
  }
}

async function readAll(persistence: SessionPersistence, id: string): Promise<readonly SessionEvent[]> {
  const handle = await persistence.open(SessionId(id), 'read')
  try {
    return (await handle.read()).events
  } finally {
    await handle.close()
  }
}

function logOf(mounted: Mounted & { compression: 'none' | 'zstd' }, id: string): string {
  return generationLogPath(mounted.root, '/work', SessionId(id), SESSION_FORMAT_VERSION, mounted.compression)
}

describe.each(['none', 'zstd'] as const)('JSONL window open (%s)', (compression) => {
  it('reads the trailing events, serves earlier ones on demand, and appends after the stored end', async () => {
    const mounted = await mount(compression)
    const id = 'window-open'
    const events = turnLog(400)
    await store(mounted.persistence, id, events)
    const full = await readAll(mounted.persistence, id)
    const opened = await mounted.persistence.openWindow!(SessionId(id), { fromSeq: 300, endHint: 380 })
    expect(opened).toBeDefined()
    const { handle, window, readPrefix } = opened!
    try {
      expect(window.events).toEqual(full.slice(300))
      expect(window.eventState).toBe('shared-frozen')
      expect(Object.isFrozen(window.events[0])).toBe(true)
      expect((await handle.read(320, 5)).events).toEqual(full.slice(320, 325))
      expect((await handle.read(0, 3)).events).toEqual(full.slice(0, 3))
      expect(readPrefix().events).toEqual(full.slice(0, 300))
      await expect(handle.append(turnLog(1, 401))).rejects.toThrow()
      await handle.append(turnLog(2, 400))
      // The stored log grew after the window read; the prefix still holds exactly the earlier events.
      expect(readPrefix().events).toEqual(full.slice(0, 300))
    } finally {
      await handle.close()
    }
    expect(await readAll(mounted.persistence, id)).toEqual([...full, ...turnLog(2, 400)])
  })

  it('widens a window whose log grew past the end hint', async () => {
    const mounted = await mount(compression)
    const id = 'window-open-grown'
    await store(mounted.persistence, id, turnLog(200))
    const opened = await mounted.persistence.openWindow!(SessionId(id), { fromSeq: 50, endHint: 60 })
    try {
      expect(opened?.window.events.map(event => event.seq)).toEqual(turnLog(150, 50).map(event => event.seq))
    } finally {
      await opened?.handle.close()
    }
  })

  it('declines a torn tail and releases its write claim for the complete open', async () => {
    const mounted = await mount(compression)
    const id = 'window-open-torn'
    await store(mounted.persistence, id, turnLog(40))
    const torn = compression === 'zstd'
      ? (await compressZstdFrame('{"type":"turn/start","seq":40,"time":40,"data":{"turn":21}}\n')).subarray(0, 8)
      : '{"type":"turn/start","seq":40'
    await appendFile(logOf(mounted, id), torn)
    expect(await mounted.persistence.openWindow!(SessionId(id), { fromSeq: 10, endHint: 40 })).toBeUndefined()
    const handle = await mounted.persistence.open(SessionId(id), 'write')
    expect((await handle.read()).events).toHaveLength(40)
    await handle.close()
  })
})

describe('JSONL window open declines', () => {
  it('declines invalid requests, missing, pending, seeded, historical, and too short logs', async () => {
    const mounted = await mount('none')
    await store(mounted.persistence, 'short', turnLog(20))
    for (const request of [
      { fromSeq: 0, endHint: 10 }, { fromSeq: 1.5, endHint: 10 }, { fromSeq: 5, endHint: 5 }, { fromSeq: 5, endHint: Number.NaN },
      { fromSeq: 20, endHint: 30 }, { fromSeq: 25, endHint: 30 },
    ]) {
      expect(await mounted.persistence.openWindow!(SessionId('short'), request)).toBeUndefined()
    }
    expect(await mounted.persistence.openWindow!(SessionId('missing'), { fromSeq: 1, endHint: 5 })).toBeUndefined()

    const pending = await mounted.persistence.create(meta('pending', '/work'))
    expect(await mounted.persistence.openWindow!(SessionId('pending'), { fromSeq: 1, endHint: 5 })).toBeUndefined()
    await pending.close()

    const seeded = await mounted.persistence.create({ ...meta('seeded', '/work'), isSeeded: true }, {
      inheritedEventCount: SessionLogOffset(2),
    })
    await seeded.append(turnLog(6))
    await seeded.close()
    expect(await mounted.persistence.openWindow!(SessionId('seeded'), { fromSeq: 2, endHint: 6 })).toBeUndefined()

    const historicalPath = generationLogPath(mounted.root, '/work', SessionId('historical'), 0, 'none')
    await mkdir(dirname(historicalPath), { recursive: true })
    await writeFile(historicalPath, `${JSON.stringify({
      type: 'session', version: 0, id: 'historical', createdAt: 1_000, cwd: '/work', delegationDepth: 0,
    })}\n`)
    expect(await mounted.persistence.openWindow!(SessionId('historical'), { fromSeq: 1, endHint: 5 })).toBeUndefined()

    const handle = await mounted.persistence.open(SessionId('short'), 'write')
    await handle.close()
  })

  it('declines unreadable, historical-content, and malformed headers of a current generation', async () => {
    const mounted = await mount('none')
    for (const [id, content] of [
      ['empty-header', ''],
      ['old-header', `${JSON.stringify({ type: 'session', version: 0, id: 'old-header', createdAt: 1_000, cwd: '/work', delegationDepth: 0 })}\n`],
      ['broken-header', '{not json\n'],
    ] as const) {
      const path = logOf(mounted, id)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content)
      expect(await mounted.persistence.openWindow!(SessionId(id), { fromSeq: 1, endHint: 5 })).toBeUndefined()
    }
  })

  it('reports a missing log when an earlier read finds the stored log removed, and a malformed prefix as gone', async () => {
    const mounted = await mount('none')
    await store(mounted.persistence, 'removed', turnLog(40))
    const opened = await mounted.persistence.openWindow!(SessionId('removed'), { fromSeq: 30, endHint: 40 })
    try {
      const path = logOf(mounted, 'removed')
      const header = (await import('node:fs')).readFileSync(path, 'utf8').split('\n')[0]
      await writeFile(path, `${header}\n{"type":"turn/start","seq":0,"time":0,"data":{"turn":1}}\nnot json\n`)
      expect(() => opened!.readPrefix()).toThrow('no longer holds')
      await rm(path)
      await expect(opened!.handle.read(0, 1)).rejects.toThrow()
    } finally {
      await opened?.handle.close()
    }
  })

  it('gives up after repeated widening and throws when the stored prefix is gone', async () => {
    const mounted = await mount('none')
    await store(mounted.persistence, 'shifting', turnLog(400))
    tail.shift = 1_000
    expect(await mounted.persistence.openWindow!(SessionId('shifting'), { fromSeq: 10, endHint: 400 })).toBeUndefined()
    tail.shift = 0
    const opened = await mounted.persistence.openWindow!(SessionId('shifting'), { fromSeq: 300, endHint: 400 })
    try {
      await writeFile(logOf(mounted, 'shifting'), '')
      expect(() => opened!.readPrefix()).toThrow('no longer holds its first 300 events')
    } finally {
      await opened?.handle.close()
    }
  })
})
