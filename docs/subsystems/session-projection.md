# Session Projections

English | [中文](session-projection.zh.md)

The session-projection seam — a [capability seam](../capability-seams.md) through which domain host plugins serve whole current values of log-derived per-session state to client carriers: the Service Definition and registry ([dsh-session-projection](../../packages/session/session-projection), `ctx.sessionProjections`), domain contributors (each registering one pure unit), and carriers ([dsh-session-controller](../../packages/api/session-controller)'s history tail page and `session/projection` push frame). Host state readers require the registry during activation. The framework drives, the domain computes: the registry subscribes to `session/event` once and folds every committed event through every unit; domains hold no subscriptions and clients never fold domain events — they receive finished values. Design authority: the [session-projection RFC](../../.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md); drive/cache/feed contracts: the [package README](../../packages/session/session-projection/README.md).

Source: [`packages/session/session-projection/src/index.ts`](../../packages/session/session-projection/src/index.ts)

A `ProjectionHandle` retains its synchronous reader after unregistration. `stateOf(session)` folds newly committed events with the original unit; it does not rejoin global snapshots or notifications. Registration must still finish before the handle can be used. See the [registration lifecycle](../../packages/session/session-projection/README.md).

```ts type-equiv
/** An effect-owned registration with a reader retained independently of registration. */
interface ProjectionHandle<S> {
  /**
   * Read the current state, including after unregistering, by folding new
   * Session events with this handle's original unit. Do not mutate the live value.
   * After the final release, a read also advances the released cell that
   * `sessionData.getStates()` serves, until the key registers again.
   * A unit whose transition threw stays at the prefix it accepted; reading it
   * throws that value.
   * @param session - Session whose committed events are folded.
   * @returns the projection state at the Session's current cursor.
   * @throws the value the unit's `apply` threw, once it has thrown for this Session.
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
```

The [compatibility rules](../../packages/session/session-projection/README.md#deprecated-plugin-compatibility) define legacy disposal, keyed reads, and their once-per-key deprecation warnings.

`ProjectionHandle.readerFor(session)` returns a `() => S` callback for one exact Session. Calling it reads the original unit and preserves borrowed state, readiness requirements and synchronous failures. Owners can compose several readers in a typed object; domain services keep them private. See [binding several states](../../packages/session/session-projection/README.md#bind-several-states-to-one-session).

## The unit

`ProjectionDefinition<K, S>` carries each unit's host state type locally; registration infers `S` from `stateSchema` and returns `ProjectionHandle<S>`. Only client-visible keys merge into `SessionProjectionMap`, which types their whole values. A `wire` block makes a unit client-visible, and rendering belongs to the slot system, never this layer:

```ts type-equiv
/**
 * One domain's state-driven computation unit: a pure synchronous fold plus
 * declarations and an optional client view — never an opaque getter. The framework drives
 * `apply` on every committed session event; the domain holds no
 * subscriptions and owns only the computation. All functions MUST be
 * synchronous (an async unit would tear the carriers' consistency cut), and
 * `state` MUST be plain JSON (the persisted-cache precondition).
 */
interface ProjectionDefinition<K extends string, S> {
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
```

Every served projection value is a complete read model. A source event may carry a whole value or a domain-owned operation; the unit's deterministic `apply` owns replay, and checkpoint plus forward tail replay reconstructs the same state.

## The snapshot and the change feed

```ts type-equiv
/**
 * Position and registration status of one key a {@link ProjectionSnapshot} read.
 */
interface ProjectionStateMeta {
  /** Seq of the last event folded into the served state; for a stopped unit, the end of the prefix it accepted. */
  seq: SessionSeqCursor
  /** The unit's `stateVersion` that produced the state. */
  stateVersion: number
  /** Whether a live registration still advances this key. Always `true` here: a released unit appears in no snapshot. */
  registered: boolean
  /**
   * Whether the unit's transition threw on the event after {@link seq}. The key then stays at
   * `seq` for this Session: its state is the prefix the transition accepted, and no later event
   * reaches it. The thrown value is the read's `error`.
   */
  error: boolean
}
```

```ts type-equiv
/**
 * One consistent read cut over one session. `asOfSeq` is the shared watermark —
 * the seq of the last event every live value reflects (`-1` for an empty log).
 * `values` holds the client-visible units only; `meta` covers every key the read
 * folded or decoded, so a selection-free fold also reports its host-only keys.
 */
interface ProjectionSnapshot {
  /** Seq of the last event the values reflect; -1 for an empty log. A stopped key's value reflects only `meta[key].seq`. */
  asOfSeq: SessionSeqCursor
  /** Whole current client value per registered key. */
  values: Partial<SessionProjectionMap>
  /** Position and status per key the read folded or decoded; a superset of the `values` keys. */
  meta: Record<string, ProjectionStateMeta>
  /**
   * The value the first stopped key among those in `values` threw, present exactly when
   * such a key failed; a caller that treats any failed transition as its own failure throws
   * it. A Host-only key's stop shows in `meta` only, so a client-visible read never fails
   * for a unit it does not serve.
   */
  error?: unknown
}
```

`getProjectionsFromCache(header, keys?, options?)` views the stored rows of a header's lifecycle as the same block: `sessionData.getStatesFromCache` decodes the rows the persisted cache's `checkpointRowsForHeader(header, options)` serves, and `options.acceptLowerFormatVersion` also admits a record written under a lower Session format version; a higher one is never served.

```ts type-equiv
/** Options of {@link SessionProjectionCache.checkpointRowsForHeader}. */
interface CachedSnapshotOptions {
  /**
   * `true` accepts a record written under the header's Session format version
   * or a lower one; `false` or omitted requires the header's format version. A
   * record written under a higher format version is never served. A caller
   * that passes `true` names the keys whose meaning it trusts across the
   * format edge, since an omitted selection serves every row of the record
   * for the State Map to decode.
   * @default false
   */
  readonly acceptLowerFormatVersion?: boolean
}
```

```ts type-equiv
/**
 * Change-feed listener: one unit's raw `view` result changed by `Object.is`
 * for one session, or this view pass compared the unit for the first time.
 * `value` is the schema-validated output; `seq` is the unit's watermark at
 * emission: the driven event's seq, the log position the value reflects through.
 */
type ProjectionChangeListener = (
  session: Session,
  key: Extract<keyof SessionProjectionMap, string>,
  value: unknown,
  seq: SessionSeq,
) => void
```

```ts type-equiv
/**
 * Event-level change-feed listener: one driven event changed the raw `view`
 * result of at least one client-visible unit by `Object.is`, or compared a
 * unit for the first time, for one session.
 * `changes` holds one entry per such unit in registration order, each with the
 * unit's `key` and its schema-validated view as `val`; `seq` is the seq of the
 * driven event, the log position the values reflect through.
 */
type ProjectionEventChangeListener = (
  session: Session,
  changes: readonly { readonly key: Extract<keyof SessionProjectionMap, string>; readonly val: unknown }[],
  seq: SessionSeq,
) => void
```

`getProjections(subject, keys?)` is fully synchronous: a carrier reads it in the same tick as its page slice, so `asOfSeq` covers both reads at one sequence number; `snapshot(session, keys?)` and `snapshotData(data, keys?)` are deprecated and forward to it. It returns only client views, and every value passes its unit's `viewSchema` before return. A unit whose `apply` throws stops for that Session at the event before the throw and keeps the accepted prefix; `getProjections` serves that prefix with `meta[key].error` set and the thrown value as `error` instead of throwing, while `handle.stateOf(session)` throws it and the persisted cache keeps the unit's row at the seq it stopped at. `handle.stateOf(session)` reads one live host state without computing unrelated views; callers must not mutate the borrowed reference. A state-reference change computes one cached raw view, and the change feed fires only when that result changes by `Object.is`; an object-valued view must preserve its reference to suppress publication across internal-only state changes. After every unit has been driven for one committed event, the event-level feed calls each `onEventChanged` listener once with every client-visible key whose view the event changed; an event that changes no client view makes no event-level call.

## Summary reads

A Session summary carries every registered client view except the keys whose `SessionProjectionMap` entry carries the `SessionProjectionSummaryExcluded<T>` mark. The mark has no runtime representation: it decides the client view type, while `wire.summary` decides the runtime key set, with omission meaning `true`. A key whose entry carries the mark declares `wire.summary: false` so the two agree; the field is a plain boolean, so the type does not enforce it.

`summaryKeys()` derives the key set from the live registrations and keeps returning the same instance until a registration or its disposal changes the key table. A summary consumer passes it to the existing key-taking faces — `getProjections(session, keys)` for live Sessions and `getProjectionsFromCache(header, keys)` for stored rows, both using a set without copying — so there is no summary-specific read face and no second definition of the set.

A list row carries that summary projection, never the full projection: it promises the summary key set and nothing more. `getProjections(session, keys)` computes only the units it returns. Without a key subset, `getProjections` folds every registered unit, serves every client-visible value, and reports Host-only units in `meta` only, and `getProjectionsFromCache(header)` views every stored wire row, so an opened Session, its follow baseline, and the control baseline carry every projected value; the `@` reference reads only its label keys through the same key-taking faces.

### Summary vocabulary

The declarations below state the summary rule. The mark, its stripping, the excluded-key test, and the summary value type are declared in the pure-type outlet; the key selection both read faces accept is declared in the service module.

```ts type-equiv
/**
 * One `SessionProjectionMap` entry excluded from Session summary payloads
 * (the Session list row and any other summary read). The mark is type-only;
 * `T` keeps its exact runtime value and wire representation. Wrap only the
 * excluded contributor's own map entry, and place a nullable entry's `null`
 * outside the wrapper (`SessionProjectionSummaryExcluded<Item[]> | null`) so
 * the required symbol cannot absorb that member.
 */
type SessionProjectionSummaryExcluded<T> = T & {
  readonly [sessionProjectionSummaryExcluded]: true
}
```

```ts type-equiv
/**
 * One map entry's client view value: the summary mark stripped. The
 * conditional distributes over a nullable entry's union, so a `| null` member
 * written outside the wrapper survives unchanged.
 */
type SessionProjectionViewValue<T> =
  T extends SessionProjectionSummaryExcluded<infer Value> ? Value : T
```

```ts type-equiv
/** Every client view value, keyed by projection key, with no summary mark. */
type SessionProjectionViewValues = {
  [K in keyof SessionProjectionMap]: SessionProjectionViewValue<SessionProjectionMap[K]>
}
```

```ts type-equiv
/**
 * Keys a Session summary omits: map entries whose non-nullish value carries
 * the summary mark. Nullish members are ignored, so a nullable entry is still
 * recognized when its `null` lives outside the wrapper.
 */
type SessionProjectionSummaryExcludedKey = {
  [K in keyof SessionProjectionMap]:
  NonNullable<SessionProjectionMap[K]> extends SessionProjectionSummaryExcluded<unknown> ? K : never
}[keyof SessionProjectionMap]
```

```ts type-equiv
/**
 * The client values a Session summary carries: every client view value except
 * {@link SessionProjectionSummaryExcludedKey}. A summary read returns these
 * keys only; an opened Session's full snapshot keeps every view value.
 */
type SessionProjectionSummaryValues =
  Omit<SessionProjectionViewValues, SessionProjectionSummaryExcludedKey>
```

```ts type-equiv
/**
 * One read's client-visible key selection: an explicit key list, or a derived
 * set such as {@link SessionProjectionRegistry.summaryKeys}. A set is used as
 * given; only a list is copied into one.
 */
type ProjectionKeySelection =
  | readonly Extract<keyof SessionProjectionMap, string>[]
  | ReadonlySet<Extract<keyof SessionProjectionMap, string>>
```

## The registry: `ctx.sessionProjections`

`SessionProjectionRegistry` ([signatures](#ctxsessionprojections--sessionprojectionregistry)) owns the view pass: `sessionData`'s prepended `session/event` listener folds every registered unit's state first, and the registry's own listener then compares each client-visible unit's state with the reference it last compared and publishes. State cells live on `sessionData` and build lazily — a unit registered after events flowed, or a session older than the registration, folds `init` over the in-memory log on first touch (event or read). Domains await `register(definition)` during activation and retain its handle. Registration belongs to the calling fiber: its last release removes the key from global drives and snapshots, checkpoints keep each Session's last state of it until the key registers again, and retained handles remain readable. Same-key, same-version registrants share one unit; incompatible versions reject registration.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxsessionprojectioncache--sessionprojectioncache"></a>

### `ctx.sessionProjectionCache` — `SessionProjectionCache`

The persisted projection cache service. Opens the `session_projcache` domain at init for on-demand record reads (the open costs a key index, not the corpus), checkpoints live sessions on a throttled write-behind (count/interval triggers from Config) plus three mandatory points — session creation, `turn/end`, and session disposal (the live-to-cold moment) — and serves the stored rows of a session id to the `sessionData` provider. Every durable write is fail-soft: failures log a warning and the cache self-heals on the next write.

```ts cordis-catalog
/**
 * The zero-I/O listing read: whole values viewed straight from the stored
 * rows (version-matching keys only) of the record bound to the caller's
 * lifecycle. The header is the only identity witness a listing holds, so
 * this face matches the lifecycle identity (`formatVersion`, `createdAt`,
 * `cwd`, `isSeeded`) and not the inherited cut: within one format
 * generation the cut is fixed at fork time, so it distinguishes no
 * lifecycle the other fields do not, and a viewed value never seeds a fold.
 * The view is as stale as the last durable checkpoint but never wrong and
 * never from an unrelated log. A record outside the retained-byte budget
 * serves only its listing hint rows, so a caller that needs the complete
 * block still sees such a block as partial. Its `asOfSeq` is the lowest
 * watermark among the served rows: the stored record's own position, which
 * the header cannot relate to the log the caller later opens. The Session
 * list therefore labels the block as cached, and the client lets every value
 * the connected Session produces supersede it whatever this number says.
 * @param meta - the listed session's header (identity witness; no log read).
 * @param keys - optional projection keys required by the caller's audience.
 * @param excludeKeys - keys omitted before state validation or viewing; stored rows remain available to other readers.
 * @returns the viewed block, or `undefined` when no usable row exists for
 *   this lifecycle at the current Session format.
 */
cachedSnapshot( meta: SessionHeader, keys?: ProjectionKeySelection, excludeKeys?: ReadonlySet<string>, ): ProjectionSnapshot | undefined

/**
 * The {@link cachedSnapshot} view for a corpus-wide pass: a record the
 * resident set does not hold is read from the medium asynchronously and is
 * not retained, so the pass neither blocks the event loop on file I/O nor
 * evicts records request handling loaded. Validation and viewing are the
 * same as {@link cachedSnapshot}.
 * @param meta - the session's header (identity witness; no log read).
 * @param keys - optional projection keys required by the caller.
 * @param excludeKeys - keys omitted before state validation or viewing.
 * @param options - optional read behavior flags (such as hint narrowing via the compact listing-hints index).
 * @returns the viewed block, or `undefined` when no usable row exists for
 *   this lifecycle at the current Session format.
 */
async cachedSnapshotAsync( meta: SessionHeader, keys?: ProjectionKeySelection, excludeKeys?: ReadonlySet<string>, options?: CachedSnapshotAsyncOptions, ): Promise<ProjectionSnapshot | undefined>

/**
 * The stored rows that may seed the fold of `data`: the record of its
 * session id, accepted only when its bound identity carries the data's
 * lifecycle at the current Session format and its exact inherited cut
 * ({@link recordFor}). Synchronous from the domain's in-memory state.
 * @param data - the opened data whose header and inherited cut witness the identity.
 * @returns the record's rows, or `undefined` when no record exists or its identity differs.
 */
checkpointRowsFor(data: ReadonlySessionData): CheckpointRows | undefined

/**
 * The stored rows a header alone can claim, for a read that opens no log:
 * the record of `header.id`, accepted only when its bound identity carries
 * the header's lifecycle (`formatVersion`, `createdAt`, `cwd`, `isSeeded`)
 * at the header's Session format version, or at a lower one with
 * `acceptLowerFormatVersion: true`; a higher one is never served. The
 * inherited cut is not checked: within one
 * format generation it is fixed at fork time, so it distinguishes no
 * lifecycle the other fields do not, and a served row never seeds a fold.
 * The rows are not decoded here: the `sessionData` State Map checks each
 * row's version and schema against the registered definitions.
 * Synchronous from the domain's in-memory state, as {@link checkpointRowsFor}.
 * @param header - the Session's header, the only identity witness.
 * @param options - whether a record written under a lower Session format version is accepted too.
 * @returns the record's rows, or `undefined` when no record exists or its identity differs.
 */
checkpointRowsForHeader(header: SessionHeader, options?: CachedSnapshotOptions): CheckpointRows | undefined

/**
 * Hydrate projection cells for an already-prepared Session without another
 * persistence read. The cache seeds matching rows; the supplied exact log
 * advances every unit to the observation cut. No checkpoint is written
 * because the logical observation may contain recovery events not yet durable.
 * @param session - exact unpublished Session retained by persistence.
 * @param events - exact logical event prefix represented by the observation.
 * @param baseSeq - sequence of the first supplied event; a window restore folds from the stored rows and throws
 *   when a live unit has no usable row.
 * @returns all projection values at the event cut.
 */
hydratePrepared( session: Session, events: readonly SessionEvent[], baseSeq: SessionLogOffset = SessionLogOffset(0), ): ProjectionSnapshot

/**
 * Durably checkpoint one live session NOW (all mandatory points call
 * this; tests and carriers may too). The registry cut is snapshotted at
 * this boundary (states are live references), then the session's record is
 * replaced on the domain's write chain. The resume row is audited against
 * the events it covers first: a state that contradicts the log is left out,
 * so the next resume reads the complete log instead of trusting it. NOT
 * fail-soft — callers on the fail-soft paths contain it.
 * @param session - the live session to checkpoint.
 * @returns resolution after durability and event emission.
 */
async write(session: Session): Promise<void>

/**
 * Plan a window restore of one Session from its stored record: the resume state its live Session last wrote and the
 * lowest sequence from which every registered unit and that state can be restored. No log is read.
 * @param id - the Session to resume.
 * @returns the plan, or `undefined` when the record has no usable resume row.
 */
windowResume(id: SessionId): WindowResumePlan | undefined

/**
 * Cold-read one session's projections from its complete log. Each unit is
 * seeded from the identity-checked cached rows — the registry skips `apply`
 * for the already-folded prefix (events at or below the row's `seq`) — and
 * the refreshed checkpoint is written back (fail-soft, fire-and-forget), so
 * the first cold read creates the cache row and later ones seed from it.
 * The caller supplies the complete log in seq order: this service never
 * consults the persistence layer.
 * @param meta - the stored session header (identity witness).
 * @param inheritedEventCount - exact inherited prefix length for projection initialization and identity.
 * @param events - the session's complete log, in seq order.
 * @returns the projection cut at the log end.
 */
coldSnapshot( meta: SessionHeader, inheritedEventCount: SessionLogOffset, events: readonly SessionEvent[], ): ProjectionSnapshot
```

Types: [ReadonlySessionData](session.md) · [Session](session.md) · [SessionEvent](session.md) · [SessionHeader](persistence.md) · [SessionId](core.md) · [SessionLogOffset](session.md)

Source: [`packages/session/session-projection-cache/src/index.ts`](../../packages/session/session-projection-cache/src/index.ts)

<a id="ctxsessionprojections--sessionprojectionregistry"></a>

### `ctx.sessionProjections` — `SessionProjectionRegistry`

`ctx.sessionProjections`: the projection unit table and its drive. Each unit's state is registered on `sessionData`, whose prepended `session/event` listener folds it over committed events before this service's own listener runs; `publishView` then compares each client-visible unit's state with the reference it last compared and notifies the change feed only when its raw view changes by `Object.is`. Cells build lazily — a unit registered after events flowed, or a session older than the registry, folds `init` over the in-memory log on first touch (event or read). Consumers declare `sessionProjections` as a required injection, await registration during activation, and retain its ready handle. A transition that throws stops its unit for that Session at the event before the throw: the cell keeps the accepted prefix and folds nothing more, while other units keep driving; `sessionData` warns once for a stop met by its drive. Reads report the stopped unit through the snapshot's `meta`/`error`, handle reads throw the value, and checkpoints keep its row at the stopped seq. Registrants sharing a key share one unit and are counted. The last release removes the unit from live drives and client snapshots, while checkpoints keep each Session's last cell of it until the key registers again and the new unit refolds the log; retained handles still fold new events on demand using the original unit.

```ts cordis-catalog
/**
 * Register one domain's unit on the calling context's fiber. Fiber or handle
 * disposal releases one reference; the final release removes live participation.
 * Retained handles remain readable after release.
 * Callers must await registration before publishing consumers; registration may perform asynchronous work.
 * @param definition - key, state schema, pure unit functions, and stateVersion.
 * @returns an awaitable yielding a ready handle; the callable runtime value is deprecated.
 */
register<K extends keyof SessionProjectionMap, S>( definition: Omit<ProjectionDefinition<K, S>, 'wire'> & { wire: NonNullable<ProjectionDefinition<K, S>['wire']> }, ): Promise<ProjectionHandle<S>>

/**
 * Register one host-only unit. Its state is omitted from client snapshots
 * and always checkpointed like every other unit.
 * Callers must await registration before publishing consumers; registration may perform asynchronous work.
 * @param definition - key, state schema, pure unit functions, and stateVersion.
 * @returns an awaitable yielding a ready handle; the callable runtime value is deprecated.
 */
register<K extends string, S>( definition: ProjectionDefinition<K, S> & { key: Exclude<K, keyof SessionProjectionMap> }, ): Promise<ProjectionHandle<S>>

/**
 * Subscribe to the change feed. The registration is an effect on the
 * calling context's fiber.
 * @param listener - called once per client-visible unit whose raw view changed by `Object.is` or that this pass
 *   compares for the first time, per driven event; `seq` is the driven event's seq, the watermark the value reflects through.
 * @returns the exact disposer that unsubscribes.
 */
onChanged(listener: ProjectionChangeListener): () => void

/**
 * Subscribe to the event-level change feed. The registration is an effect on
 * the calling context's fiber. The listener runs synchronously inside the
 * committed event's `session/event` handling, once after every unit has been
 * driven and after every {@link onChanged} call for that event. If an
 * {@link onChanged} listener throws during that drive, the listener still
 * receives the changes made before the throw.
 * @param listener - called once per committed event that changed at least one client-visible unit's raw view by `Object.is`.
 * @param options - optional `(session, key)` filter; when every registered listener excludes a key,
 *   `drive()` skips view computation and schema validation for it.
 * @returns the exact disposer that unsubscribes.
 */
onEventChanged(listener: ProjectionEventChangeListener, options?: ProjectionEventChangeOptions): () => void

/**
 * One consistent cut over the selected registered units for one Session or
 * session data, read from the `sessionData` state cells (missing cells fold
 * lazily over the in-memory log). Only the selected units are computed; a
 * selection-free read folds every registered unit, reporting Host-only units
 * in `meta` without a value. Fully synchronous — every value and `asOfSeq`
 * reflect the same log position. Each value passes its unit's `viewSchema`
 * before leaving. A unit whose transition threw does not fail the read: its
 * value is the view of the prefix it accepted, its `meta.error` is `true`, and
 * the first such client-visible unit's thrown value is the snapshot's `error`.
 * @param subject - the Session or its data, writable or view; state is keyed by the data's view.
 * @param keys - optional key selection; only these units are computed.
 * @returns the snapshot; `values` is empty when no selected client-visible unit is registered.
 */
getProjections(subject: Session | ReadonlySessionData, keys?: ProjectionKeySelection): ProjectionSnapshot

/**
 * Every registered client-visible key, in registration order: the complete
 * key set one `snapshot` cut carries for the current composition. A cached
 * block that omits one of these keys is partial, and a consumer that needs a
 * complete baseline must not seed client values from it — adopting it would
 * clear the values of the keys it omits. Host-only units never appear; the
 * set follows registration, so it changes as domains load and unload.
 * @returns the registered client-visible keys; empty when no unit has a wire view.
 */
wireKeys(): readonly Extract<keyof SessionProjectionMap, string>[]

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
hintValue<T>( key: Extract<keyof SessionProjectionMap, string>, value: T, ): T

/**
 * Whether Clients read a key in pages: its live unit declares a hint view,
 * so payloads carry only the newest items of an append-only array.
 * @param key - client-visible projection key.
 * @returns true when the key's live registration declares `wire.hintView`.
 */
pagedKey(key: string): boolean

/**
 * Current `stateVersion` of a live registered projection unit, or `undefined`
 * when the key is not registered or has been released.
 * @param key - projection key to query.
 * @returns the live unit's non-negative state version, or `undefined`.
 */
stateVersion(key: string): number | undefined

/**
 * Narrow every value of one pushed block through {@link hintValue}.
 * @param values - schema-validated view values about to enter a push.
 * @returns the narrowed block, or the same reference when no selected unit declares a hint.
 */
hintValues<T extends Record<string, unknown>>(values: T): T

/**
 * The keys a Session summary carries: every registered client-visible key
 * whose unit does not declare `summary: false`. The returned set is stable —
 * the same instance on every call — until a registration or its disposal
 * changes the key table, so a consumer may hold it across rows. Callers pass
 * it to a key-taking read face such as `getProjections(session, summaryKeys())`
 * or `getProjectionsFromCache(header, summaryKeys())`; those faces use the set as-is.
 * @returns the current summary key set; do not mutate it.
 */
summaryKeys(): ReadonlySet<Extract<keyof SessionProjectionMap, string>>

/**
 * The keys Session Controller change streams publish: every registered
 * client-visible key whose unit does not declare `live: false`. Stable like
 * {@link summaryKeys} until the key table changes.
 * @returns the current live key set; do not mutate it.
 */
liveKeys(): ReadonlySet<Extract<keyof SessionProjectionMap, string>>

/**
 * State-level checkpoint of every persisted unit for one session, read
 * from the sessionData state cells (missing cells fold lazily over the
 * in-memory log). This is the write side of the persisted projection cache: the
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
 * latest state; a Session that has no cell of it gets no row.
 * @param session - the session whose unit states are checkpointed.
 * @param reuse - optional per-key cache owned by an immutable checkpoint consumer; unchanged unit states
 *   reuse their prior cloned value without re-cloning.
 * @returns one row per registered key, plus one per released key with a cell for this Session.
 */
checkpoint(session: Session, reuse?: Map<string, CheckpointReuseEntry>): ProjectionCheckpoint

/**
 * Store a plugin's state with every checkpoint of every Session.
 * @param key - extension identity, unique among registered extensions.
 * @param extension - exported format version and exporter.
 * @returns the disposer that stops storing it.
 * @throws when another extension uses `key`.
 */
registerCheckpointExtension(key: string, extension: CheckpointExtension): () => void

/**
 * Whether a checkpoint holds a row of the current version for every registered extension, so a Session hydrated
 * from it can seed all extension state instead of rebuilding it from the complete log.
 * @param checkpoint - persisted rows for one Session.
 * @returns true when no registered extension is missing.
 */
coversCheckpointExtensions(checkpoint: ProjectionCheckpoint): boolean

/**
 * The value a registered extension stored in the checkpoint this Session was hydrated from.
 * @param session - a Session prepared through {@link hydrate}.
 * @param key - extension identity.
 * @returns the stored value of the extension's current version, or `undefined`.
 */
checkpointExtensionOf(session: Session, key: string): CheckpointExtensionState | undefined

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
restoreFloor(checkpoint: ProjectionCheckpoint): SessionLogOffset | undefined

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
viewCheckpoint( checkpoint: ProjectionCheckpoint, keys?: ProjectionKeySelection, excludeKeys?: ReadonlySet<string>, ): Partial<SessionProjectionMap>

/**
 * Fold every live unit from its checkpoint row over a supplied log, without
 * installing any state: the caller receives the values and the refreshed
 * rows and decides where the states seed a fold.
 * @param checkpoint - persisted rows for this Session lifecycle.
 * @param events - exact events from {@link baseSeq} to the observation cut.
 * @param baseSeq - first supplied event sequence.
 * @param header - immutable Session metadata the units initialize from.
 * @param inheritedEventCount - exact fork-inherited prefix length.
 * @returns the projection cut at the supplied log end and the refreshed rows.
 * @throws when a live unit has no usable row and the log does not start at 0, or the log has a gap.
 */
restore( checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: SessionLogOffset, header: SessionHeader, inheritedEventCount: SessionLogOffset, ): { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint }

/**
 * Record the checkpoint extension rows of a restore and fold the supplied
 * log for the Session's values. State-unit rows are installed by the Session
 * data provider that opens the stored log; this records the extension rows a
 * later {@link checkpointExtensionOf} serves.
 * @param session - the prepared Session whose log was restored from `checkpoint`.
 * @param checkpoint - persisted rows for this Session lifecycle.
 * @param events - exact events from {@link baseSeq} to the observation cut.
 * @param baseSeq - first supplied event sequence.
 * @returns every projection value at the supplied cut.
 */
hydrate( session: Session, checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[] = [], baseSeq: SessionLogOffset = SessionLogOffset(0), ): ProjectionSnapshot

/**
 * The zero-I/O read: runs each unit's `view` on the decoded state; runs no
 * transition and opens no log. The states come from `sessionData`'s
 * persisted cache for the header's lifecycle (`sessionData.getStatesFromCache`),
 * for every selected registered unit with a usable stored state. `values` holds the
 * client-visible units; `meta` covers every registered unit whose row
 * decoded, Host-only units included, each at its row's own seq with
 * `error: false` (a row holds no stop), so a selection without a
 * client-visible unit returns empty `values` beside its `meta`. Values are
 * as stale as their rows, never wrong, and never from an unrelated log;
 * `asOfSeq` is the stored record's own position, which the header cannot
 * relate to the log a caller later opens.
 * @param header - the Session's header, the only identity witness.
 * @param keys - optional key selection; only these units are read.
 * @param options - `acceptLowerFormatVersion: true` also accepts a record written under a lower
 *   Session format version than the header's; omitted, the record must carry the header's.
 * @returns the viewed block, or `undefined` when `sessionData` serves no stored state for the selection.
 */
getProjectionsFromCache( header: SessionHeader, keys?: ProjectionKeySelection, options?: { readonly acceptLowerFormatVersion?: boolean }, ): ProjectionSnapshot | undefined
```

Types: [ReadonlySessionData](session.md) · [Session](session.md) · [SessionEvent](session.md) · [SessionHeader](persistence.md) · [SessionLogOffset](session.md)

Source: [`packages/session/session-projection/src/index.ts`](../../packages/session/session-projection/src/index.ts)
<!-- END GENERATED cordis-surface -->
