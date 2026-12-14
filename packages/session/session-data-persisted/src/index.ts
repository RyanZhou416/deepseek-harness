/**
 * Persisted SessionData service (`ctx.sessionData`): Session events stay in
 * memory and are stored through the session persistence backend resolved in
 * the service's domain at each call. Persisted states are read back from the
 * projection cache resolved the same way: a read open seeds the data's state
 * cells from the rows the cache accepts for it, folding each seeded key to the
 * log end to validate its row (a row its key cannot fold through the log is
 * dropped, and that key folds from `init` on its first read like a key without
 * a row); nothing folds otherwise and the open never throws for a row.
 * `getStatesFromCache` decodes the rows the cache accepts for a header without
 * opening the log.
 * @module @deepseek-ai/dsh-session-data-persisted
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  adoptSessionEvent, checkSessionLog, interruptedTurnClosers, SessionLogOffset, windowResumeMismatch,
} from '@deepseek-ai/dsh-session'
import type { CheckSessionLogResult, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { appendInheritedSeedMarker, SESSION_DATA_CORRUPT, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions,
  SessionStateKeySelection, SessionStateSnapshot,
} from '@deepseek-ai/dsh-session-data'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionAccess, SessionHandle, SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import type { CachedSnapshotOptions } from '@deepseek-ai/dsh-session-projection-cache'
import { validateSessionLog } from '@deepseek-ai/dsh-session-store'
import { ReadonlyPersistedSessionData, PersistedSessionData } from './data.ts'

/**
 * {@link SessionDataService} whose data stores events through
 * `ctx.sessionPersistence` when it is mounted, and whose persisted states are
 * read from `ctx.sessionProjectionCache` when it is mounted; neither service is
 * a declared injection.
 */
export class PersistedSessionDataService extends SessionDataService {
  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    const { seed, inheritedEventCount, parentSource, signal } = options
    const log = checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot')
    if (parentSource !== undefined) {
      appendInheritedSeedMarker(log)
      // Storage receives the complete fork log at creation, so it must pass
      // surface replay before any byte is stored.
      validateSessionLog(log.header, log.events, log.inheritedEventCount, 'shared-frozen', this.ctx.get('sessions')?.messageProjections)
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return new PersistedSessionData(log, this)
    const handle = await persistence.create(log.header, {
      inheritedEventCount: log.inheritedEventCount,
      ...parentSource === undefined ? {} : { parentSource: { ...parentSource, events: log.events } },
      ...signal === undefined ? {} : { signal },
    })
    return new PersistedSessionData(log, this, { handle, storedCount: parentSource === undefined ? 0 : log.events.length })
  }

  open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  async open(id: SessionId, options: SessionDataWriteOptions | SessionDataReadOptions): Promise<ReadonlySessionData> {
    // Checked before the handle opens so that an expired service touches no storage.
    this.assertLive(id)
    return options.mode === 'write'
      ? await this.openWrite(id, options.signal, options.windowMinEvents)
      : await this.openRead(id, options.signal)
  }

  /** Open a stored Session through the persistence backend mounted in this service's domain; the caller owns the handle. */
  private openHandle(id: SessionId, access: SessionAccess, signal: AbortSignal | undefined): Promise<SessionHandle> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return Promise.reject(new SessionPersistenceNotFoundError(id))
    return persistence.open(id, access, signal === undefined ? {} : { signal })
  }

  private async openWrite(
    id: SessionId,
    signal: AbortSignal | undefined,
    windowMinEvents?: number,
  ): Promise<SessionData> {
    if (windowMinEvents !== undefined && windowMinEvents > 0) {
      const windowed = await this.tryOpenWindow(id, signal, windowMinEvents)
      if (windowed !== undefined) return windowed
    }
    const handle = await this.openHandle(id, 'write', signal)
    try {
      // The read, crash repair, and closer write of the agent loop's resume
      // path. Semantic crash repair belongs above storage: persistence returns
      // the physically valid log; an interrupted final turn receives synthetic
      // closers that are validated with the log and stored before the Session exists.
      const read = await handle.read(0, undefined, signal === undefined ? {} : { signal })
      signal?.throwIfAborted()
      const closers = interruptedTurnClosers(read.events)
      const log = checkSessionLog(
        id, structuredClone(handle.header), [...read.events, ...closers], handle.inheritedEventCount, read.eventState,
      )
      if (closers.length > 0) await handle.append(closers)
      const data = new PersistedSessionData(log, this, { handle, storedCount: log.events.length })
      const cache = this.ctx.get('sessionProjectionCache')
      if (typeof cache?.checkpointRowsFor === 'function') {
        this.states.restoreFromCheckpoint(data, cache.checkpointRowsFor(data) ?? {})
      }
      return data
    } catch (error: unknown) {
      await handle.close().catch((_closeError: unknown) => {
        // The open failure remains primary when releasing the write handle fails.
      })
      throw error
    }
  }

  /**
   * Attempt a trailing-window write open backed by the projection cache's resume
   * state, returning `undefined` whenever any precondition fails so {@link openWrite}
   * falls back cleanly to a complete-log open.
   */
  private async tryOpenWindow(
    id: SessionId,
    signal: AbortSignal | undefined,
    minEvents: number,
  ): Promise<SessionData | undefined> {
    const persistence = this.ctx.get('sessionPersistence')
    const cache = this.ctx.get('sessionProjectionCache')
    const openWindow = persistence?.openWindow?.bind(persistence)
    const plan = cache === undefined || openWindow === undefined ? undefined : cache.windowResume(id)
    if (cache === undefined || plan === undefined || openWindow === undefined) return undefined
    const endHint = plan.resume.throughSeq + 1
    if (endHint < minEvents || plan.floor * 2 < endHint) return undefined
    const opened = await openWindow(id, { fromSeq: plan.floor, endHint }, signal === undefined ? {} : { signal })
    if (opened === undefined) return undefined
    let acceptedData: SessionData | undefined
    try {
      signal?.throwIfAborted()
      const { handle, window: windowRead, readPrefix } = opened
      const first = windowRead.events[0]
      if (!plan.matches(handle.header, handle.inheritedEventCount) || first === undefined || first.seq > plan.floor) {
        return undefined
      }
      const base = SessionLogOffset(first.seq)
      const accepted = windowRead.events.map((source, offset) => {
        const event = adoptSessionEvent(source)
        if (event.seq !== base + offset) {
          throw new Error(`session "${id}" window event at offset ${offset} has seq ${event.seq}; expected ${base + offset}`)
        }
        return event
      })
      const mismatch = windowResumeMismatch(plan.resume.throughSeq, plan.resume.surface.nodes, accepted, plan.resume.pinnedEvents)
      if (mismatch !== undefined) {
        return undefined
      }
      const registeredProjections: ReadonlySet<string> = new Set((this.ctx.get('sessions')?.messageProjections ?? []).map(p => p.type))
      if (!plan.resume.surface.projectionTypes.every(type => registeredProjections.has(type))) {
        return undefined
      }
      // Interrupted-turn recovery derives closers from the last turn inside the window.
      if (!accepted.some(event => event.type === 'turn/start')) {
        return undefined
      }
      const closers = interruptedTurnClosers(accepted)
      const combined = closers.length === 0 ? accepted : [...accepted, ...closers]
      const last = combined.at(-1)
      if (last === undefined) return undefined
      const endSeq = last.seq
      const checkpointRows = cache.checkpointRowsForHeader(handle.header)
      const kernelKeys = new Set(['requestHeader', 'requestContext', 'toolHistory'])
      if (checkpointRows === undefined || !this.states.coversWindowFloor(checkpointRows, base, endSeq, kernelKeys)) {
        return undefined
      }
      if (closers.length > 0) await handle.append(closers)
      const log: CheckSessionLogResult = {
        header: structuredClone(handle.header),
        events: combined,
        inheritedEventCount: handle.inheritedEventCount,
      }
      const data = new PersistedSessionData(log, this, {
        handle,
        storedCount: base + combined.length,
        window: {
          base,
          resume: plan.resume,
          loadPrefix: () => {
            const prefix = readPrefix()
            return { events: prefix.events, eventState: prefix.eventState }
          },
          checkpointRows,
        },
      })
      this.states.restoreFromCheckpoint(data, checkpointRows)
      const headerOk = this.states.seedWindowState(data, 'requestHeader', plan.resume.requestHeader ?? null, plan.resume.throughSeq)
      const contextOk = this.states.seedWindowState(data, 'requestContext', plan.resume.requestContext ?? null, plan.resume.throughSeq)
      const toolFloor = SessionLogOffset(plan.resume.toolSeriesSeq ?? 0)
      const toolsOk = toolFloor >= base
        ? this.states.seedWindowFromFloor(data, 'toolHistory', toolFloor)
        : false
      if (!headerOk || !contextOk || !toolsOk) {
        return undefined
      }
      acceptedData = data
      return data
    } catch (windowError: unknown) {
      if (signal?.aborted) throw windowError
      // Any window-open mismatch or decode failure falls back cleanly to a complete-log open.
      return undefined
    } finally {
      if (acceptedData === undefined) {
        await opened.handle.close().catch((_closeError: unknown) => {
          // The complete-log fallback re-opens the handle; a close failure on the declined window is secondary.
        })
      }
    }
  }

  private async openRead(id: SessionId, signal: AbortSignal | undefined): Promise<ReadonlySessionData> {
    const handle = await this.openHandle(id, 'read', signal)
    let read: SessionHandleReadResult
    try {
      read = await handle.read(0, undefined, signal === undefined ? undefined : { signal })
    } catch (error: unknown) {
      try {
        await handle.close()
      } catch (_closeAfterReadFailed) {
        // The read failure is the actionable cause; a close failure on the same broken handle adds nothing.
      }
      throw error
    }
    await handle.close()
    const stored = read.events
    // Closers stay in memory: a reader must not write to the stored log.
    const events = [...stored, ...interruptedTurnClosers(stored)]
    let log: CheckSessionLogResult
    try {
      log = checkSessionLog(id, structuredClone(handle.header), events, handle.inheritedEventCount, read.eventState)
      validateSessionLog(log.header, log.events, log.inheritedEventCount, read.eventState, this.ctx.get('sessions')?.messageProjections)
    } catch (error: unknown) {
      throw new HarnessError(error instanceof Error ? error.message : 'unknown error', SESSION_DATA_CORRUPT, { cause: error })
    }
    const data = new ReadonlyPersistedSessionData(log, this, { persistedEventCount: SessionLogOffset(stored.length) })
    // Seed the cells from the cache rows that match this data, validating each row through the log;
    // every key folds on its first read.
    this.states.restoreFromCheckpoint(data, this.ctx.get('sessionProjectionCache')?.checkpointRowsFor(data) ?? {})
    return data
  }

  /**
   * Decode the stored rows `ctx.sessionProjectionCache` accepts for `header`;
   * runs no transition and opens no log. The record must belong to the
   * header's lifecycle at the header's Session format version, or at a lower
   * one with `acceptLowerFormatVersion: true`. The State Map serves each selected row whose
   * key is live at the row's `stateVersion` and whose state passes the
   * `stateSchema`; `asOfSeq` is the lowest served row's seq.
   */
  override getStatesFromCache(
    header: SessionHeader,
    keys?: SessionStateKeySelection,
    options?: CachedSnapshotOptions,
  ): SessionStateSnapshot | undefined {
    const rows = this.ctx.get('sessionProjectionCache')?.checkpointRowsForHeader(header, options)
    return rows === undefined ? undefined : this.states.decodeCheckpoint(rows, keys)
  }
}

export default PersistedSessionDataService
