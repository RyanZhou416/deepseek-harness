/** A persisted frame table serves trailing windows from the newest frames only and never serves a wrong window. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { generationLogPath } from '../src/format.ts'
import { FrameTables, frameTablePath } from '../src/frame-table.ts'
import { windowIndexPath } from '../src/window-index.ts'
import { readJsonlFrameTableRangeOutcome } from '../src/window.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { meta } from '../../session-persistence/tests/contract.ts'

const reads = vi.hoisted(() => ({ fullTail: 0 }))

vi.mock('../src/window.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/window.ts')>()
  return {
    ...actual,
    readJsonlTailWindow(...args: Parameters<typeof actual.readJsonlTailWindow>) {
      reads.fullTail += 1
      return actual.readJsonlTailWindow(...args)
    },
  }
})

interface Mounted {
  readonly persistence: SessionPersistence
  readonly ctx: Context
  readonly root: string
}

const mounts: Mounted[] = []

async function mount(frameTableMinBytes?: number): Promise<Mounted> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-frame-table-'))
  const ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd', ...frameTableMinBytes === undefined ? {} : { frameTableMinBytes } })
  const mounted = { persistence: ctx.sessionPersistence, ctx, root }
  mounts.push(mounted)
  return mounted
}

afterEach(async () => {
  reads.fullTail = 0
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

async function store(persistence: SessionPersistence, id: string, events: readonly SessionEvent[], batch = 7): Promise<void> {
  const handle = await persistence.create(meta(id, '/work'))
  try {
    for (let index = 0; index < events.length; index += batch) await handle.append(events.slice(index, index + batch))
  } finally {
    await handle.close()
  }
}

async function appendStored(persistence: SessionPersistence, id: string, events: readonly SessionEvent[]): Promise<void> {
  const handle = await persistence.open(SessionId(id), 'write')
  try {
    await handle.read()
    for (let index = 0; index < events.length; index += 5) await handle.append(events.slice(index, index + 5))
  } finally {
    await handle.close()
  }
}

/** Read the complete log, which persists the frame table, and wait for the table to land. */
async function readAllAndTable(mounted: Mounted, id: string): Promise<readonly SessionEvent[]> {
  const handle = await mounted.persistence.open(SessionId(id), 'read')
  let events: readonly SessionEvent[]
  try {
    events = (await handle.read()).events
  } finally {
    await handle.close()
  }
  await vi.waitFor(async () => { await stat(frameTablePath(logOf(mounted, id))) })
  return events
}

function logOf(mounted: Mounted, id: string): string {
  return generationLogPath(mounted.root, '/work', SessionId(id), SESSION_FORMAT_VERSION, 'zstd')
}

async function newest(persistence: SessionPersistence, id: string, maxEvents: number): Promise<readonly SessionEvent[] | undefined> {
  return (await persistence.readWindow!(SessionId(id), { maxEvents }))?.events
}

describe('JSONL frame table', () => {
  it('is written by a complete read and serves newest windows and window opens without the full read', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'tabled', turnLog(300))
    const all = await readAllAndTable(mounted, 'tabled')
    reads.fullTail = 0
    expect(await newest(mounted.persistence, 'tabled', 50)).toEqual(all.slice(-50))
    expect((await mounted.persistence.readWindow!(SessionId('tabled'), { maxEvents: 10_000 }))?.hasMore).toBe(false)
    const opened = await mounted.persistence.openWindow!(SessionId('tabled'), { fromSeq: 200, endHint: 300 })
    expect(opened?.window.events).toEqual(all.slice(200))
    await opened?.handle.append(turnLog(2, 300))
    await opened?.handle.close()
    expect(reads.fullTail).toBe(0)
    // The appended frame is indexed by the next window without a complete read.
    expect(await newest(mounted.persistence, 'tabled', 4)).toEqual([...all.slice(-2), ...turnLog(2, 300)])
    expect(reads.fullTail).toBe(0)
  })

  it('extends over frames appended after it and keeps serving exact windows', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'grown', turnLog(100))
    await readAllAndTable(mounted, 'grown')
    const tablePath = frameTablePath(logOf(mounted, 'grown'))
    const before = (await stat(tablePath)).size
    await appendStored(mounted.persistence, 'grown', turnLog(30, 100))
    reads.fullTail = 0
    expect(await newest(mounted.persistence, 'grown', 40)).toEqual(turnLog(130).slice(-40))
    expect(reads.fullTail).toBe(0)
    expect((await stat(tablePath)).size).toBeGreaterThan(before)
    // A partial record a crash left after the last whole record is ignored and overwritten by the next extension.
    await appendFile(tablePath, Buffer.alloc(5, 7))
    await appendStored(mounted.persistence, 'grown', turnLog(2, 130))
    expect(await newest(mounted.persistence, 'grown', 3)).toEqual(turnLog(132).slice(-3))
    expect(reads.fullTail).toBe(0)
  })

  it('extends a table that holds only the header frame', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'header-only', turnLog(12))
    const path = logOf(mounted, 'header-only')
    const { scanZstdFrames } = await import('../src/zstd.ts')
    const [header] = scanZstdFrames(await readFile(path)).frames
    const tables = new FrameTables()
    await tables.persistDecoded(path, header!.end, [header!], [0])
    const tail = await tables.tail(path, await readFirstHeaderLine(path), total => total - 5)
    expect(tail?.totalRows).toBe(12)
    expect(tail?.startRow).toBe(7)
  })

  it('writes no table below the configured size', async () => {
    const mounted = await mount()
    await store(mounted.persistence, 'small', turnLog(40))
    const handle = await mounted.persistence.open(SessionId('small'), 'read')
    await handle.read()
    await handle.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    await expect(stat(frameTablePath(logOf(mounted, 'small')))).rejects.toThrow()
  })

  it.each([
    ['a table of a differently framed Session', async (mounted: Mounted) => {
      await store(mounted.persistence, 'other', turnLog(80), 3)
      await readAllAndTable(mounted, 'other')
      await copyFile(frameTablePath(logOf(mounted, 'other')), frameTablePath(logOf(mounted, 'victim')))
    }, true],
    ['a frame past the generation end', async (mounted: Mounted) => {
      const path = frameTablePath(logOf(mounted, 'victim'))
      const bytes = await readFile(path)
      bytes.writeUInt32LE(bytes.readUInt32LE(bytes.length - 16) + 1_000, bytes.length - 16)
      await writeFile(path, bytes)
    }, true],
    ['a last frame recorded with other rows', async (mounted: Mounted) => {
      const path = frameTablePath(logOf(mounted, 'victim'))
      const bytes = await readFile(path)
      bytes.writeUInt32LE(bytes.readUInt32LE(bytes.length - 12) + 1, bytes.length - 12)
      await writeFile(path, bytes)
      await appendRawFrame(logOf(mounted, 'victim'), turnLog(2, 120))
    }, true],
    ['a last frame recorded at another row', async (mounted: Mounted) => {
      const path = frameTablePath(logOf(mounted, 'victim'))
      const bytes = await readFile(path)
      bytes.writeBigUInt64LE(bytes.readBigUInt64LE(bytes.length - 8) + 1n, bytes.length - 8)
      await writeFile(path, bytes)
      await appendRawFrame(logOf(mounted, 'victim'), turnLog(2, 120))
    }, true],
    ['a last frame recorded with another length', async (mounted: Mounted) => {
      const path = frameTablePath(logOf(mounted, 'victim'))
      const bytes = await readFile(path)
      bytes.writeUInt32LE(bytes.readUInt32LE(bytes.length - 16) - 1, bytes.length - 16)
      await writeFile(path, bytes)
      await appendRawFrame(logOf(mounted, 'victim'), turnLog(2, 120))
    }, true],
    ['an unknown table format', async (mounted: Mounted) => {
      const path = frameTablePath(logOf(mounted, 'victim'))
      const bytes = await readFile(path)
      bytes[0] = 0
      await writeFile(path, bytes)
    }, false],
    ['a table shorter than one record', async (mounted: Mounted) => {
      await writeFile(frameTablePath(logOf(mounted, 'victim')), Buffer.alloc(20))
    }, false],
  ] as const)('falls back to the full read for %s', async (_, corrupt, deleted) => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'victim', turnLog(120))
    await readAllAndTable(mounted, 'victim')
    const stored = (await stat(logOf(mounted, 'victim'))).size
    await corrupt(mounted)
    reads.fullTail = 0
    const size = (await stat(logOf(mounted, 'victim'))).size
    const events = size > stored ? turnLog(122).slice(-10) : turnLog(120).slice(-10)
    expect(await newest(mounted.persistence, 'victim', 10)).toEqual(events)
    expect(reads.fullTail).toBe(1)
    const exists = await stat(frameTablePath(logOf(mounted, 'victim'))).then(() => true, () => false)
    if (deleted) expect(exists).toBe(false)
  })

  it('declines a torn generation tail and a window start outside the log', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'torn', turnLog(60))
    await readAllAndTable(mounted, 'torn')
    const tables = new FrameTables()
    const headerLine = (await readFirstHeaderLine(logOf(mounted, 'torn')))
    expect(await tables.tail(logOf(mounted, 'torn'), headerLine, total => total)).toBeUndefined()
    expect(await tables.tail(logOf(mounted, 'torn'), headerLine, () => -1)).toBeUndefined()
    expect((await tables.tail(logOf(mounted, 'torn'), headerLine, total => total - 1))?.startRow).toBe(59)
    const frame = await compressZstdFrame('{"type":"turn/start","seq":60}\n')
    await appendFile(logOf(mounted, 'torn'), frame.subarray(0, frame.length - 3))
    expect(await tables.tail(logOf(mounted, 'torn'), headerLine, () => 0)).toBeUndefined()
    // A new table write is skipped while one covers the generation, and nothing starts after disposal.
    await tables.persistDecoded(logOf(mounted, 'torn'), 1, [], [])
    tables.dispose()
    expect(await tables.tail(logOf(mounted, 'torn'), headerLine, () => 0)).toBeUndefined()
    await expect(tables.persistDecoded(logOf(mounted, 'torn'), 1, [], [])).resolves.toBeUndefined()
  })

  it.each([
    ['a row gap', (bytes: Buffer, count: number) => { bytes.writeBigUInt64LE(10_000n, recordAt(Math.floor(count / 2)) + 16) }, false],
    ['a selected frame out of place', (bytes: Buffer, count: number) => {
      bytes.writeBigUInt64LE(bytes.readBigUInt64LE(recordAt(count - 2)) + 1n, recordAt(count - 2))
    }, false],
    ['a header frame past the generation end', (bytes: Buffer) => { bytes.writeUInt32LE(1_000_000, recordAt(0) + 8) }, false],
    ['a header frame of another length', (bytes: Buffer) => { bytes.writeUInt32LE(bytes.readUInt32LE(recordAt(0) + 8) - 1, recordAt(0) + 8) }, true],
  ] as const)('declines a table with %s', async (_, corrupt, deleted) => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'crafted', turnLog(90))
    await readAllAndTable(mounted, 'crafted')
    const path = logOf(mounted, 'crafted')
    const bytes = await readFile(frameTablePath(path))
    corrupt(bytes, (bytes.length - 16) / 24)
    await writeFile(frameTablePath(path), bytes)
    const tables = new FrameTables()
    expect(await tables.tail(path, await readFirstHeaderLine(path), () => 1)).toBeUndefined()
    expect(await stat(frameTablePath(path)).then(() => true, () => false)).toBe(!deleted)
  })

  it('declines a window start that no recorded frame holds', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'gap', turnLog(90))
    await readAllAndTable(mounted, 'gap')
    const path = logOf(mounted, 'gap')
    const bytes = await readFile(frameTablePath(path))
    const middle = Math.floor((bytes.length - 16) / 24 / 2)
    const row = Number(bytes.readBigUInt64LE(recordAt(middle) + 16))
    bytes.writeBigUInt64LE(10_000n, recordAt(middle) + 16)
    await writeFile(frameTablePath(path), bytes)
    expect(await new FrameTables().tail(path, await readFirstHeaderLine(path), () => row)).toBeUndefined()
  })
  it.each([
    ['a frame that ends inside a row', '{"type":"turn/start","seq":40,"time":40,"data":{"turn":21}}'],
    ['a frame whose first row has no seq', '{"type":"turn/start"}\n'],
    ['a frame at an unexpected seq', `${JSON.stringify(turnLog(1, 41)[0])}\n`],
  ])('discards the table when the generation gains %s', async (_, text) => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'appended', turnLog(40))
    await readAllAndTable(mounted, 'appended')
    const path = logOf(mounted, 'appended')
    await appendFile(path, await compressZstdFrame(text))
    expect(await new FrameTables().tail(path, await readFirstHeaderLine(path), () => 0)).toBeUndefined()
    await expect(stat(frameTablePath(path))).rejects.toThrow()
  })

  it('discards a table whose header frame decodes to another header, and yields while counting appended frames', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'yielding', turnLog(30))
    await readAllAndTable(mounted, 'yielding')
    const path = logOf(mounted, 'yielding')
    await appendRawFrame(path, turnLog(4, 30))
    await appendRawFrame(path, turnLog(4, 34))
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100))
    const headerLine = await readFirstHeaderLine(path)
    expect((await new FrameTables().tail(path, headerLine, total => total - 1))?.totalRows).toBe(38)
    now.mockRestore()
    expect(await new FrameTables().tail(path, '{"type":"session"}', () => 0)).toBeUndefined()
    await expect(stat(frameTablePath(path))).rejects.toThrow()
  })

  it('keeps no partial table when it cannot replace the table path', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'blocked', turnLog(30))
    const path = logOf(mounted, 'blocked')
    await mkdir(frameTablePath(path))
    await writeFile(join(frameTablePath(path), 'occupant'), '')
    const handle = await mounted.persistence.open(SessionId('blocked'), 'read')
    await handle.read()
    await handle.close()
    await vi.waitFor(async () => {
      const names = await readdir(dirname(path))
      expect(names.some(name => name.endsWith('.tmp'))).toBe(false)
    })
    expect((await stat(frameTablePath(path))).isDirectory()).toBe(true)
  })

  it('declines a table window whose frames moved or grew while they were read', async () => {
    const mounted = await mount(0)
    await store(mounted.persistence, 'racing', turnLog(50))
    await readAllAndTable(mounted, 'racing')
    const path = logOf(mounted, 'racing')
    const { readJsonlFrameTableTail } = await vi.importActual<typeof import('../src/window.ts')>('../src/window.ts')
    const tables = new FrameTables()
    const headerLine = await readFirstHeaderLine(path)
    const real = await tables.tail(path, headerLine, total => total - 2)
    const size = (await stat(path)).size
    vi.spyOn(tables, 'tail').mockResolvedValueOnce({ ...real!, sizeBytes: size - 1 })
    expect(await readJsonlFrameTableTail(tables, path, JSON.parse(headerLine), headerLine, total => total - 2)).toBeUndefined()
    vi.spyOn(tables, 'tail').mockResolvedValueOnce({ ...real!, sizeBytes: size + 10 })
    expect(await readJsonlFrameTableTail(tables, path, JSON.parse(headerLine), headerLine, total => total - 2)).toBeUndefined()
  })

  it('serves no table for a missing generation or a missing table', async () => {
    const tables = new FrameTables()
    const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-frame-table-missing-'))
    try {
      expect(await tables.tail(join(root, 'absent.jsonl.zstd'), '{}', () => 0)).toBeUndefined()
      await writeFile(frameTablePath(join(root, 'absent.jsonl.zstd')), Buffer.alloc(40))
      expect(await tables.tail(join(root, 'absent.jsonl.zstd'), '{}', () => 0)).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('builds a frame table in the background after an unindexed readWindow so later windows avoid full reads', async () => {
    const mounted = await mount(0)
    const events = turnLog(200)
    await store(mounted.persistence, 'auto-read', events)
    const tablePath = frameTablePath(logOf(mounted, 'auto-read'))
    await expect(stat(tablePath)).rejects.toThrow()

    reads.fullTail = 0
    expect(await newest(mounted.persistence, 'auto-read', 20)).toEqual(events.slice(-20))
    expect(reads.fullTail).toBe(1)
    await vi.waitFor(async () => { await stat(tablePath) })

    reads.fullTail = 0
    expect(await newest(mounted.persistence, 'auto-read', 30)).toEqual(events.slice(-30))
    const opened = await mounted.persistence.openWindow!(SessionId('auto-read'), { fromSeq: 150, endHint: 200 })
    expect(opened?.window.events).toEqual(events.slice(150))
    await opened?.handle.close()
    expect(reads.fullTail).toBe(0)
  })

  it('builds a frame table in the background after an unindexed openWindow and respects frameTableMinBytes', async () => {
    const mounted = await mount(0)
    const events = turnLog(160)
    await store(mounted.persistence, 'auto-open', events)
    const tablePath = frameTablePath(logOf(mounted, 'auto-open'))
    reads.fullTail = 0
    const opened = await mounted.persistence.openWindow!(SessionId('auto-open'), { fromSeq: 120, endHint: 160 })
    expect(opened?.window.events).toEqual(events.slice(120))
    await opened?.handle.close()
    expect(reads.fullTail).toBe(1)
    await vi.waitFor(async () => { await stat(tablePath) })

    reads.fullTail = 0
    expect(await newest(mounted.persistence, 'auto-open', 10)).toEqual(events.slice(-10))
    expect(reads.fullTail).toBe(0)

    // Below the configured size threshold, an unindexed window read writes no frame table.
    const smallMount = await mount()
    await store(smallMount.persistence, 'small-window', turnLog(40))
    expect(await newest(smallMount.persistence, 'small-window', 10)).toEqual(turnLog(40).slice(-10))
    await new Promise(resolve => setTimeout(resolve, 50))
    await expect(stat(frameTablePath(logOf(smallMount, 'small-window')))).rejects.toThrow()
  })

  it('never overwrites an unknown-format frame table and aborts background builds on disposal', async () => {
    const mounted = await mount(0)
    const events = turnLog(80)
    await store(mounted.persistence, 'future-table', events)
    const path = logOf(mounted, 'future-table')
    const futureHeader = Buffer.from('DSHFRM\u0000\u0002' + 'x'.repeat(32), 'latin1')
    await writeFile(frameTablePath(path), futureHeader)

    expect(await newest(mounted.persistence, 'future-table', 10)).toEqual(events.slice(-10))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await readFile(frameTablePath(path))).toEqual(futureHeader)

    const tables = new FrameTables()
    tables.dispose()
    await rm(frameTablePath(path), { force: true })
    await tables.buildFromBytes(path, await readFirstHeaderLine(path), await readFile(path))
    await expect(stat(frameTablePath(path))).rejects.toThrow()
  })

  it('builds and extends a frame table across zero-byte Zstandard frames', async () => {
    const mounted = await mount(0)
    const first = turnLog(20)
    await store(mounted.persistence, 'zero-frame', first)
    const path = logOf(mounted, 'zero-frame')
    await rm(frameTablePath(path), { force: true })
    await appendFile(path, await compressZstdFrame(''))
    const middle = turnLog(10, first.length)
    await appendRawFrame(path, middle)

    const tables = new FrameTables()
    await tables.buildFromBytes(path, await readFirstHeaderLine(path), await readFile(path))
    expect(await stat(frameTablePath(path))).toBeDefined()

    // Extend across another zero-byte frame and a trailing event frame.
    await appendFile(path, await compressZstdFrame(''))
    const tail = turnLog(10, first.length + middle.length)
    await appendRawFrame(path, tail)
    expect(await newest(mounted.persistence, 'zero-frame', 15)).toEqual([...middle, ...tail].slice(-15))
    tables.dispose()
  })

  it('serves backwards beforeSeq pages via the binary frame table without building .window-index.json, including after appends and at beforeSeq=0', async () => {
    const mounted = await mount(0)
    const initial = turnLog(80)
    await store(mounted.persistence, 'paged', initial)
    const path = logOf(mounted, 'paged')
    await mounted.persistence.open(SessionId('paged'), 'read')
    await vi.waitFor(async () => { await stat(frameTablePath(path)) })

    // Append more events so size/mtime advance; frame table extends incrementally with zero .window-index.json.
    const appended = turnLog(20, initial.length)
    await appendRawFrame(path, appended)
    const all = [...initial, ...appended]

    const mid = await mounted.persistence.readWindow?.(SessionId('paged'), { beforeSeq: 60, maxEvents: 15 })
    expect(mid?.events).toEqual(all.slice(45, 60))
    expect(mid?.hasMore).toBe(true)
    expect(mid?.cursor).toBe(59)

    const head = await mounted.persistence.readWindow?.(SessionId('paged'), { beforeSeq: 10, maxEvents: 25 })
    expect(head?.events).toEqual(all.slice(0, 10))
    expect(head?.hasMore).toBe(false)

    const empty = await mounted.persistence.readWindow?.(SessionId('paged'), { beforeSeq: 0, maxEvents: 10 })
    expect(empty?.events).toEqual([])
    expect(empty?.hasMore).toBe(false)
    expect(empty?.cursor).toBe(-1)

    // .window-index.json was never needed or written.
    await expect(stat(windowIndexPath(path))).rejects.toThrow()
  })

  it('declines rangeOutcome on disposed tables, gapped/non-contiguous records, and missing or invalid ranges', async () => {
    const mounted = await mount(0)
    const events = turnLog(60)
    await store(mounted.persistence, 'range-edge', events)
    const path = logOf(mounted, 'range-edge')
    await mounted.persistence.open(SessionId('range-edge'), 'read')
    await vi.waitFor(async () => { await stat(frameTablePath(path)) })
    const headerLine = await readFirstHeaderLine(path)
    const headerValue = JSON.parse(headerLine) as unknown

    const disposed = new FrameTables()
    disposed.dispose()
    expect(await disposed.rangeOutcome(path, headerLine, 30, 10)).toEqual({ status: 'declined' })
    expect(await readJsonlFrameTableRangeOutcome(disposed, path, headerValue, headerLine, 30, 10)).toEqual({ status: 'declined' })

    // Corrupt a middle record's row index so findRow / validateFrameRecords declines cleanly.
    const tables = new FrameTables()
    const rawTable = await readFile(frameTablePath(path))
    // Flip record 1 length to 0 while keeping last record valid so extendTable succeeds and rangeOutcome declines.
    const badLen = Buffer.from(rawTable)
    badLen.writeUInt32LE(0, recordAt(1) + 8)
    await writeFile(frameTablePath(path), badLen)
    expect(await tables.rangeOutcome(path, headerLine, 5, 5)).toEqual({ status: 'declined' })

    // Corrupt record 1 firstRow so findRow(0) cannot locate row 0 (returns undefined).
    const badRow = Buffer.from(rawTable)
    badRow.writeBigUInt64LE(999n, recordAt(1) + 16)
    await writeFile(frameTablePath(path), badRow)
    expect(await tables.rangeOutcome(path, headerLine, 1, 1)).toEqual({ status: 'declined' })

    // Missing table returns missing; decode failure (wrong headerValue for strict decoder) declines cleanly.
    await writeFile(frameTablePath(path), rawTable)
    expect(await readJsonlFrameTableRangeOutcome(tables, path, { bad: true }, headerLine, 20, 5)).toEqual({ status: 'declined' })
    await rm(frameTablePath(path), { force: true })
    expect(await tables.rangeOutcome(path, headerLine, 20, 5)).toEqual({ status: 'missing' })
    tables.dispose()
  })
})

/** Byte offset of one table record. */
function recordAt(index: number): number {
  return 16 + index * 24
}

/** Append one frame of current-format rows directly to a generation, as a writer would. */
async function appendRawFrame(path: string, events: readonly SessionEvent[]): Promise<void> {
  await appendFile(path, await compressZstdFrame(events.map(event => `${JSON.stringify(event)}\n`).join('')))
}

async function readFirstHeaderLine(path: string): Promise<string> {
  const { scanZstdFrames, decompressZstdFrame } = await import('../src/zstd.ts')
  const bytes = await readFile(path)
  const [first] = scanZstdFrames(bytes).frames
  return (await decompressZstdFrame(bytes.subarray(first!.start, first!.end))).toString('utf8').trimEnd()
}
