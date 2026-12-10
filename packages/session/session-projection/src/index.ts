/**
 * Service Definition and drive registry for the session-projection capability seam: the merge-extensible client-view type
 * table, the `ProjectionDefinition` state-driven computation unit contract,
 * and the `ctx.sessionProjections` registry that DRIVES every registered unit
 * forward eagerly over committed session events. Domain host plugins
 * contribute pure folds and optional client views; the framework owns the
 * subscription, the per-session watermark cache, and change notification;
 * carriers consume the snapshot read face and the change feed. Neither side
 * knows the other
 * (capability-seam three-way split). Design authority: the session-projection
 * RFC (.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
 *
 * Whole-value event rule (load-bearing): a state-carrying log event MUST
 * carry the complete post-change state, never a bare delta — it keeps every
 * unit's transition trivially cheap and every served value self-describing.
 *
 * @module @deepseek-ai/dsh-session-projection
 */

import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import type { ZodType } from 'zod'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  Session,
  SessionEvent,
  SessionHeader,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionProjections: SessionProjectionRegistry
  }
}

import type {
  SessionProjectionMap,
  SessionProjectionViewValue,
} from './types.ts'

export type {
  SessionProjectionMap,
  SessionProjectionSummaryExcluded,
  SessionProjectionSummaryExcludedKey,
  SessionProjectionSummaryValues,
  SessionProjectionViewValue,
  SessionProjectionViewValues,
} from './types.ts'

/** An effect-owned registration with a reader retained independently of registration. */
export interface ProjectionHandle<S> {
  /**
   * Read the current state, including after unregistering, by folding new
   * Session events with this handle's original unit. Do not mutate the live value.
   * After the final release, a read also advances the released cell that
   * `checkpoint(session)` serves, until the key registers again.
   * @param session - Session whose committed events are folded.
   * @returns the projection state at the Session's current cursor.
   */
  stateOf(session: Session): S
  /**
   * Create a reader for one exact Session without reading state or preparing it.
   * The reader retains this unit after unregistration and owns no disposal.
   * @param session - Session whose committed events the bound reader folds.
   * @returns a synchronous callback with the same state and failures as `stateOf(session)`.
   */
  readerFor(session: Session): () => S
  /**
   * Unregister from global drives and snapshots without invalidating this reader.
   * @returns a promise that resolves when this registration is released.
   */
  dispose(): Promise<void>
}

/**
 * One domain's state-driven computation unit: a pure synchronous fold plus
 * declarations and an optional client view — never an opaque getter. The framework drives
 * `apply` on every committed session event; the domain holds no
 * subscriptions and owns only the computation. All functions MUST be
 * synchronous (an async unit would tear the carriers' consistency cut), and
 * `state` MUST be plain JSON (the persisted-cache precondition).
 */
export interface ProjectionDefinition<K extends string, S> {
  /** The projection key this unit owns. */
  key: K
  /** Validates persisted state before it seeds a fold. */
  stateSchema: ZodType<S>
  /**
   * State for the empty log and its immutable Session metadata.
   * @param header - immutable metadata for the Session being projected.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @returns the initial state.
   */
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): NoInfer<S>
  /**
   * Pure transition: previous state + one committed event → next state. A
   * unit uninterested in an event MUST return the same state reference — an
   * unchanged reference (`Object.is`) produces zero downstream work.
   * @param state - the state covering all prior events.
   * @param event - the next committed session event.
   * @returns the next state (same reference when the event is not the unit's).
   */
  apply(state: NoInfer<S>, event: SessionEvent): NoInfer<S>
  /** Client view. Omit for host-only units. */
  wire?: K extends keyof SessionProjectionMap ? {
    /** Validates the wire payload before it leaves the host. */
    viewSchema: ZodType<SessionProjectionViewValue<SessionProjectionMap[K]>>
    /**
     * State → wire payload (the read-side projection). The live drive keeps
     * the two latest raw results and compares them with `Object.is`; an
     * object-valued view must reuse its reference to suppress publication
     * across internal-only state changes.
     * @param state - the current state.
     * @returns the whole current value for this unit's key.
     */
    view(state: NoInfer<S>): SessionProjectionViewValue<SessionProjectionMap[K]>
    /**
     * Bound the value every Client wire payload carries: Session summaries,
     * control baselines and frames, follow opening blocks and projection
     * frames, and explicit `session.projections` reads. Host snapshots,
     * checkpoints, and every Host-internal fold stay complete. The view must be
     * an append-only array whose items carry a string `id`, and this function
     * must return its newest suffix; a Client reads older items through
     * `session.projectionPage`, which slices the complete array by index. The
     * function runs for every pushed value of this key and MUST be pure and cheap.
     * @default undefined (Client payloads carry the complete view)
     */
    hintView?(value: SessionProjectionViewValue<SessionProjectionMap[K]>): SessionProjectionViewValue<SessionProjectionMap[K]>
    /**
     * Whether a Session summary carries this unit; omitted means `true`.
     * Declare `false` on a key whose map entry carries the
     * `SessionProjectionSummaryExcluded` mark: the runtime key set follows this
     * field, while the client view type follows the mark.
     * @default true
     */
    summary?: boolean
    /**
     * Whether Session Controller change streams (the control stream and follow
     * `projectionChanges`) publish this unit's changes; omitted means `true`.
     * Declare `false` when every consumer derives live changes from the
     * Session events it already follows and needs this value only at an
     * opening or an explicit read. The registry change feeds still fire.
     * @default true
     */
    live?: boolean
  } : never
  /**
   * Non-negative persisted-cache invalidation version. Bump when state fields or fold
   * semantics change, except for optional additions whose absence preserves historical
   * meaning and whose old-checkpoint suffix replay matches full replay. Test that
   * equivalence before retaining a version; schema acceptance alone is insufficient.
   */
  stateVersion: number
}

/**
 * Change-feed listener: one unit's raw `view` result changed by `Object.is`
 * for one session. `value` is the schema-validated output; `seq` is the
 * unit's watermark at emission (the seq of the event that caused the change).
 */
export type ProjectionChangeListener = (
  session: Session,
  key: Extract<keyof SessionProjectionMap, string>,
  value: unknown,
  seq: SessionSeq,
) => void

/**
 * Event-level change-feed listener: one committed event changed the raw `view`
 * result of at least one client-visible unit by `Object.is` for one session.
 * `changes` holds one entry per such unit in registration order, each with the
 * unit's `key` and its schema-validated view as `val`; `seq` is the seq of the
 * causing event.
 */
export type ProjectionEventChangeListener = (
  session: Session,
  changes: readonly { readonly key: Extract<keyof SessionProjectionMap, string>; readonly val: unknown }[],
  seq: SessionSeq,
) => void

/** Optional filter scoping which `(session, key)` pairs an {@link SessionProjectionRegistry.onEventChanged} listener observes. */
export interface ProjectionEventChangeOptions {
  /** Return `true` when this listener wants changes for `(session, key)`. Omitting receives every client-visible key. */
  readonly filter?: (session: Session, key: Extract<keyof SessionProjectionMap, string>) => boolean
}

/** Per-unit reuse entry supplied by an internal cache owner that retains immutable cloned checkpoint values. */
export interface CheckpointReuseEntry {
  readonly state: unknown
  readonly ver: number
  readonly seq: SessionSeqCursor
  readonly val: unknown
  /** True once `val` has passed lossless-JSON validation for this immutable entry. */
  jsonValidated: boolean
}
/**
 * One read's client-visible key selection: an explicit key list, or a derived
 * set such as {@link SessionProjectionRegistry.summaryKeys}. A set is used as
 * given; only a list is copied into one.
 */
export type ProjectionKeySelection =
  | readonly Extract<keyof SessionProjectionMap, string>[]
  | ReadonlySet<Extract<keyof SessionProjectionMap, string>>

/**
 * Narrow one key selection to the set a read loop consults. A caller that
 * already holds a set (such as `summaryKeys()`) is served without a copy; only
 * an explicit list allocates.
 * @param keys - the caller's selection, or `undefined` for every key.
 * @returns the selection as a set, or `undefined` when no selection was given.
 */
function selectedKeys(keys: ProjectionKeySelection | undefined): ReadonlySet<string> | undefined {
  if (keys === undefined) return undefined
  return keys instanceof Set ? keys : new Set<string>(keys)
}

/**
 * One consistent read cut over every registered client-visible unit for one session.
 * `asOfSeq` is the shared watermark — the seq of the last event every value
 * reflects (`-1` for an empty log).
 */
export interface ProjectionSnapshot {
  /** Seq of the last event the values reflect; -1 for an empty log. */
  asOfSeq: SessionSeqCursor
  /** Whole current client value per registered key. */
  values: Partial<SessionProjectionMap>
}

/**
 * One unit's checkpoint: its internal state (plain JSON by the unit
 * contract), the seq of the last event folded into it, and the unit
 * `stateVersion` that produced it — the persisted projection-cache row
 * `(sessionId, key, ver, seq, val)` minus the two outer keys. A row is
 * never authoritative, only a fold shortcut: `restore` discards it on a
 * version mismatch or when it claims events past the stored log end.
 */
export interface ProjectionCheckpointRow {
  /** The registering unit's `stateVersion` at fold time. */
  ver: number
  /** Seq of the last event folded into `val`; -1 for the empty log. */
  seq: SessionSeqCursor
  /** The unit's internal state — plain JSON per the unit contract. */
  val: unknown
}

/** Checkpoint rows keyed by projection key (one session's persisted cache value). */
export type ProjectionCheckpoint = Record<string, ProjectionCheckpointRow>

/** Prefix of the checkpoint rows that hold {@link CheckpointExtension} values instead of unit states. */
const EXTENSION_ROW_PREFIX = '$ext:'

/**
 * State a plugin keeps outside the projection fold but stores with each checkpoint, so a restore can seed it at the
 * checkpoint cut and fold only the later events itself.
 */
export interface CheckpointExtension {
  /** Format of the exported value; rows written with another version are not served. */
  readonly version: number
  /**
   * Export the plugin's state through the Session's last committed event.
   * @param session - the Session being checkpointed.
   * @returns a plain JSON value, or `undefined` to store no row.
   */
  export(session: Session): unknown
  /**
   * Whether one exported value is internally consistent with the Session it describes. A rejected value is not
   * stored: the checkpoint row it would have written is exactly what a later restore would trust without a log read,
   * so a stale or mismatched value must cost a rebuild instead of poisoning every later checkpoint.
   * @param session - the Session being checkpointed.
   * @param value - the value {@link export} returned.
   * @returns true when the value may be stored; a throwing check counts as a rejection.
   */
  readonly validate?: (session: Session, value: unknown) => boolean
}

/** One stored {@link CheckpointExtension} value and the last event it includes. */
export interface CheckpointExtensionState {
  /** Last event the value includes. */
  readonly seq: SessionSeqCursor
  /** The exported value as stored; validate it before use. */
  readonly value: unknown
}

/** Type-erased unit view the drive machinery works with (the registration contract already proved the typed form). */
interface ErasedDefinition {
  key: string
  stateSchema: { parse(value: unknown): unknown }
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): unknown
  apply(state: unknown, event: SessionEvent): unknown
  wire: {
    viewSchema: { parse(value: unknown): unknown }
    view(state: unknown): unknown
    /** Declared wire narrowing for pushed values; absent means pushes carry the complete view. */
    hint: ((value: unknown) => unknown) | undefined
    /** Whether a Session summary carries this unit (false when the unit declared `summary: false`). */
    summary: boolean
    /** Whether change streams publish this unit (false when the unit declared `live: false`). */
    live: boolean
  } | undefined
  stateVersion: number
}

/** Per-session per-unit watermark and fixed live-drive view buffer. */
interface UnitCell {
  state: unknown
  /** Seq of the last event passed through `apply` (regardless of change). */
  observedSeq: SessionSeqCursor
  /** `[previousView, currentView]`; undefined slots mean no cached comparison. */
  readonly views: [unknown, unknown]
}

/**
 * One shared unit and its per-session cells. After the final release the entry
 * stays in the table as a released predecessor until its key registers again,
 * keeping its definition closures referenced; acquired readers retain it beyond
 * that replacement.
 *
 * `refs` exists because one unit definition already serves every session — the
 * cells are keyed by `Session` — while registrants are per-session:
 * an agent preset mounts the same tool package once per agent, so N sessions
 * on one preset register the same key N times. Without a count the first
 * registrant would own the disposer, and its session ending would strip the
 * projection from every other live session.
 */
interface ViewedCheckpointEntry {
  readonly ver: number
  readonly val: unknown
  readonly ok: boolean
  readonly view?: unknown
}

interface Registration {
  readonly def: ErasedDefinition
  readonly cells: WeakMap<Session, UnitCell>
  /**
   * Validated wire views cached per stored checkpoint row object.
   * Tied to this registration (dropped on reload/re-registration) and keyed weakly
   * by row identity (dropped on cache eviction or replacement), avoiding repeated
   * Zod validation of huge rows like `turnOutline` and `subagentCatalog` on every
   * Session switch or projection page read.
   */
  readonly viewedCheckpoints: WeakMap<ProjectionCheckpointRow, ViewedCheckpointEntry>
  /**
   * Live registrants sharing this unit. `0` marks a released predecessor: only
   * `checkpoint()` reads its cells through the registry, while a retained handle
   * read can still advance them.
   */
  refs: number
}

/** Convert a log offset to the inclusive cursor immediately before it. */
function cursorBefore(offset: SessionLogOffset): SessionSeqCursor {
  return offset === 0 ? -1 : SessionSeq(offset - 1)
}

/**
 * `ctx.sessionProjections`: the projection unit table and its drive. The
 * service subscribes to `session/event` once; every committed event passes
 * every registered unit's `apply` (eager drive). A changed state reference
 * computes the next client view; the change feed is notified only when its
 * raw result changes by `Object.is`.
 * Cells build lazily — a unit registered after events flowed, or a session
 * older than the registry, folds `init` over the in-memory log on first
 * touch (event or read). Consumers declare `sessionProjections` as a required
 * injection, await registration during activation, and retain its ready handle.
 * Registrants sharing a key share one unit and are counted. The last release
 * removes the unit from live drives, restores, and client snapshots, while
 * checkpoints keep each Session's last cell of it until the key registers
 * again and the new unit refolds the log; retained handles still fold new
 * events on demand using the original unit.
 */
export class SessionProjectionRegistry extends Service {
  private readonly registrations = new Map<string, Registration>()
  private readonly extensions = new Map<string, CheckpointExtension>()
  /** Extension rows of the checkpoint each Session was hydrated from. */
  private readonly hydratedExtensions = new WeakMap<Session, ProjectionCheckpoint>()
  /** Stable summary key set; dropped whenever the key table changes. */
  private summaryKeySet: ReadonlySet<Extract<keyof SessionProjectionMap, string>> | undefined
  /** Stable live key set; dropped whenever the key table changes. */
  private liveKeySet: ReadonlySet<Extract<keyof SessionProjectionMap, string>> | undefined
  private readonly listeners = new Set<ProjectionChangeListener>()
  private readonly eventListeners = new Set<{
    readonly listener: ProjectionEventChangeListener
    readonly filter?: (session: Session, key: Extract<keyof SessionProjectionMap, string>) => boolean
  }>()
  /** Keys whose deprecated registry-level read has already been reported. */
  private readonly deprecatedStateOfKeys = new Set<string>()

  /**
   * Create and install the registry as `ctx.sessionProjections`.
   * @param ctx - Cordis context that owns the service.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections')
    ctx.on('session/created', (session: Session) => {
      if (session.seq !== 0) return
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        if (registration.cells.has(session)) continue
        registration.cells.set(session, {
          state: registration.def.init(session.header, session.inheritedEventCount),
          observedSeq: -1,
          views: [undefined, undefined],
        })
      }
    })
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.drive(session, event)
    })
  }

  /**
   * Register one domain's unit on the calling context's fiber. Fiber or handle
   * disposal releases one reference; the final release removes live participation.
   * Retained handles remain readable after release.
   * Callers must await registration before publishing consumers; registration may perform asynchronous work.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns an awaitable yielding a ready handle; the callable runtime value is deprecated.
   */
  register<K extends keyof SessionProjectionMap, S>(
    definition: Omit<ProjectionDefinition<K, S>, 'wire'> & {
      wire: NonNullable<ProjectionDefinition<K, S>['wire']>
    },
  ): Promise<ProjectionHandle<S>>
  /**
   * Register one host-only unit. Its state is omitted from client snapshots
   * and always checkpointed like every other unit.
   * Callers must await registration before publishing consumers; registration may perform asynchronous work.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns an awaitable yielding a ready handle; the callable runtime value is deprecated.
   */
  register<K extends string, S>(
    definition: ProjectionDefinition<K, S> & { key: Exclude<K, keyof SessionProjectionMap> },
  ): Promise<ProjectionHandle<S>>
  /** Legacy runtime behavior: [plugin compatibility](../README.md#deprecated-plugin-compatibility). */
  register<K extends string, S>(
    definition: ProjectionDefinition<K, S>,
  ): Promise<ProjectionHandle<S>> {
    const owner = this.ctx
    // Replaced by the effect disposer unless registration fails before its effect exists.
    let dispose: () => Promise<void> = () => Promise.resolve()
    const ready = this.acquire(definition, (release) => { dispose = release })
    let observed = false
    // A legacy caller may never observe the result. Report its rejection instead of leaving an
    // unhandled rejection once the current macrotask and its microtasks have had a chance to
    // observe it; an owner that is no longer loading or active cannot use the handle, so its
    // rejection is dropped.
    void ready.catch((error: unknown) => {
      setImmediate(() => {
        if (observed) return
        if (owner.fiber.state !== FiberState.LOADING && owner.fiber.state !== FiberState.ACTIVE) return
        owner.logger.error(error)
      })
    })
    const promise: Promise<ProjectionHandle<S>> = {
      then(onFulfilled, onRejected) {
        observed = true
        return ready.then(onFulfilled, onRejected)
      },
      catch(onRejected) {
        observed = true
        return ready.catch(onRejected)
      },
      finally(onFinally) {
        observed = true
        return ready.finally(onFinally)
      },
      [Symbol.toStringTag]: 'Promise',
    }
    // Return the effect disposer itself, as the synchronous API did, so a composing effect adopts it.
    // The assigned then() replaces the disposer's own awaitable disposal: awaiting yields the handle.
    // The toStringTag completes the Promise members, so Object.prototype.toString reports a Promise.
    return Object.assign(dispose, promise)
  }

  /** Install one unit; `onEffect` receives its release before the asynchronous handoff. */
  private async acquire<K extends string, S>(
    definition: ProjectionDefinition<K, S>,
    onEffect: (release: () => Promise<void>) => void,
  ): Promise<ProjectionHandle<S>> {
    const wire = definition.wire as {
      viewSchema: ZodType
      view(state: S): unknown
      hintView?(value: unknown): unknown
      summary?: boolean
      live?: boolean
    } | undefined
    const hintView = wire?.hintView
    const erased: ErasedDefinition = {
      key: definition.key,
      stateSchema: definition.stateSchema,
      init: (header, inheritedEventCount) => definition.init(header, inheritedEventCount),
      apply: (state, event) => definition.apply(state as S, event),
      // The summary mark has no runtime representation: `wire.view` and
      // `viewSchema` are already typed with the mark stripped, so this erase
      // only widens the state type. `summary` carries the declared membership
      // into the erased unit, where the key set reads it.
      wire: wire === undefined
        ? undefined
        : {
          viewSchema: wire.viewSchema,
          view: state => wire.view(state as S),
          hint: hintView === undefined ? undefined : (value: unknown) => hintView(value),
          summary: wire.summary !== false,
          live: wire.live !== false,
        },
      stateVersion: definition.stateVersion,
    }
    if (!Number.isSafeInteger(definition.stateVersion) || definition.stateVersion < 0) {
      throw new Error(`session projection ${JSON.stringify(definition.key)} stateVersion must be a non-negative integer, got ${String(definition.stateVersion)}`)
    }
    let registration!: Registration
    const dispose = this.ctx.effect(() => {
      const key = erased.key
      const existing = this.registrations.get(key)
      if (existing === undefined || existing.refs === 0) {
        registration = { def: erased, cells: new WeakMap(), viewedCheckpoints: new WeakMap(), refs: 1 }
        this.registrations.set(key, registration)
        this.summaryKeySet = undefined
        this.liveKeySet = undefined
      } else {
        if (existing.def.stateVersion !== erased.stateVersion) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered at stateVersion ${String(existing.def.stateVersion)}; refusing to share it with stateVersion ${String(erased.stateVersion)}`)
        }
        if (existing.def.wire?.summary !== erased.wire?.summary) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered with summary=${String(existing.def.wire?.summary)}; refusing to share it with summary=${String(erased.wire?.summary)}`)
        }
        if (existing.def.wire?.live !== erased.wire?.live) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered with live=${String(existing.def.wire?.live)}; refusing to share it with live=${String(erased.wire?.live)}`)
        }
        if ((existing.def.wire?.hint === undefined) !== (erased.wire?.hint === undefined)) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered with a different wire hint declaration; refusing to share it`)
        }
        existing.refs += 1
        registration = existing
      }
      return () => {
        registration.refs -= 1
        if (registration.refs === 0) {
          this.summaryKeySet = undefined
          this.liveKeySet = undefined
        }
      }
    }, 'sessionProjections.register()')
    onEffect(dispose)
    // Observe disposal during the asynchronous registration handoff before exposing a reader.
    await Promise.resolve()
    this.ctx.fiber.assertActive()
    const handle: ProjectionHandle<S> = {
      async dispose() {
        await dispose()
      },
      stateOf: (session) => {
        return this.cellFor(registration, session).state as S
      },
      readerFor: session => () => handle.stateOf(session),
    }
    return handle
  }

  /**
   * Read a currently registered unit after materializing every registered
   * unit at the Session cursor. Unrelated wire views are not produced.
   * The returned state is live; do not mutate it. A released key has no value.
   * The first read of each key logs one deprecation warning per registry.
   * @param session - Session whose committed events are folded.
   * @param key - key of the registered projection.
   * @returns the current state, or `undefined` when the unit is not registered.
   * @deprecated Use an awaited registration's `handle.stateOf(session)` or the owning domain service.
   */
  stateOf(session: Session, key: string): unknown {
    if (!this.deprecatedStateOfKeys.has(key)) {
      this.deprecatedStateOfKeys.add(key)
      this.ctx.logger.warn(`sessionProjections.stateOf(session, ${JSON.stringify(key)}) is deprecated; read handle.stateOf(session) from an awaited registration, or use the owning domain service`)
    }
    const registration = this.registrations.get(key)
    if (registration === undefined || registration.refs === 0) return undefined
    this.materializeCells(session)
    return this.cellFor(registration, session).state
  }

  /**
   * Subscribe to the change feed. The registration is an effect on the
   * calling context's fiber.
   * @param listener - called once per client-visible unit whose raw view changed by `Object.is`, per committed event.
   * @returns the exact disposer that unsubscribes.
   */
  onChanged(listener: ProjectionChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'sessionProjections.onChanged()')
    return () => void dispose()
  }

  /**
   * Subscribe to the event-level change feed. The registration is an effect on
   * the calling context's fiber. The listener runs synchronously inside the
   * committed event's `session/event` handling, once after every unit has been
   * driven and after every {@link onChanged} call for that event. If a unit or
   * an {@link onChanged} listener throws during that drive, the listener still
   * receives the changes made before the throw.
   * @param listener - called once per committed event that changed at least one client-visible unit's raw view by `Object.is`.
   * @param options - optional `(session, key)` filter; when every registered listener excludes a key,
   *   `drive()` skips view computation and schema validation for it.
   * @returns the exact disposer that unsubscribes.
   */
  onEventChanged(listener: ProjectionEventChangeListener, options?: ProjectionEventChangeOptions): () => void {
    const entry = options?.filter === undefined ? { listener } : { listener, filter: options.filter }
    const dispose = this.ctx.effect(() => {
      this.eventListeners.add(entry)
      return () => {
        this.eventListeners.delete(entry)
      }
    }, 'sessionProjections.onEventChanged()')
    return () => void dispose()
  }

  /**
   * One consistent cut over every registered client-visible unit for one session, read from
   * the watermark cache (missing cells fold lazily over the in-memory log).
   * Only the returned units are computed: other units, including Host-only
   * units without `wire`, are neither folded nor advanced by this read.
   * Fully synchronous — every value and `asOfSeq` reflect the same log
   * position. Each value passes its unit's `viewSchema` before leaving.
   * @param session - the session whose projection values are read.
   * @param keys - optional client-visible outputs; only these units are computed.
   * @returns the snapshot; `values` is empty when no selected client-visible unit is registered.
   */
  snapshot(
    session: Session,
    keys?: ProjectionKeySelection,
  ): ProjectionSnapshot {
    const values: Record<string, unknown> = {}
    const selected = selectedKeys(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.def.wire === undefined) continue
      if (selected !== undefined && !selected.has(registration.def.key)) continue
      const cell = this.cellFor(registration, session)
      values[registration.def.key] = this.viewCell(registration, cell)
    }
    return { asOfSeq: cursorBefore(session.seq), values }
  }

  /**
   * Every registered client-visible key, in registration order: the complete
   * key set one `snapshot` cut carries for the current composition. A cached
   * block that omits one of these keys is partial, and a consumer that needs a
   * complete baseline must not seed client values from it — adopting it would
   * clear the values of the keys it omits. Host-only units never appear; the
   * set follows registration, so it changes as domains load and unload.
   * @returns the registered client-visible keys; empty when no unit has a wire view.
   */
  wireKeys(): readonly Extract<keyof SessionProjectionMap, string>[] {
    const keys: Extract<keyof SessionProjectionMap, string>[] = []
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.def.wire === undefined) continue
      keys.push(registration.def.key as Extract<keyof SessionProjectionMap, string>)
    }
    return keys
  }

  /**
   * Read only already-materialized client-visible cells without folding history.
   * Values may trail the live Session and are therefore hints, not a complete
   * baseline. Missing cells are omitted.
   * @param session - attached Session whose cached cells are inspected.
   * @param keys - optional wire keys to view.
   * @param excludeKeys - keys omitted before viewing; exclusions also apply to explicitly selected keys.
   * @returns the lowest common cached cut, or `undefined` when no wire cell exists.
   * @deprecated Returns only values another read already computed and may omit keys; never use it to decide behavior.
   *   Use snapshot(session, keys) for complete values, or a retained handle for host state.
   */
  cachedSnapshot(
    session: Session,
    keys?: ProjectionKeySelection,
    excludeKeys?: ReadonlySet<string>,
  ): ProjectionSnapshot | undefined {
    const values: Record<string, unknown> = {}
    let asOfSeq: SessionSeqCursor | undefined
    const selected = selectedKeys(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.def.wire === undefined) continue
      if (selected !== undefined && !selected.has(registration.def.key)) continue
      if (excludeKeys?.has(registration.def.key)) continue
      const cell = registration.cells.get(session)
      if (cell === undefined) continue
      values[registration.def.key] = this.viewCell(registration, cell)
      if (asOfSeq === undefined || cell.observedSeq < asOfSeq) {
        asOfSeq = cell.observedSeq
      }
    }
    return asOfSeq === undefined ? undefined : { asOfSeq, values }
  }

  /**
   * Bound one Client wire value to its unit's declared hint view.
   *
   * Every Client payload (Session summary, control baseline and frame, follow
   * opening block and frame, explicit `session.projections` read) carries the
   * bounded value; Host snapshots keep the complete view, and
   * {@link pagedKey} units serve older items through `session.projectionPage`.
   * A key without a hint view, and a key with no live registration, passes its
   * value through unchanged.
   * @param key - client-visible projection key the value belongs to.
   * @param value - schema-validated view value about to enter a Client payload.
   * @returns the narrowed value, or the same reference when the unit declares no hint.
   */
  hintValue<T>(
    key: Extract<keyof SessionProjectionMap, string>,
    value: T,
  ): T {
    const registration = this.registrations.get(key)
    const hint = registration === undefined || registration.refs === 0
      ? undefined
      : registration.def.wire?.hint
    return (hint === undefined ? value : hint(value)) as T
  }

  /**
   * Whether Clients read a key in pages: its live unit declares a hint view,
   * so payloads carry only the newest items of an append-only array.
   * @param key - client-visible projection key.
   * @returns true when the key's live registration declares `wire.hintView`.
   */
  pagedKey(key: string): boolean {
    const registration = this.registrations.get(key)
    return registration !== undefined && registration.refs > 0 && registration.def.wire?.hint !== undefined
  }

  /**
   * Current `stateVersion` of a live registered projection unit, or `undefined`
   * when the key is not registered or has been released.
   * @param key - projection key to query.
   * @returns the live unit's non-negative state version, or `undefined`.
   */
  stateVersion(key: string): number | undefined {
    const registration = this.registrations.get(key)
    return registration === undefined || registration.refs === 0
      ? undefined
      : registration.def.stateVersion
  }

  /**
   * Narrow every value of one pushed block through {@link hintValue}.
   * @param values - schema-validated view values about to enter a push.
   * @returns the narrowed block, or the same reference when no selected unit declares a hint.
   */
  hintValues<T extends Record<string, unknown>>(values: T): T {
    let narrowed = false
    for (const key of Object.keys(values)) {
      const registration = this.registrations.get(key)
      if (registration === undefined || registration.refs === 0) continue
      if (registration.def.wire?.hint === undefined) continue
      narrowed = true
      break
    }
    if (!narrowed) return values
    const block: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(values)) {
      block[key] = this.hintValue(key as Extract<keyof SessionProjectionMap, string>, value)
    }
    return block as T
  }

  /**
   * The keys a Session summary carries: every registered client-visible key
   * whose unit does not declare `summary: false`. The returned set is stable —
   * the same instance on every call — until a registration or its disposal
   * changes the key table, so a consumer may hold it across rows. Callers pass
   * it to a key-taking read face such as `snapshot(session, summaryKeys())`
   * or `viewCheckpoint(rows, summaryKeys())`; those faces use the set as-is.
   * @returns the current summary key set; do not mutate it.
   */
  summaryKeys(): ReadonlySet<Extract<keyof SessionProjectionMap, string>> {
    this.summaryKeySet ??= this.deriveKeys(wire => wire.summary)
    return this.summaryKeySet
  }

  /**
   * The keys Session Controller change streams publish: every registered
   * client-visible key whose unit does not declare `live: false`. Stable like
   * {@link summaryKeys} until the key table changes.
   * @returns the current live key set; do not mutate it.
   */
  liveKeys(): ReadonlySet<Extract<keyof SessionProjectionMap, string>> {
    this.liveKeySet ??= this.deriveKeys(wire => wire.live)
    return this.liveKeySet
  }

  /**
   * Rebuild one key set from the current registrations.
   * @param member - whether a client-visible unit belongs to the set.
   * @returns the keys of every live registration whose wire view qualifies.
   */
  private deriveKeys(member: (wire: NonNullable<ErasedDefinition['wire']>) => boolean): ReadonlySet<Extract<keyof SessionProjectionMap, string>> {
    const keys = new Set<Extract<keyof SessionProjectionMap, string>>()
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      if (registration.def.wire === undefined || !member(registration.def.wire)) continue
      keys.add(registration.def.key as Extract<keyof SessionProjectionMap, string>)
    }
    return keys
  }

  /**
   * State-level checkpoint of every persisted unit for one session, read
   * from the watermark cache (missing cells fold lazily over the in-memory
   * log). This is the write side of the persisted projection cache: the
   * returned rows are the `(key → {ver, seq, val})` part of the durable
   * `(sessionId, key, ver, seq, val)`
   * rows. Every `val` is a DETACHED structured clone — never the live
   * cell reference: the watermark cache is this registry's authoritative
   * mutable state, and a caller reaching the live reference could corrupt
   * every subsequent snapshot and frame through it (plain JSON by the unit
   * contract, so the clone is total).
   * A released unit contributes the Session's last cell. The registry no
   * longer advances that cell, while a retained handle read still advances it
   * forward, so a writer running after a plugin unloads keeps that unit's
   * latest state; a Session that has no cell of it gets no row. {@link restore}
   * folds only live units, so its refreshed rows omit released units.
   * @param session - the session whose unit states are checkpointed.
   * @param reuse - optional per-key cache owned by an immutable checkpoint consumer; unchanged unit states
   *   reuse their prior cloned value without re-cloning.
   * @returns one row per registered key, plus one per released key with a cell for this Session.
   */
  checkpoint(session: Session, reuse?: Map<string, CheckpointReuseEntry>): ProjectionCheckpoint {
    const rows: ProjectionCheckpoint = {}
    for (const [key, extension] of this.extensions) {
      let value: unknown
      try {
        value = extension.export(session)
      } catch (error: unknown) {
        // A failed export only drops its row: a later restore rebuilds that plugin state from the log.
        this.ctx.logger.warn(`session projection: checkpoint extension "${key}" failed: ${String(error)}`)
        continue
      }
      if (value !== undefined) {
        let valid = true
        try {
          valid = extension.validate?.(session, value) ?? true
        } catch (error: unknown) {
          this.ctx.logger.warn(`session projection: checkpoint extension "${key}" validation failed: ${String(error)}`)
          valid = false
        }
        if (!valid) {
          this.ctx.logger.warn(
            `session projection: checkpoint extension "${key}" refused a value that disagrees with session "${session.id}"`,
          )
          continue
        }
        rows[EXTENSION_ROW_PREFIX + key] = { ver: extension.version, seq: cursorBefore(session.seq), val: structuredClone(value) }
      }
    }
    for (const registration of this.registrations.values()) {
      const cell = registration.refs === 0
        ? registration.cells.get(session)
        : this.cellFor(registration, session)
      if (cell === undefined) continue
      const key = registration.def.key
      const ver = registration.def.stateVersion
      const prior = reuse?.get(key)
      // Wire-visible units already require immutable state transitions (`Object.is` gates `drive()`),
      // so an unchanged reference guarantees an unchanged clone. Host-only units may be mutated in place
      // during `apply()`, so they only reuse when no new event passed through `apply()` since the prior cut.
      const canReuse = prior !== undefined
        && prior.ver === ver
        && Object.is(prior.state, cell.state)
        && (registration.def.wire !== undefined || prior.seq === cell.observedSeq)
      let val: unknown
      if (canReuse) {
        val = prior.val
      } else {
        val = structuredClone(cell.state)
        reuse?.set(key, { state: cell.state, ver, seq: cell.observedSeq, val, jsonValidated: false })
      }
      rows[key] = {
        ver,
        seq: cell.observedSeq,
        val,
      }
    }
    return rows
  }

  /**
   * Store a plugin's state with every checkpoint of every Session.
   * @param key - extension identity, unique among registered extensions.
   * @param extension - exported format version and exporter.
   * @returns the disposer that stops storing it.
   * @throws when another extension uses `key`.
   */
  registerCheckpointExtension(key: string, extension: CheckpointExtension): () => void {
    if (this.extensions.has(key)) throw new Error(`checkpoint extension "${key}" is already registered`)
    this.extensions.set(key, extension)
    return () => {
      if (this.extensions.get(key) === extension) this.extensions.delete(key)
    }
  }

  /**
   * Whether a checkpoint holds a row of the current version for every registered extension, so a Session hydrated
   * from it can seed all extension state instead of rebuilding it from the complete log.
   * @param checkpoint - persisted rows for one Session.
   * @returns true when no registered extension is missing.
   */
  coversCheckpointExtensions(checkpoint: ProjectionCheckpoint): boolean {
    for (const [key, extension] of this.extensions) {
      if (checkpoint[EXTENSION_ROW_PREFIX + key]?.ver !== extension.version) return false
    }
    return true
  }

  /**
   * The value a registered extension stored in the checkpoint this Session was hydrated from.
   * @param session - a Session prepared through {@link hydrate}.
   * @param key - extension identity.
   * @returns the stored value of the extension's current version, or `undefined`.
   */
  checkpointExtensionOf(session: Session, key: string): CheckpointExtensionState | undefined {
    const extension = this.extensions.get(key)
    const row = this.hydratedExtensions.get(session)?.[EXTENSION_ROW_PREFIX + key]
    if (extension === undefined || row === undefined || row.ver !== extension.version) return undefined
    return { seq: row.seq, value: row.val }
  }

  /**
   * The stored seq a {@link restore} tail read over `checkpoint` must start
   * at: one event BELOW the lowest usable watermark (a row is usable when
   * its `ver` matches the live unit's `stateVersion`; an absent or mismatched row
   * pulls the floor to `0` — that key must refold the full log). The
   * one-below anchor is load-bearing: the tail then proves how far the
   * stored log still extends, so {@link restore} can detect a log that
   * shrank below a row's watermark (crash-repair truncation) instead of
   * serving the stale row as current — an empty tail read from the anchor
   * yields an end below every watermark and the restore rejects for a full
   * re-read.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @returns the offset for the stored-log suffix read (`SessionHandle.read`),
   *   or `undefined` when no live unit is registered (released predecessors do not count; no read needed —
   *   {@link restore} would serve empty values regardless).
   */
  restoreFloor(checkpoint: ProjectionCheckpoint): SessionLogOffset | undefined {
    let floor: number | undefined
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const row = checkpoint[registration.def.key]
      const need = row !== undefined && row.ver === registration.def.stateVersion
        ? Math.max(row.seq + 1, 0)
        : 0
      floor = floor === undefined ? need : Math.min(floor, need)
    }
    return floor === undefined ? undefined : SessionLogOffset(Math.max(floor - 1, 0))
  }

  /**
   * View a checkpoint's rows without any log read: for every registered
   * client-visible unit whose row's `ver` matches, serve the schema-validated
   * `view` of the schema-validated stored state; mismatched, malformed, or absent rows leave their key
   * absent (a cold or listing consumer treats it as not-yet-available and a
   * fuller read path refolds it). The zero-I/O rung of the read ladder —
   * values are as stale as their rows, never wrong.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param keys - optional wire keys to view.
   * @param excludeKeys - keys omitted before state validation or viewing, including explicitly selected keys.
   * @returns whole values per key with a usable row; empty when none.
   */
  viewCheckpoint(
    checkpoint: ProjectionCheckpoint,
    keys?: ProjectionKeySelection,
    excludeKeys?: ReadonlySet<string>,
  ): Partial<SessionProjectionMap> {
    const values: Record<string, unknown> = {}
    const selected = selectedKeys(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const def = registration.def
      if (def.wire === undefined) continue
      if (selected !== undefined && !selected.has(def.key)) continue
      if (excludeKeys?.has(def.key)) continue
      const row = checkpoint[def.key]
      if (row === undefined || row.ver !== def.stateVersion) continue
      const cached = registration.viewedCheckpoints.get(row)
      if (cached !== undefined && cached.ver === row.ver && cached.val === row.val) {
        if (cached.ok) values[def.key] = cached.view
        continue
      }
      let state: unknown
      try {
        state = def.stateSchema.parse(row.val)
      } catch {
        registration.viewedCheckpoints.set(row, { ver: row.ver, val: row.val, ok: false })
        continue
      }
      const viewed = def.wire.viewSchema.parse(def.wire.view(state))
      registration.viewedCheckpoints.set(row, { ver: row.ver, val: row.val, ok: true, view: viewed })
      values[def.key] = viewed
    }
    return values
  }

  /**
   * Cold read: fold every persisted unit over a stored log suffix, seeding
   * each from its checkpoint row when usable — the one read recipe (cached
   * state + forward tail replay + `view`) applied without a live `Session`.
   * Call with the stored events at or past `restoreFloor(checkpoint)` (a
   * `SessionHandle.read` slice) and that same floor as
   * `baseSeq`; the floor's one-below anchor makes the supplied end honest,
   * so a shrunk log is detected here. A row is usable iff its
   * `ver` matches the live unit's `stateVersion`, it does not predate `baseSeq`
   * (`seq >= baseSeq - 1`), and it does not claim events past the
   * supplied end (`seq <= endSeq`); an unusable row is discarded
   * and its key refolds from `init` — which is only sound over the full
   * log, so a discarded row with `baseSeq > 0` throws (the caller re-reads
   * from seq 0, e.g. after a crash-repair truncation shrank the log below
   * a row's watermark).
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param events - the stored events with `seq >= baseSeq`, in seq order.
   * @param baseSeq - the seq `events` starts at (its first event's seq when non-empty).
   * @param header - immutable metadata for the Session being restored.
   * @param inheritedEventCount - exact fork-inherited prefix length supplied to unit initialization.
   * @returns the snapshot cut at the supplied log end (`asOfSeq` is the last
   *   supplied event's seq, `baseSeq - 1` for an empty tail) plus the
   *   refreshed checkpoint rows at that cut, ready for a durable write-back.
   *   The rows cover live units only: a released unit has no cell for a log
   *   folded without a live `Session`, so a write-back of them omits it.
   */
  restore(
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
  ):
  { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    const endSeq: SessionSeqCursor = events.at(-1)?.seq ?? cursorBefore(baseSeq)
    const beforeBase = cursorBefore(baseSeq)
    const values: Record<string, unknown> = {}
    const refreshed: ProjectionCheckpoint = {}
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const def = registration.def
      const row = checkpoint[def.key]
      const usable = row !== undefined
        && row.ver === def.stateVersion
        && row.seq >= beforeBase
        && row.seq <= endSeq
      if (!usable && baseSeq > 0) {
        throw new Error(
          `session projection ${JSON.stringify(def.key)} cannot restore from seq ${baseSeq}: `
          + 'its checkpoint row is missing, version-mismatched, or beyond the supplied log end; re-read from seq 0',
        )
      }
      let state = usable
        ? def.stateSchema.parse(row.val)
        : def.init(header, inheritedEventCount)
      const from = usable ? row.seq : beforeBase
      const startIndex = from - baseSeq + 1
      for (let index = startIndex; index < events.length; index++) {
        const event = events[index]
        const expectedSeq = SessionSeq(baseSeq + index)
        if (event === undefined || event.seq !== expectedSeq) {
          throw new Error(`session projection ${JSON.stringify(def.key)} cannot restore across missing seq ${String(expectedSeq)}`)
        }
        state = def.apply(state, event)
      }
      if (def.wire !== undefined) values[def.key] = def.wire.viewSchema.parse(def.wire.view(state))
      refreshed[def.key] = { ver: def.stateVersion, seq: endSeq, val: state }
    }
    return {
      snapshot: { asOfSeq: endSeq, values: values },
      checkpoint: refreshed,
    }
  }

  /**
   * Restore an exact cut and install its states on the supplied prepared Session.
   * A later publication reuses these cells; ordinary live reads and event drive
   * advance any constructor-owned suffix exactly once.
   * @param session - exact prepared Session that owns the restored log prefix.
   * @param checkpoint - persisted rows for this Session lifecycle.
   * @param events - exact events at the observation cut.
   * @param baseSeq - first supplied event sequence.
   * @returns all projection values at the supplied cut.
   */
  hydrate(
    session: Session,
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
  ): ProjectionSnapshot {
    const extensionRows = Object.entries(checkpoint).filter(([key]) => key.startsWith(EXTENSION_ROW_PREFIX))
    if (extensionRows.length > 0) this.hydratedExtensions.set(session, Object.fromEntries(extensionRows))
    const endSeq: SessionSeqCursor = events.at(-1)?.seq ?? cursorBefore(baseSeq)
    let complete = true
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const current = registration.cells.get(session)
      if (current?.observedSeq !== endSeq) {
        complete = false
        break
      }
    }
    if (complete) {
      const values: Record<string, unknown> = {}
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        if (registration.def.wire === undefined) continue
        const current = registration.cells.get(session) as UnitCell
        values[registration.def.key] = this.viewCell(registration, current)
      }
      return { asOfSeq: endSeq, values }
    }
    const restored = this.restore(
      checkpoint,
      events,
      baseSeq,
      session.header,
      session.inheritedEventCount,
    )
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const row = restored.checkpoint[registration.def.key]
      /* v8 ignore next -- restore() writes a row for every registration in the same synchronous pass. */
      if (row === undefined) continue
      const current = registration.cells.get(session)
      if (current !== undefined && current.observedSeq > row.seq) continue
      registration.cells.set(session, {
        state: row.val,
        observedSeq: row.seq,
        views: [undefined, undefined],
      })
    }
    return restored.snapshot
  }

  /** Materialize every registered unit cell at the Session's current cursor. */
  private materializeCells(session: Session): void {
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      this.cellFor(registration, session)
    }
  }

  /** Fold one unit from init over `events`, producing a cell watermarked at the last folded event. */
  private buildCell(
    def: ErasedDefinition,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[],
  ): UnitCell {
    let state = def.init(header, inheritedEventCount)
    for (const event of events) state = def.apply(state, event)
    return { state, observedSeq: (events.at(-1)?.seq ?? -1), views: [undefined, undefined] }
  }

  /** Read (or lazily build, folding the full in-memory log) one unit's cell. */
  private cellFor(registration: Registration, session: Session): UnitCell {
    let cell = registration.cells.get(session)
    if (cell === undefined) {
      cell = this.buildCell(
        registration.def,
        session.header,
        session.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        session.snapshotEvents(),
      )
      registration.cells.set(session, cell)
    } else {
      this.advanceCell(registration.def, cell, session, cursorBefore(session.seq))
    }
    return cell
  }

  /** Advance one existing cell through a contiguous Session prefix. */
  private advanceCell(
    def: ErasedDefinition,
    cell: UnitCell,
    session: Session,
    throughSeq: SessionSeqCursor,
  ): void {
    if (cell.observedSeq >= throughSeq) return
    for (let seq = cell.observedSeq + 1; seq <= throughSeq; seq++) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = session.eventAt(SessionSeq(seq))
      /* v8 ignore next 3 -- throughSeq never exceeds the committed log, whose seqs are contiguous by the Session invariant. */
      if (event === undefined || event.seq !== seq) {
        throw new Error(`session projection ${JSON.stringify(def.key)} cannot advance across missing seq ${String(seq)}`)
      }
      const next = def.apply(cell.state, event)
      if (!Object.is(next, cell.state)) {
        cell.views[0] = cell.views[1]
        cell.views[1] = undefined
      }
      cell.state = next
      cell.observedSeq = SessionSeq(seq)
    }
  }

  /**
   * Eager drive: pass one committed event through every unit; notify per-key
   * listeners on each changed raw view reference, then event listeners once.
   * When a unit or a per-key listener throws, event listeners still receive
   * the changes collected before the throw, and the error then propagates.
   */
  private drive(session: Session, event: SessionEvent): void {
    const changes: { key: Extract<keyof SessionProjectionMap, string>; val: unknown }[] = []
    try {
      for (const registration of this.registrations.values()) {
        if (registration.refs === 0) continue
        let cell = registration.cells.get(session)
        if (cell !== undefined && cell.observedSeq >= event.seq) continue
        if (cell === undefined) {
          // Late build mid-stream: fold history before this event (seq = log
          // index, so the prefix slice is exact), then take the normal gate.
          cell = this.buildCell(
            registration.def,
            session.header,
            session.inheritedEventCount,
            // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
            session.snapshotEvents(SessionLogOffset(0), SessionLogOffset(event.seq)),
          )
          registration.cells.set(session, cell)
        } else {
          this.advanceCell(
            registration.def,
            cell,
            session,
            event.seq === 0 ? -1 : SessionSeq(event.seq - 1),
          )
        }
        const previousState = cell.state
        const next = registration.def.apply(previousState, event)
        const changed = !Object.is(next, previousState)
        cell.state = next
        cell.observedSeq = event.seq
        const wire = registration.def.wire
        if (changed && wire !== undefined) {
          const views = cell.views
          views[0] = views[1]
          const key = registration.def.key as Extract<keyof SessionProjectionMap, string>
          const observed = this.isObserved(session, key)
          if (observed) {
            views[1] = wire.view(next)
            if (!Object.is(views[0], views[1])) {
              const value = wire.viewSchema.parse(views[1])
              changes.push({ key, val: value })
              for (const listener of this.listeners) {
                listener(session, key, value, event.seq)
              }
            }
          } else {
            views[1] = undefined
          }
        }
        // An unchanged state keeps its current view as the valid comparison
        // value for the next state change.
      }
    } finally {
      if (changes.length > 0) {
        for (const entry of this.eventListeners) {
          const { filter } = entry
          if (filter === undefined) {
            entry.listener(session, changes, event.seq)
          } else {
            const matched = changes.filter(change => filter(session, change.key))
            if (matched.length > 0) entry.listener(session, matched, event.seq)
          }
        }
      }
    }
  }

  /** Whether any live change listener observes `(session, key)`. */
  private isObserved(session: Session, key: Extract<keyof SessionProjectionMap, string>): boolean {
    if (this.listeners.size > 0) return true
    for (const entry of this.eventListeners) {
      if (entry.filter === undefined || entry.filter(session, key)) return true
    }
    return false
  }

  /** Return one schema-validated wire value. */
  private viewCell(registration: Registration, cell: UnitCell): unknown {
    const wire = registration.def.wire
    /* v8 ignore next -- every caller filters to units with wire before calling viewCell. */
    if (wire === undefined) throw new Error(`session projection ${JSON.stringify(registration.def.key)} has no wire view`)
    return wire.viewSchema.parse(wire.view(cell.state))
  }
}

export default SessionProjectionRegistry
