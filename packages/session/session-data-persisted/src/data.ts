/**
 * Persisted Session data: every event stays in memory; writable data stores
 * them through its persistence write handle when it owns one.
 * @module @deepseek-ai/dsh-session-data-persisted/data
 */

import { adoptSessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { buildForkCreation, ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionData, SessionDataService, SessionDataWindow, SessionForkOptions } from '@deepseek-ai/dsh-session-data'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'

/**
 * Persisted data holding all persisted-data behavior: the bound creating
 * service, an optional persistence write handle with its stored count, and
 * `flush` and `close` serialized in call order (both do nothing without a
 * handle). The inherited `writable` flag alone separates read-only from
 * writable instances: this class is read-only and its `append` throws
 * `HarnessError` with code `SESSION_DATA_READONLY`; the writable
 * {@link PersistedSessionData} only overrides the flag. Capabilities that go
 * through the bound service (fork) attach here.
 * Opened for reading, it is a snapshot taken at open with `persistedEventCount`.
 */
export class ReadonlyPersistedSessionData extends ReadonlyArraySessionData {
  /** Events read from storage, excluding in-memory interrupted-turn closers; only data opened for reading has it. */
  readonly persistedEventCount?: SessionLogOffset
  private readonly handle: SessionHandle | undefined
  private storedCount: number
  private queue: Promise<void> = Promise.resolve()
  private closing: Promise<void> | undefined

  /**
   * @param log - validated log; the data takes ownership of `log.events`.
   * @param service - the `sessionData` service the data binds: the service that creates or opens it.
   * @param options.handle - owned write handle, released by {@link close}; omitted without a persistence backend or for reading.
   * @param options.storedCount - number of leading events the handle already stores.
   * @param options.persistedEventCount - events read from storage, excluding in-memory interrupted-turn closers; read opens always pass it.
   */
  constructor(
    log: CheckSessionLogResult,
    service: SessionDataService,
    options: {
      readonly handle?: SessionHandle
      readonly storedCount?: number
      readonly persistedEventCount?: SessionLogOffset
      readonly window?: SessionDataWindow
    } = {},
  ) {
    super(log, service, options.window)
    this.handle = options.handle
    this.storedCount = options.storedCount ?? 0
    if (options.persistedEventCount !== undefined) this.persistedEventCount = options.persistedEventCount
  }

  /**
   * Append to the owned handle only the events it has not stored: the seed,
   * inherited or resume markers, and recovery closers buffered before the
   * Session enters the store. Live events committed after entry are stored by
   * the persistence backend's `session/event` listener through the same
   * handle, so flushing after entry can append that batch a second time.
   * Does nothing without a handle.
   * @returns a promise that settles after the buffered prefix reaches the handle.
   */
  override flush(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.serial(async () => {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const suffix = this.snapshotEvents(SessionLogOffset(this.storedCount))
      if (suffix.length > 0) await handle.append(suffix)
      this.storedCount += suffix.length
    })
  }

  override close(): Promise<void> {
    const handle = this.handle
    if (handle === undefined) return Promise.resolve()
    return this.closing ??= this.serial(() => handle.close())
  }

  /**
   * Trim resident events below `newBase` once the owned write handle has durably
   * persisted at least `newBase` events and can re-read them lazily from disk.
   * @param newBase - new first resident sequence (`firstResidentSeq < newBase <= seq`).
   * @param pinnedEvents - pre-window system messages that remain on the active surface.
   * @returns `true` when the resident prefix was trimmed; `false` when ineligible.
   */
  trimResidentPrefix(
    newBase: SessionLogOffset,
    pinnedEvents?: readonly SessionEvent<'system/message'>[],
  ): boolean {
    if (!this.writable || this.handle === undefined) return false
    if ((this.handle.flushedEventCount ?? 0) < newBase) return false
    const readPrefix = this.handle.createPrefixReader?.(newBase)
    if (readPrefix === undefined) return false
    const trimmed = this.trimResidentPrefixWith(newBase, pinnedEvents, () => {
      const prefix = readPrefix()
      return { events: prefix.events, eventState: prefix.eventState }
    })
    if (trimmed && this.storedCount < newBase) this.storedCount = newBase
    return trimmed
  }

  /**
   * Read an arbitrary contiguous event range without materializing a trimmed
   * resident prefix into in-memory `events` or `Session.log`. Pre-window
   * events are read asynchronously from the owned persistence handle and
   * combined with any overlapping resident tail, leaving `firstResidentSeq`
   * unchanged so callers never bloat live-session V8 heap residency.
   * @param fromSeq - inclusive start sequence (default 0).
   * @param toSeqExclusive - exclusive end sequence (default current `seq`).
   * @returns frozen event slice over `[fromSeq, toSeqExclusive)`.
   */
  override async readEvents(
    fromSeq: SessionLogOffset = SessionLogOffset(0),
    toSeqExclusive: SessionLogOffset = this.seq,
  ): Promise<readonly SessionEvent[]> {
    const end = SessionLogOffset(Math.min(toSeqExclusive, this.seq))
    if (fromSeq >= end) return Object.freeze([])
    const residentBase = this.firstResidentSeq
    const handle = this.handle
    if (fromSeq >= residentBase || handle === undefined) {
      // oxlint-disable-next-line typescript/no-deprecated -- Resident-only slice; never triggers materializePrefix().
      return this.snapshotEvents(fromSeq, end)
    }
    const preEnd = Math.min(end, residentBase)
    const needed = preEnd - fromSeq
    const stored = await handle.read(fromSeq, needed)
    if (stored.events.length !== needed) {
      throw new Error(
        `session "${this.header.id}" persisted read [${String(fromSeq)}, ${String(preEnd)}) returned ${String(stored.events.length)} events; expected ${String(needed)}`,
      )
    }
    const prefix = stored.events.map((source, offset) => {
      const event = adoptSessionEvent(source)
      if (event.seq !== fromSeq + offset) {
        throw new Error(
          `session "${this.header.id}" persisted event at offset ${String(offset)} has seq ${String(event.seq)}; expected ${String(fromSeq + offset)}`,
        )
      }
      return event
    })
    if (end <= residentBase) return Object.freeze(prefix)
    // oxlint-disable-next-line typescript/no-deprecated -- Resident-only tail; fromSeq === residentBase never triggers materializePrefix().
    const tail = this.snapshotEvents(residentBase, end)
    return Object.freeze([...prefix, ...tail])
  }

  /**
   * Create the fork child through the bound `sessionData` service's `create`; the child binds that same service.
   * Reads the parent prefix asynchronously so a windowed parent never materializes its trimmed prefix into RAM.
   * @throws `HarnessError` with code `SESSION_DATA_SERVICE_UNAVAILABLE` when the bound service has expired; nothing is stored then.
   */
  override async fork(childId: SessionId, options: SessionForkOptions): Promise<SessionData> {
    const limit = SessionLogOffset(Math.min(options.at + 1, this.seq))
    const preloaded = await this.readEvents(SessionLogOffset(0), limit)
    const { header, options: creation } = buildForkCreation(this, childId, options, preloaded)
    return await this.service.create(header, creation)
  }

  /** Run `operation` after every earlier flush or close settles; a failure does not block later ones. */
  private serial(operation: () => Promise<void>): Promise<void> {
    const run = this.queue.then(operation)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}

/** Writable persisted data: {@link ReadonlyPersistedSessionData} with its `writable` flag set. */
export class PersistedSessionData extends ReadonlyPersistedSessionData implements SessionData {
  protected override get writable(): boolean {
    return true
  }
}
