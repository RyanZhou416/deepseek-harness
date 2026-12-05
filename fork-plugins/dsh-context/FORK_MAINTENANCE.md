# dsh-context fork maintenance

This subtree carries the DeepSeek Harness fork build of `dsh-context`. It retains the upstream Apache-2.0 `LICENSE` and keeps every fork-modified source and test file marked with a `DeepSeek Harness fork modification` notice.

## Provenance

- Upstream repository: `https://github.com/bowenliang123/dsh-context.git`
- Upstream tag: `v0.87.2`
- Fork package version: `0.87.2-dsh023a3.1`
- Subtree path: `fork-plugins/dsh-context`
- Distribution artifact: none — the real Web profile links this directory and runs the rebuilt `lib/`; the previous-generation tarball lives under `fork-plugins/releases/archive/` and must not be advertised as this source

## Fork behavior

The fork preserves the package name, Cordis ids, `contextTimeline`, `contextHeaders`, and `contextActivity` projection keys, and the upstream `0.2.3` host baseline in addition to the four upstream ones. It adopts the upstream V0/V2/V3/V4 Session-log fold, File Activity ledger, command-execution log, Fleet cockpit, right-Sidebar views, Context Insights dashboard, DeepSeek balance capsule, and the rewritten client data plane: the host owns the price book and cost USD, projects a head-only `contextTimeline` state, pages every detail collection through the facts/history/delta routes, and keeps a byte-budgeted cold fold cache. The authenticated on-demand backfill route arms at most one corpus pass per Host when Context Insights opens, rather than scanning every Session during startup.

Upstream v0.87.2 is a large rewrite on top of the previous fork baseline (`v0.78.2`): `contextTimeline` folds with `headOnly` bounds and declares `wire.summary: false`, the detail collections move to `facts`/`history`/`delta` routes, `detailShadow` keeps a per-session live fold, the price book and USD resolution move host-side into `shared/pricing.ts`, the account wallet becomes `packages/account/deepseek-account` on the `0.2.3` line, and `TIMELINE_STATE_VERSION` is 47. The fork keeps its notices as the only comments in upstream files, and its own files carry the notice as their first line.

Four fork behaviors remain on top of that baseline (two earlier ones retired; see below):

- **Per-generation wire reuse.** The `contextTimeline` wire view returns the previous value when the new state's generation-visible inputs are all reference-equal, so the registry's `Object.is` check suppresses schema validation and `session/projection` publication for host-only churn — a pending tool-call name, the open step slot, a buffered Code-Mode operation, a consumed shadow list, a pending command record the head never renders. The head and inline generations keep separate key sets (`HEAD_WIRE_KEYS`, `INLINE_WIRE_KEYS` in `host/timeline.ts`). Add a field there when a new visible input joins the wire. Two calls on the same state still build distinct values, which keeps the pure-view contract.
- **Stored-session detail reads.** `host/detail.ts` serves a stored Session's head from one `sessionQuery.observeSessionMetadata` stat: the durable header plus the cached `contextTimeline` head and the `contextPressure`/`contextBreakdown`/`tokenUsage` views, with no log read. An ordinary detail read folds only a bounded tail window (`sessionQuery.readWindow`, 400 events) and marks the payload `partial: { fromSeq }` when the window is not the whole log; `full: true` is the only remaining whole-log read. A host without the metadata face keeps the legacy whole-log fold with its revision-keyed payload cache. Upstream's head-only projection state cannot reconstruct a detail, so the previous fork rung that built the detail from the `session_projcache` state checkpoint is retired (see below). The client's cold read is upstream's facts/history paging, so the `partial` marker is a route-level guarantee for head and detail callers rather than a banner in the current UI.
- **Summary-excluded pressure reads and agent heads.** Registration is awaited and its ready handle retained by upstream's `createDetailGate` (the fork's separate `projectionHandle.ts` reader is retired into the gate). The harness excludes `contextPressure`/`contextBreakdown` from Session summaries and the Session control stream carries only summary keys `intersect` live keys, so an unopened Session's detail views never arrive through the stream. `host/headViews.ts` reads the three `HEAD_VIEW_KEYS` on demand: a live Session through `sessionProjections.snapshot(session, HEAD_VIEW_KEYS)`, a stored one through the same metadata stat (no log I/O). Both the detail `head: true` read and the batch `api/dsh-context/heads` route carry `pressure`/`breakdown`/`usage`; `client/agentHeads.ts` decodes them into `AgentHead` and caches per row activity time (`headOf(id, updatedAt)`), and `client/agentTree.ts` merges the views into the row values (row values win). Do not fold child headlines from catalog-row pressure keys again.
- **Reference prices and context tiers.** Verified standard-speed API reference prices cover the five routes in [model pricing](docs/model-pricing.md), independently of models.dev availability. `shared/providers.ts` resolves the `codex`, `claude`, `grok`, and `cursor` route aliases to their model vendors; `shared/modelPricing.ts` owns the dated reference table, the per-model long-context thresholds, and `COST_PERIODS`; `shared/pricing.ts` checks a reference route before the models.dev book and prices a long-context request only on a tier that advertises one; `host/cost.ts` resolves reference faces even while the catalogue is cold (`ready: false` with a known `usd`); `host/foldMetering.ts` books a request whose complete prompt crosses the threshold into the `long` cost bucket; the wire, the projection state schema, host aggregation (`host/overviewAggregate.ts`), and the Context card tooltip all carry that bucket, its tag, and the dated reference disclosure. Token volume is never inferred from a price or subscription quota.

Three behaviors are retired because upstream's structure replaced them:

- **View-time bounds clamp.** Upstream v0.87.2 folds `contextTimeline` with `headOnly` bounds, so the projection state is bounded at fold time, and every wire value is windowed at serve time (`surfaceWindowOf`, `requestRowsOf`/`eventsOf` tails); a restored checkpoint cannot exceed the deployment bounds. The configured low-overhead bounds (`maxRequestSteps: 300`, `maxKeptTurns: 60`, `maxEvents: 100`, `maxNodes: 400`, `maxArchiveNodes: 100`, `maxFileOps: 100`; `maxCommands`/`maxCommandChars` keep their upstream defaults) remain ordinary Cordis configuration and never change stored Session artifacts.
- **State-checkpoint detail rung.** Upstream's `contextTimeline` state is head-only (`apply` uses `headBounds`; `wire.summary: false`), so the persisted `session_projcache` row can no longer reconstruct a detail. The bounded `readWindow` rung above replaces it; keep `observeSession` out of an ordinary stored detail read.
- **Projection-handle reader module.** Upstream's `createDetailGate` retains the awaited registration handle and falls back to the registry-level keyed `stateOf` only for disposer registrations, which is exactly the fork's ladder. `host/projectionHandle.ts` is gone; `host/headViews.ts` keeps only the head-view reads.

Two earlier fork behaviors from the `v0.78.2` baseline stay retired: lazy `/context` modal mounting (upstream reads those hooks unconditionally before the closed early return to keep hook order stable) and `system/message` epoch pricing (upstream's header contract folds a supported epoch header metadata-only and reads `systemTokens` only from cached v1 rows).

The fork pins `zod` to the exact version the installed harness registry uses (`4.6.6` in this checkout; the host's `packages/session/session-projection` declares `4.6.6`). Its `_zod.version` participates in type identity, so a different copy can make `ctx.sessionProjections.register()` reject every unit at type-check time. The plugin's development dependencies stay on the lowest supported Harness floor (`0.2.0-rc.2`) as `tests/compat/bundle.spec.ts` requires; the runtime works on all five declared releases and degrades to the legacy detail fold where the newer read faces are absent.

## Timeline row sweep

`src/host/sweep.ts` rewrites every legacy persisted `contextTimeline` row (`ver: 36`) into the head-only shape generation 37. The projection-cache domain reads records on demand, so the sweep walks `sessions.keys()` and calls `get(id)` per record instead of `entries()`, and it yields to the event loop after at most 50 ms of synchronous work (`SWEEP_SLICE_MS`) so a full catalog never blocks a request turn. A record whose `update` fails stays on the refold path and does not block the completion marker, and a record deleted between the key snapshot and the read is skipped.

The walk is not repeated on every Host start. After the whole scan finishes, the sweep records its completion marker in the plugin's own storage, `<DSH_HOME>/storages/dsh-context/timeline-sweep.v1.json`, as `{"format":1,"version":37}`; it uses the plugin's existing `storagePathOf`/`FileIo` state-file helpers, not a new global singleton or service. The next start reads the marker before touching the catalog and returns when the recorded version is at or above the head-only generation, so `keys()` and every `get()` are skipped. Rows written after the sweep are already at the current version and need no rescan. An interrupted scan — process exit or fiber dispose — writes nothing and the next start sweeps again from the beginning; bumping the head-only shape generation makes the recorded version stale and triggers one more sweep. The marker is an optimization, not an authority: a missing, malformed, or foreign-format marker reads as absent and only costs another sweep.

## Background corpus work

Automatic activity backfill passes list and probe the whole Session corpus, so they wait. The first pass starts `backfillStartDelayMs` (default 180 s) after Host readiness, and a Session disposal schedules a pass `backfillRefreshDelayMs` (default 600 s) later; further disposals inside that wait join it. A request through the backfill route still runs at once. With tens of thousands of subagent Sessions, an immediate pass at readiness and one per disposal kept a complete persistence listing and a projection-cache read per Session on the Host's main thread while the Session list and openings waited. Measured on the real home copy (about 40,000 Sessions), one pass's listing took 3.5 to 15 s and an opening it overlapped took about twice as long (121 MB Session: 1.9 s alone, 4.1 to 7.3 s overlapped); subagents dispose constantly, so a 60 s refresh wait meant a pass about every minute while Agents worked. An overview request rebuilds the Sessions whose stored identity changed, so the 600 s wait delays background warming, not what the overview shows.

The overview rebuild and the backfill's warm probe read stored Sessions through the host's `cachedSnapshotAsync` when it exists: each record is read from disk asynchronously and not retained, so a pass over the whole corpus keeps file I/O off the Host's main thread and leaves the projection cache's resident set to request handling; hosts without it keep the synchronous `cachedSnapshot`. The rebuild also yields to the event loop after every 64 rebuilt Sessions and once a slice has run 1 ms (`YIELD_BUDGET_MS`): parsing and validating one record still runs on the main thread, and a streamed Session opening proceeds one awaited step per slice. On a home with about 39,000 Sessions, a cold opening of the 717 MB SimCore Session during the rebuild takes 3–5 s instead of 8–9 s (22–36 s with synchronous, count-sliced reads).

The overview cache rewrites a shard by keeping its unreplaced stored entries as written, read only far enough to find their ids; readers still validate every entry, so a damaged one is rebuilt rather than served. Validating every entry on every flush made each backfill batch reparse the whole cache, about 10 s of main thread in 23 s on the measured home.

The facts and delta routes do not fold an unopened Session whose stored log is larger than `coldFoldMaxLogBytes` (default 64 MiB; `0` folds every size): they answer `null`, and the Context view keeps the values it derives from its loaded window, marked approximate. Folding the 761 MB SimCore log after its opening kept the Host's main thread busy for about 30 s. The same cap applies to the detail shadow of an open Session, which the detail, delta, facts and history routes seed by folding the complete stored log: above it the shadow seeds nothing, the detail route serves the stored tail window as for an unopened Session, and the other routes answer without live detail values. Once a 121 MB Session became live, seeding its shadow folded the whole log for about 8 s of Host main-thread time, which delayed every other Session's stream and request.

When the plugin's own overview cache (`ownCache`) is active, sliced cold folds (`events.length > 2,000` or worker fallback) persist only to `ownCache` from `sessionProjections.restore` at the exact durable cut (`events.length - 1`), matching the worker path and skipping `sessions.prepare` / `sessionProjectionCache.write`. Calling `sessions.prepare` + `sessionProjectionCache.write` on an unentered cold Session appended an unpersisted synthetic `session/end-seed` at `seq = events.length`, stamping `$resume` and every projection row one sequence ahead of the stored log on disk (measured on 28 of 30 sampled medium/large records in `session_projcache`), which caused host window resume, `checkpointObservation`, `readWindow` projection baselines, and `SessionProjectionRegistry.restore` to reject those checkpoints and re-read full logs.
**Verification.** `tests/host/backfill.spec.ts` (`automatic passes wait for their delays; disposals inside the wait join one pass`, `a delayed startup pass is cancelled with its plugin`), `tests/host/backfill-sliced.spec.ts` (Config defaults), and `tests/host/overviewMemory.spec.ts` (`a rebuild also yields once its slice has run for the time budget`, `a rebuild reads stored Sessions through the asynchronous cache view when the host offers it`), `tests/host/backfill.spec.ts` (`a warm probe reads the cache asynchronously when the host offers it`), `tests/host/overviewCacheShards.spec.ts` (`a shard rewrite keeps unreplaced stored entries as written and drops entries without an id`), and `tests/host/coldTimeline.spec.ts` (`does not fold a stored log above the cap and folds one at or below it or of unknown size`).
## Host compatibility

`docs/compatibility.md` is the compatibility source of truth. The fork adds the `0.2.3-alpha.2` and `0.2.3-alpha.3` baselines to `package.json` (`engines.dsh`, the `@deepseek-ai/dsh-session` and `@deepseek-ai/dsh-client-ui-primitives` peers, `react`/`react-dom` widened to `^18.3.1 || ^19.0.0`, and `dsh.compatibility.dshReleases`), `tests/baselines.ts`, and both CI workflows' tag fetch lists, so `tests/compat/bundle.spec.ts` keeps the six in lockstep and the seam matrix runs against each tag's real sources. `0.2.3-alpha.2` moved the account wallet to `packages/account/deepseek-account` (same service, `getBalance` face, and bundle entry) and narrowed the Session control stream to summary keys; `0.2.3-alpha.3` upgraded React to 19, Cordis to `4.2.0-alpha.2`, and moved `ui-primitives` sources under `src/client/` while preserving the bare module-table entry; the baseline descriptors record these paths. `engines.dsh` decides admission on the `0.2.2`/`0.2.3` lines (peers only gate `0.2.0` and pre-alpha.4 `0.2.1`), and the engine floor stays `0.2.0-rc.2`.

## Verification and packaging

### Tool attribution lifetime

The lifetime repair this fork carried — unwrap `cordis.original` before identifying or patching a tool service, keep only the reader's plugin name, restore the original method on unload, and fall back to the call stack when the reader slot is unusable — is upstream's implementation, with its own regression coverage. Do not re-port it on top of the upstream file; re-port only if a merge shows the upstream behavior lost. The isolation experiments that motivated the repair remain this fork's evidence:

The 2026-09-27 Host snapshot contained 257 disposed and 12 live Agents. An offline reference-graph experiment, including conditional WeakMap reachability, disconnected 248 disposed Agent/Session pairs and 10,265.24 MiB after removing the attribution restore-array and reader-context references. This accounts for about 86% of reachable shallow object bytes; it estimates ownership in that snapshot, not post-fix production RSS. Raw snapshots and their numeric indexes remain private diagnostics outside Git.

The following diagnostic run lasted approximately 3 hours 40 minutes: sampled JS heap peaked at 2.50 GiB and ended at 1.49 GiB, while the disposed-Agent count peaked at 15 and ended at 4. The growth snapshot contained one attribution restore entry, compared with 82,602 in the earlier incident. This is observed workload evidence, not a fixed-input benchmark or a guarantee that every retention issue is resolved. The fork-wide [memory record](../../FORK_MAINTENANCE.md#memory-ownership-verification) owns the diagnostic policy and explicitly defers findings.

### Commands

Run commands from this directory.

```powershell
corepack pnpm@11.9.0 install --ignore-scripts
corepack pnpm@11.9.0 typecheck
corepack pnpm@11.9.0 exec vitest run tests/host/detail.spec.ts tests/host/detail-cold.spec.ts tests/host/headsRoute.spec.ts tests/host/cost.spec.ts tests/host/model-pricing.spec.ts tests/client/agentHeads.spec.ts tests/client/agentTree.spec.ts tests/client/fleetModel.spec.ts tests/client/cost.spec.ts tests/client/components/statsContext.spec.ts --coverage.enabled=false
corepack pnpm@11.9.0 run lint && corepack pnpm@11.9.0 run test && corepack pnpm@11.9.0 run build
corepack pnpm@11.9.0 pack --pack-destination ..\releases
```

The shared worktree keeps this plugin without `node_modules`, so prepare an isolated copy instead of installing here. Copy this directory to `C:\Project\dsh-perf3\ctx-verify\dsh-context` while excluding only its own top-level `node_modules`, `lib`, `.tmp`, `coverage`, and `.git` entries — the version fixtures under `tests/host/fixtures/version/homes` carry their own `node_modules` and must be copied. Then run:

```powershell
$env:NODE_OPTIONS=''
..\..\worktree\scripts\fork-windows-pnpm.cmd install --frozen-lockfile --ignore-scripts --config.auto-install-peers=true --config.trust-lockfile=true --offline
node_modules\.bin\tsc.cmd --noEmit -p tsconfig.tests.json
node_modules\.bin\tsdown.cmd
node_modules\.bin\vitest.cmd run --coverage --maxWorkers=2
```

The build precedes the suite because `tests/host/foldWorkerBuilt.spec.ts` loads the built `lib/index.js`. `tests/host/index.spec.ts` pins the sweep's completion marker: a completed sweep leaves the next boot without any `keys()` or `get()` call, an older marker version sweeps again, a malformed or foreign-format marker reads as absent, a dispose during the walk stops the scan and writes nothing, and a marker write failure only warns. The coverage run enforces the per-file 100% thresholds.

`tests/host/detail-cold.spec.ts` pins the stored-session detail rungs: a head read costs one metadata stat and no log read, a missing cached head or malformed header serves null, the bounded window is marked `partial` and a complete window is not, `full: true` folds the whole log once and replays it by revision, and cancellation answers the aborted envelope. `tests/host/headViews.spec.ts` pins the live-snapshot and degraded head-view reads. `tests/host/model-pricing.spec.ts` and `tests/shared/modelPricing.spec.ts` pin the `long` bucket and the reference table, `tests/host/cost.spec.ts` pins reference pricing with a cold catalogue and the long price tag, and `tests/client/components/statsContext.spec.ts` pins the dated disclosure and long-context tag. `tests/client/agentHeads.spec.ts` pins the head views and the activity-keyed cache. The compat matrix runs when `DSH_REPO` names a DeepSeek Harness checkout carrying the `dsh-v0.2.0-rc.2`, `dsh-v0.2.1-rc.2`, `dsh-v0.2.2-rc.1`, `dsh-v0.2.2-rc.3`, `dsh-v0.2.3-alpha.2`, and `dsh-v0.2.3-alpha.3` tags; per baseline it stages that tag's real sources (synthesizing the `FiberState` object the published cordis erases from its `const enum`), boots the BUILT plugin into the tag's registry, and probes the host and client seams. Its first run per baseline installs that tag's cordis and session packages into `.tmp/compat`, so pre-install them if a cold run exceeds the hook timeout. Store the packed artifact's uppercase SHA-256 beside it and inspect the tarball manifest and its embedded `package.json` version before installation.

## Untracked upstream demo video

Upstream ships `docs/video/dsh-context-demo-video.mp4` (109 MB). GitHub rejects any pushed file above 100 MB, so this fork does not track it: `.gitignore` excludes `docs/video/`, the file stays on disk in the working copy, and the commit that imported upstream v0.87.2 was rewritten before the first push to drop it. No source or document references the video.

**Preservation rule.** Keep `docs/video/` ignored; an upstream update must not re-add the video to the index.

## Updating upstream

Confirm the repository worktree contains no unrelated changes, then import a reviewed upstream tag through the existing subtree:

```powershell
git subtree pull --prefix=fork-plugins/dsh-context https://github.com/bowenliang123/dsh-context.git <tag> --squash
```

Reapply or retire each behavior in this document, preserve the file-level fork notices, advance the private version, run focused compatibility and behavior tests, build, pack, and record the new artifact hash. Never update a real profile with an unreviewed npm `@latest` package.

## Rollback

Rollback uses a retained, verified artifact and never edits Session data. A package whose projection `stateVersion` differs causes the registry to rebuild that plugin's derived checkpoint from the Session log; rollback validation must therefore cover V0, V2, V3, and V4 histories rather than restoring projection-cache files manually. A future change to projection keys, Session events, or wire compatibility requires its own migration and rollback decision before packaging.
