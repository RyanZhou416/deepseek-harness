/**
 * Persisted frame table of one Zstandard JSONL generation (`<generation>.frames`).
 *
 * The table is an append-only binary file: a 16-byte header followed by one fixed 24-byte record per physical
 * Zstandard frame of the generation, in file order. Record 0 is the header frame; every other record names one frame's
 * byte range, the row index of its first event row, and its row count. Fixed records let a trailing window locate its
 * first frame with a binary search over positional reads instead of reading or parsing the whole table.
 *
 * The table is a rebuildable cache, never a validating path. It is used only after its header record decodes to the
 * generation's exact header line, and every served window is decoded by the seeded strict decoder, which proves the
 * selected rows. A table that names bytes past the generation end, or whose last frame no longer decodes to its
 * recorded row range, is deleted; any other failure only declines, and the caller reads the generation without it.
 * The generation is append-only between rewrites (a torn-tail repair truncates only bytes after the last complete
 * frame), so a table covering a prefix is extended by reading only the bytes written after it.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/frame-table
 */

import { randomBytes } from 'node:crypto'
import { open as openFile, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { JsonlWindowIndexFrame } from './window-index.ts'
import { createZstdFrameDecoder, scanZstdFrames, type ZstdFrameRange } from './zstd.ts'

/** Suffix appended to the generation filename for its frame table. */
const FRAME_TABLE_SUFFIX = '.frames'
/** `DSHFRM` plus a format byte pair; a different value is not a table this build reads. */
const MAGIC = Buffer.from('DSHFRM\u0000\u0001', 'latin1')
const HEADER_BYTES = 16
const RECORD_BYTES = 24
/** Internal scheduling bound between cooperative yields while counting appended frames; not deployment configuration. */
const YIELD_INTERVAL_MS = 50

/** One physical frame of a generation. */
export interface FrameTableRecord {
  /** Frame start byte in the generation file. */
  readonly offset: number
  /** Frame byte length. */
  readonly length: number
  /** Row index of the frame's first event row; 0 for the header frame. */
  readonly firstRow: number
  /** Event rows in the frame; 0 for the header frame. */
  readonly events: number
}

/** The frames a trailing window needs, read from a table that covers the whole generation. */
export interface FrameTableTail {
  /** Selected frames in file order, starting with the frame holding the window's first row. */
  readonly frames: readonly JsonlWindowIndexFrame[]
  /** First row of the window. */
  readonly startRow: number
  /** Rows in the generation. */
  readonly totalRows: number
  /** Generation size in bytes the table covered when it was read. */
  readonly sizeBytes: number
}

/** Result of consulting a generation's frame table: a usable tail, an absent table file, or a declined/corrupt table. */
export type FrameTableTailOutcome =
  | { readonly status: 'hit'; readonly tail: FrameTableTail }
  | { readonly status: 'missing' }
  | { readonly status: 'declined' }

/** The frames a bounded backwards window needs, read from a table that covers the whole generation. */
export interface FrameTableRange {
  /** Selected frames in file order covering `[startRow, endRow)`, empty when `endRow === 0`. */
  readonly frames: readonly JsonlWindowIndexFrame[]
  /** First row of the window. */
  readonly startRow: number
  /** Exclusive end row of the window. */
  readonly endRow: number
  /** Generation size in bytes the table covered when it was read. */
  readonly sizeBytes: number
}

/** Result of locating a bounded backwards window through a generation's frame table. */
export type FrameTableRangeOutcome =
  | { readonly status: 'hit'; readonly range: FrameTableRange }
  | { readonly status: 'missing' }
  | { readonly status: 'declined' }

/**
 * The table path for one generation.
 * @param generationPath - generation file path.
 * @returns the frame table path beside it.
 */
export function frameTablePath(generationPath: string): string {
  return `${generationPath}${FRAME_TABLE_SUFFIX}`
}

/**
 * Frame tables of one backend: serializes every table write per generation and tracks disposal, so teardown never
 * races a write and no two writers append to one table.
 */
export class FrameTables {
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly building = new Set<string>()
  private readonly abortController = new AbortController()
  private disposed = false

  /** Stop starting table writes and abort in-flight background table builds; a disk write already running finishes. */
  dispose(): void {
    this.disposed = true
    this.abortController.abort()
  }

  /**
   * Persist the table of a generation that a complete read just decoded, unless a table already covers it.
   * @param generationPath - generation file path.
   * @param sizeBytes - size of the decoded bytes.
   * @param frames - every frame range of those bytes, header frame first.
   * @param rows - event rows per frame, parallel to `frames`; the header frame's entry is 0.
   * @returns once the table is written or the write declined.
   */
  persistDecoded(
    generationPath: string,
    sizeBytes: number,
    frames: readonly ZstdFrameRange[],
    rows: readonly number[],
  ): Promise<void> {
    return this.serialized(generationPath, async () => {
      const existing = await readLastRecord(generationPath)
      if (existing !== undefined && existing.offset + existing.length >= sizeBytes) return
      const records: FrameTableRecord[] = []
      let firstRow = 0
      for (const [index, frame] of frames.entries()) {
        const events = rows[index] as number
        records.push({ offset: frame.start, length: frame.end - frame.start, firstRow, events })
        firstRow += events
      }
      await writeTable(generationPath, records)
    }).then(() => undefined, () => undefined)
  }

  /**
   * Cooperatively scan and persist the frame table of an unindexed Zstandard generation from bytes a window read
   * already loaded. Deduplicates concurrent builds per generation path, runs the CPU scan outside the per-path write
   * queue so concurrent reads never block behind it, aborts on disposal, and skips whenever a table already exists.
   * @param generationPath - generation file path.
   * @param headerLine - exact header record text the first frame must decode to.
   * @param bytes - complete stable bytes of the generation.
   * @returns once the table is written or the build declines.
   */
  buildFromBytes(
    generationPath: string,
    headerLine: string,
    bytes: Buffer,
  ): Promise<void> {
    if (this.disposed || this.building.has(generationPath)) return Promise.resolve()
    this.building.add(generationPath)
    return this.scanAndPersistTable(generationPath, headerLine, bytes)
      .then(() => undefined, () => undefined)
      .finally(() => {
        this.building.delete(generationPath)
      })
  }

  /** Scan `bytes` cooperatively and write a fresh table under the per-path lock if no table exists yet. */
  private async scanAndPersistTable(
    generationPath: string,
    headerLine: string,
    bytes: Buffer,
  ): Promise<void> {
    const signal = this.abortController.signal
    const scan = scanZstdFrames(bytes)
    if (scan.tornStart !== undefined || scan.frames.length < 2) return
    const [headerRange] = scan.frames
    if (headerRange === undefined || headerRange.start !== 0) return
    const headerPlain = decodeFrames(bytes, [headerRange])[0]
    if (headerPlain?.toString('utf8') !== `${headerLine}\n`) return
    const counted = await countRows(bytes, scan.frames.slice(1), signal)
    if (counted === undefined || signal.aborted) return
    const records: FrameTableRecord[] = [{
      offset: headerRange.start,
      length: headerRange.end - headerRange.start,
      firstRow: 0,
      events: 0,
    }]
    let firstRow = 0
    for (const [index, counts] of counted.entries()) {
      if (counts.rows > 0 && counts.firstSeq !== firstRow) return
      const range = scan.frames[index + 1] as ZstdFrameRange
      records.push({
        offset: range.start,
        length: range.end - range.start,
        firstRow,
        events: counts.rows,
      })
      firstRow += counts.rows
    }
    await this.serialized(generationPath, async () => {
      if (signal.aborted) return
      const exists = await stat(frameTablePath(generationPath)).then(() => true, () => false)
      if (exists) return
      await writeTable(generationPath, records)
    })
  }

  /**
   * Select the frames of a trailing window from the table, first extending it over frames appended since it was
   * written. Only the table's own records and the generation's appended bytes are read.
   * @param generationPath - generation file path.
   * @param headerLine - exact header record text the table's header frame must decode to.
   * @param startRowOf - first window row for a generation of the given row count.
   * @param signal - optional cancellation.
   * @returns the selected frames, or `undefined` when no table covers the complete generation.
   */
  async tail(
    generationPath: string,
    headerLine: string,
    startRowOf: (totalRows: number) => number,
    signal?: AbortSignal,
  ): Promise<FrameTableTail | undefined> {
    const outcome = await this.tailOutcome(generationPath, headerLine, startRowOf, signal)
    return outcome.status === 'hit' ? outcome.tail : undefined
  }

  /**
   * Like {@link tail}, distinguishing an absent table file (`missing`) from a present table that was declined or
   * discarded (`declined`), so callers only auto-build a table when none existed.
   * @param generationPath - generation file path.
   * @param headerLine - exact header record text the table's header frame must decode to.
   * @param startRowOf - first window row for a generation of the given row count.
   * @param signal - optional cancellation.
   * @returns the hit tail, `missing`, or `declined`.
   */
  async tailOutcome(
    generationPath: string,
    headerLine: string,
    startRowOf: (totalRows: number) => number,
    signal?: AbortSignal,
  ): Promise<FrameTableTailOutcome> {
    const result = await this.serialized<FrameTableTailOutcome>(generationPath, async () => {
      const covered = await extendTable(generationPath, headerLine, signal)
      if (covered === 'missing' || covered === 'declined') return { status: covered }
      const { table, sizeBytes, last } = covered
      try {
        const totalRows = last.firstRow + last.events
        const startRow = startRowOf(totalRows)
        if (!Number.isSafeInteger(startRow) || startRow < 0 || startRow >= totalRows) return { status: 'declined' }
        const first = await table.findRow(startRow)
        if (first === undefined) return { status: 'declined' }
        const frames = validateFrameRecords(await table.records(first, table.count))
        if (frames === undefined) return { status: 'declined' }
        return { status: 'hit', tail: { frames, startRow, totalRows, sizeBytes } }
      } finally {
        await table.close()
      }
    })
    return result ?? { status: 'declined' }
  }

  /**
   * Locate the contiguous frames covering a bounded backwards page before `beforeSeq`
   * via O(log N) positional binary search on the binary frame table without reading or parsing `.window-index.json`.
   * @param generationPath - generation file path.
   * @param headerLine - exact header record text the table's header frame must decode to.
   * @param beforeSeq - exclusive upper row bound of the requested window.
   * @param maxEvents - positive event bound of the requested window.
   * @param signal - optional cancellation.
   * @returns the hit range, `missing`, or `declined`.
   */
  async rangeOutcome(
    generationPath: string,
    headerLine: string,
    beforeSeq: number,
    maxEvents: number,
    signal?: AbortSignal,
  ): Promise<FrameTableRangeOutcome> {
    const result = await this.serialized<FrameTableRangeOutcome>(generationPath, async () => {
      const covered = await extendTable(generationPath, headerLine, signal)
      if (covered === 'missing' || covered === 'declined') return { status: covered }
      const { table, sizeBytes, last } = covered
      try {
        const totalRows = last.firstRow + last.events
        const endRow = Math.min(beforeSeq, totalRows)
        if (endRow === 0) return { status: 'hit', range: { frames: [], startRow: 0, endRow: 0, sizeBytes } }
        const startRow = Math.max(0, endRow - maxEvents)
        const first = await table.findRow(startRow)
        const lastIndex = await table.findRow(endRow - 1)
        if (first === undefined || lastIndex === undefined || first > lastIndex) return { status: 'declined' }
        const frames = validateFrameRecords(await table.records(first, lastIndex + 1))
        if (frames === undefined) return { status: 'declined' }
        return { status: 'hit', range: { frames, startRow, endRow, sizeBytes } }
      } finally {
        await table.close()
      }
    })
    return result ?? { status: 'declined' }
  }

  private serialized<T>(generationPath: string, task: () => Promise<T | undefined>): Promise<T | undefined> {
    // After teardown no table is read or written; every caller then reads the generation without one.
    if (this.disposed) return Promise.resolve(undefined)
    // One settled tail per generation path: a table write never overlaps another write of the same table.
    const run = (this.chains.get(generationPath) ?? Promise.resolve()).then(task)
    const settled = Promise.allSettled([run])
    this.chains.set(generationPath, settled)
    void settled.then(() => {
      if (this.chains.get(generationPath) === settled) this.chains.delete(generationPath)
    })
    return run
  }
}

/** Validate contiguous non-empty frame records and project them to window-index frames. */
function validateFrameRecords(records: readonly FrameTableRecord[]): readonly JsonlWindowIndexFrame[] | undefined {
  const frames: JsonlWindowIndexFrame[] = []
  let expectedOffset = (records[0] as FrameTableRecord).offset
  let expectedRow = (records[0] as FrameTableRecord).firstRow
  for (const record of records) {
    if (record.offset !== expectedOffset || record.firstRow !== expectedRow || record.length === 0) {
      return undefined
    }
    frames.push({ ...record, firstSeq: record.firstRow })
    expectedOffset += record.length
    expectedRow += record.events
  }
  return frames
}

/** An open table: its record count and positional record reads. */
class OpenTable {
  private constructor(private readonly handle: FileHandle, public count: number) {}

  /**
   * Open a table and validate its header; a size between records ignores the partial record a crash left.
   * @param generationPath - generation file path.
   * @param mode - `r` to read, `r+` to read and append.
   * @returns the open table, `'missing'` when no table file exists, or `'declined'` when unreadable or incompatible.
   */
  static async open(generationPath: string, mode: 'r' | 'r+'): Promise<OpenTable | 'missing' | 'declined'> {
    let handle: FileHandle
    try {
      handle = await openFile(frameTablePath(generationPath), mode)
    } catch (error: unknown) {
      // A missing or unreadable table is an absent cache.
      return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'declined'
    }
    const table = new OpenTable(handle, 0)
    const size = (await handle.stat()).size
    const header = Buffer.alloc(HEADER_BYTES)
    await handle.read(header, 0, HEADER_BYTES, 0)
    if (size < HEADER_BYTES + RECORD_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC) || header.readUInt32LE(8) !== RECORD_BYTES) {
      await table.close()
      return 'declined'
    }
    table.count = Math.floor((size - HEADER_BYTES) / RECORD_BYTES)
    return table
  }

  /**
   * Read records `[from, to)` in one positional read.
   * @param from - first record.
   * @param to - end record, exclusive.
   * @returns the decoded records.
   */
  async records(from: number, to: number): Promise<FrameTableRecord[]> {
    const bytes = Buffer.alloc((to - from) * RECORD_BYTES)
    // `count` counts only whole records, so the read is complete unless another process truncates the table.
    await this.handle.read(bytes, 0, bytes.length, HEADER_BYTES + from * RECORD_BYTES)
    const records: FrameTableRecord[] = []
    for (let position = 0; position < bytes.length; position += RECORD_BYTES) records.push(decodeRecord(bytes, position))
    return records
  }

  /**
   * Binary-search the event frame holding one row.
   * @param row - row to locate.
   * @returns the record number, or `undefined` when no event frame holds it.
   */
  async findRow(row: number): Promise<number | undefined> {
    let low = 1
    let high = this.count - 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      const record = (await this.records(middle, middle + 1))[0] as FrameTableRecord
      if (row < record.firstRow) high = middle - 1
      else if (row >= record.firstRow + record.events) low = middle + 1
      else return middle
    }
    return undefined
  }

  /**
   * Append records after the last whole record.
   * @param records - records to append.
   */
  async append(records: readonly FrameTableRecord[]): Promise<void> {
    const bytes = Buffer.alloc(records.length * RECORD_BYTES)
    for (const [index, record] of records.entries()) encodeRecord(record, bytes, index * RECORD_BYTES)
    const at = HEADER_BYTES + this.count * RECORD_BYTES
    await this.handle.truncate(at)
    await this.handle.write(bytes, 0, bytes.length, at)
    await this.handle.sync()
    this.count += records.length
  }

  /** Close the table file. */
  async close(): Promise<void> {
    await this.handle.close()
  }
}

/** A table that covers its complete generation after an extension, still open for record reads. */
interface CoveredTable {
  readonly table: OpenTable
  readonly sizeBytes: number
  readonly last: FrameTableRecord
}

/**
 * Validate a table against its generation and append records for the frames written after it.
 * @returns the open table covering the whole generation, `'missing'`, or `'declined'` (the table is deleted when it is wrong).
 */
async function extendTable(
  generationPath: string,
  headerLine: string,
  signal: AbortSignal | undefined,
): Promise<CoveredTable | 'missing' | 'declined'> {
  signal?.throwIfAborted()
  let table: OpenTable | undefined
  let keep = false
  try {
    const opened = await OpenTable.open(generationPath, 'r+')
    if (typeof opened === 'string') return opened
    table = opened
    const sizeBytes = (await stat(generationPath)).size
    const header = (await table.records(0, 1))[0] as FrameTableRecord
    const last = (await table.records(table.count - 1, table.count))[0] as FrameTableRecord
    if (header.offset !== 0 || header.firstRow !== 0 || header.events !== 0 || last.offset + last.length > sizeBytes) {
      await discard(generationPath)
      return 'declined'
    }
    // The header record must span exactly the generation's first frame and decode to the expected header line.
    const headerBytes = await readRange(generationPath, 0, header.length)
    const headerScan = scanZstdFrames(headerBytes)
    if (headerScan.tornStart !== undefined || headerScan.frames.length !== 1) {
      await discard(generationPath)
      return 'declined'
    }
    const headerPlain = decodeFrames(headerBytes, headerScan.frames)[0]
    if (headerPlain?.toString('utf8') !== `${headerLine}\n`) {
      await discard(generationPath)
      return 'declined'
    }
    const end = last.offset + last.length
    if (end === sizeBytes) {
      keep = true
      return { table, sizeBytes, last }
    }
    // The appended bytes, preceded by the last recorded frame, which must still decode to its recorded rows.
    const bytes = await readRange(generationPath, last.offset, sizeBytes - last.offset)
    const scan = scanZstdFrames(bytes)
    const [lastRange] = scan.frames
    if (lastRange === undefined || lastRange.start !== 0 || lastRange.end !== last.length) {
      await discard(generationPath)
      return 'declined'
    }
    // A torn tail is the write path's to repair; the table covers only what it can validate.
    if (scan.tornStart !== undefined) return 'declined'
    // The header record holds no row; any other recorded frame is re-counted.
    const recountsLast = last.events > 0
    const counted = await countRows(bytes, recountsLast ? scan.frames : scan.frames.slice(1), signal)
    if (counted === undefined) {
      await discard(generationPath)
      return 'declined'
    }
    const appendedRows = recountsLast ? counted.slice(1) : counted
    const lastRows = counted[0]
    if (recountsLast && (lastRows?.rows !== last.events || (lastRows.rows > 0 && lastRows.firstSeq !== last.firstRow))) {
      await discard(generationPath)
      return 'declined'
    }
    const appended: FrameTableRecord[] = []
    let firstRow = last.firstRow + last.events
    for (const [index, counts] of appendedRows.entries()) {
      const range = scan.frames[index + 1] as ZstdFrameRange
      if (counts.rows > 0 && counts.firstSeq !== firstRow) {
        await discard(generationPath)
        return 'declined'
      }
      appended.push({ offset: last.offset + range.start, length: range.end - range.start, firstRow, events: counts.rows })
      firstRow += counts.rows
    }
    signal?.throwIfAborted()
    await table.append(appended)
    keep = true
    return { table, sizeBytes, last: appended.at(-1) as FrameTableRecord }
  } catch {
    // An unreadable table or generation declines; the caller reads the generation without the table.
    signal?.throwIfAborted()
    return 'declined'
  } finally {
    if (!keep) await table?.close()
  }
}

/** Rows of one frame and the seq of its first row. */
interface FrameRows {
  readonly rows: number
  readonly firstSeq: number | undefined
}

/**
 * Count the rows of each frame; every non-empty frame must end on a record boundary and start with a row carrying a seq.
 * @returns one entry per frame, or `undefined` when a frame is not a whole number of rows.
 */
async function countRows(
  bytes: Buffer,
  frames: readonly ZstdFrameRange[],
  signal: AbortSignal | undefined,
): Promise<FrameRows[] | undefined> {
  const counted: FrameRows[] = []
  const decoder = createZstdFrameDecoder()
  try {
    let deadline = performance.now() + YIELD_INTERVAL_MS
    for (const plaintext of decoder.decode(bytes, frames)) {
      if (plaintext.length === 0) {
        counted.push({ rows: 0, firstSeq: undefined })
        continue
      }
      if (plaintext.at(-1) !== 0x0A) return undefined
      const firstLine = plaintext.subarray(0, plaintext.indexOf(0x0A)).toString('utf8')
      const seq: unknown = (JSON.parse(firstLine) as { seq?: unknown }).seq
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined
      let rows = 0
      for (let newline = plaintext.indexOf(0x0A); newline !== -1; newline = plaintext.indexOf(0x0A, newline + 1)) rows += 1
      counted.push({ rows, firstSeq: seq })
      if (performance.now() >= deadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        deadline = performance.now() + YIELD_INTERVAL_MS
      }
    }
    return counted
  } finally {
    decoder.close()
  }
}

/** Decode frames of one buffer into owned plaintext copies; a corrupt frame throws. */
function decodeFrames(bytes: Buffer, frames: readonly ZstdFrameRange[]): Buffer[] {
  const decoder = createZstdFrameDecoder()
  try {
    return [...decoder.decode(bytes, frames)].map(plaintext => Buffer.from(plaintext))
  } finally {
    decoder.close()
  }
}

/** Delete a table that disagrees with its generation. */
async function discard(generationPath: string): Promise<undefined> {
  await rm(frameTablePath(generationPath), { force: true })
  return undefined
}

/** The last record of a generation's table, or `undefined` without a readable table. */
async function readLastRecord(generationPath: string): Promise<FrameTableRecord | undefined> {
  const table = await OpenTable.open(generationPath, 'r')
  if (typeof table === 'string') return undefined
  try {
    return (await table.records(table.count - 1, table.count))[0]
  } finally {
    await table.close()
  }
}

/** Write a complete table through a synced temporary file and an atomic rename. */
async function writeTable(generationPath: string, records: readonly FrameTableRecord[]): Promise<void> {
  const target = frameTablePath(generationPath)
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`
  const bytes = Buffer.alloc(HEADER_BYTES + records.length * RECORD_BYTES)
  MAGIC.copy(bytes, 0)
  bytes.writeUInt32LE(RECORD_BYTES, 8)
  for (const [index, record] of records.entries()) encodeRecord(record, bytes, HEADER_BYTES + index * RECORD_BYTES)
  const handle = await openFile(temporary, 'wx', 0o600)
  try {
    await handle.write(bytes, 0, bytes.length, 0)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temporary, target)
  } finally {
    // After a rename the temporary path is gone and this is a no-op; after a failed one it removes the copy.
    await rm(temporary, { force: true })
  }
}

/** Read one exact byte range of a generation; a range past the end throws. */
async function readRange(path: string, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  const handle = await openFile(path, 'r')
  try {
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
      if (bytesRead === 0) throw new Error(`generation ends before byte ${start + length}`)
      offset += bytesRead
    }
    return buffer
  } finally {
    await handle.close()
  }
}

function encodeRecord(record: FrameTableRecord, bytes: Buffer, at: number): void {
  bytes.writeBigUInt64LE(BigInt(record.offset), at)
  bytes.writeUInt32LE(record.length, at + 8)
  bytes.writeUInt32LE(record.events, at + 12)
  bytes.writeBigUInt64LE(BigInt(record.firstRow), at + 16)
}

function decodeRecord(bytes: Buffer, at: number): FrameTableRecord {
  return {
    offset: Number(bytes.readBigUInt64LE(at)),
    length: bytes.readUInt32LE(at + 8),
    events: bytes.readUInt32LE(at + 12),
    firstRow: Number(bytes.readBigUInt64LE(at + 16)),
  }
}
