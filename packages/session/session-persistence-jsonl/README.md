---
description: "The shipped JSONL session-persistence backend for deployments and maintainers choosing, configuring, or debugging per-session durable logs with optional Zstandard compression."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-jsonl

English | [中文](README.zh.md)

## Summary

`dsh-session-persistence-jsonl` stores each session in a current append-only JSONL log and retains immutable historical format generations — checksummed Zstandard frames by default, raw newline-delimited lines when compression is disabled. It serves the current logical `SessionEvent` stream through persistence handles, so format migration, compression, historical decoding, and crash recovery remain storage-internal details. Choose it when consumers need a per-session file on disk; the logs are readable as plain lines when `compression: 'none'` is selected. A root directory is the one required configuration; durability, lazy materialization, [supported historical-format migration](../session-format-catalog/README.md), and torn-tail crash recovery come with the backend.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this backend when a composition needs durable sessions backed by per-session files. The common path is explicit: load the session service, mount the backend, and give it a root directory.

### When to choose it

Choose this backend when consumers benefit from one artifact per session — navigation, external tooling, or a raw line-readable log. Shipped profiles use this provider by default. The [SQLite provider](../session-persistence-sqlite/README.md) is a separate plugin that imports existing JSONL history on first open. The backend keeps sessions under a deployment-controlled root: project-local, shared, temporary, or centralized.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-session-store'
- name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: /absolute/path/to/session-logs
```

`root` is required and has no default: a `process.cwd()` default would scatter session files as the process's cwd changes. An existing root must be a readable directory; an absent root is created on first materialization.

| Field | Default | Meaning |
|---|---|---|
| `root` | required | Root directory for all session files |
| `compression` | `'zstd'` | Physical encoding: `'zstd'` checksummed frames, or `'none'` newline-delimited UTF-8 text |
| `listConcurrency` | `3` | Maximum directory, header, and stat reads in flight per listing queue: complete listings share one queue, and listings that skip excluded Session directories (the ordinary Session list) share the other, so they never wait behind a complete listing |

JSONL fork creation copies the supplied child history into the child's file before returning its writer; it does not read the parent artifact. Read opens wait for an in-progress local writer close to finish draining before reading that Session's history; a failed drain stops the open.

Live-event write batching is not configuration: the batching window is the seam's internal scheduling policy inside each write handle.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-persistence-jsonl) is the exhaustive source for every accepted field and its JSDoc.

### On-disk layout

Each session gets a session-owned directory under a readable project directory. Every canonical generation starts with a physical header whose version equals its filename. The current format stores one physical row per durable event; the frozen v0 and v1 readers also understand their historical packed Assistant-delta rows. The current format stores `isSeeded` in the header and derives the inherited cut from the last tagged `session/end-seed` marker, while historical codecs translate their numeric `seedLength`. The format catalog completes that translation before a handle exposes current logical values. Current storage records use the lossless source-event representation described below. The root also holds `.session-catalog.json`, a header cache keyed by session-directory name: each entry records the header, its format status, and the log size and modification time observed, and a listing trusts it only while both still match, otherwise decoding the header again. A missing, malformed, or outdated catalog is rebuilt by that fallback; deleting it is safe but makes the next listing read every header. A `<generation>.window-index.json` sidecar may sit beside a generation after a backwards window read: it records that generation's row-aligned decode segments, runtime generation selection ignores it, and deleting it is safe because the next backwards read rebuilds it.

```text
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.jsonl.zstd         # released v0, compressed root
      session.v1.jsonl.zstd      # released v1, compressed root
      session.v2.jsonl.zstd      # released v2, compressed root
      session.v3.jsonl.zstd      # released v3/current, compressed root
      session.jsonl              # released v0, raw root
      session.v1.jsonl           # released v1, raw root
      session.v2.jsonl           # released v2, raw root
      session.v3.jsonl           # released v3/current, raw root; later versions use vN
```

Session ids are injectively escaped to one safe path segment before use (no traversal, no collision). The normalized cwd keeps the project directory readable for navigation; cwd strings that normalize alike share a project directory while session ids still select distinct session directories. Runtime operations select the numerically highest canonical generation, and format-refusal diagnostics name that absolute path so an operator can find the raw log a build refused to interpret.

### Durability and crash semantics

A session is materialized lazily: `create(header)` writes nothing and returns the owned write handle, and the handle's first `append` writes and `fsync`s the encoded header and first batch through a no-overwrite publish — so a created-but-never-appended session leaves nothing on disk unless its owner calls `handle.flush()`, which publishes one header frame without an event. Each subsequent batch appends lines or one compressed frame and `fsync`s before the append resolves; a caught write or sync failure rolls the file back to its prior length. Committed events are never rewritten. After a crash, the stored log keeps its interrupted final turn — every record in the committed prefix survives, and the resuming reader appends synthetic closers through its write handle. An incomplete final raw line is discarded. A torn final Zstandard frame contributes only its complete decoded JSONL records; a write handle truncates the torn bytes and durably rewrites those recovered records before its first new batch. Checksum, decompression, or structural failure in a complete committed frame rejects as corruption.

The current-generation scanner applies the current codec owner’s structural admission checks before recoverable-tail handling. Retired required PTC tags and `request/header.header.system` refuse the file even after an earlier malformed row; recovery never truncates them as ordinary damaged tail data.

Unloading the backend waits for the consumer unloads it triggers through `sessionPersistence` injection before removing live-event listeners and draining and closing remaining handles. Consumers must register cleanup in that injecting scope; unrelated scopes and explicit Session or handle closure have their own lifetimes. Programmatic mounting uses the plugin namespace (`import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'`) with `ctx.plugin`; access storage through `ctx.sessionPersistence`.

### Reading the logs

Materialized `stat`, `list`, and `listHeaders` snapshots include the format catalog's header classification as `formatStatus`, alongside the translated logical `header`. Materialized `stat` and `list` snapshots also include `location: { kind: 'jsonl', path }` for the selected physical generation. A read-only preparation leaves the selected historical version unchanged; the status becomes `current` after publication of the successor. Unmaterialized pending Sessions omit `formatStatus` and `location`.

`open(id, 'read'|'write')` selects the highest canonical generation. Current input follows the ordinary fast path. For historical input, a read open decodes and migrates the source once, validates the current logical result, and returns it without publishing a successor. A write open reuses that revision-keyed preparation when available, or performs the same preparation, then encodes a same-directory temporary file in bounded chunks, verifies it in a Worker Thread, rechecks the source revision, and publishes the current successor without overwrite before returning. The source remains byte-identical. Source drift after preparation rejects that write open without replacing the logical history already returned to readers; a later write open prepares the new revision. The backend marks decoded event graphs `shared-frozen` when it freezes them before memoization; every nested object and array is frozen, and handle reads and slices preserve that state, including empty slices. Only an unmaterialized pending log reports `detached`. `stat(id)` and `list()` select and translate only the highest generation header without reading event rows or starting migration; snapshots carry the selected file’s `sizeBytes` and a best-effort revision. Current revisions identify that file; historical revisions also fingerprint the selected files across the persistence root, so child changes invalidate cached logical events. Fingerprinting reads filesystem metadata only; unrelated changes conservatively invalidate historical revisions. One `list()` call shares a corpus fingerprint across its historical entries. A later `list()` reuses a header from the previous complete listing while its file revision is unchanged, so it reads only the headers of changed logs. `listHeaders()` selects the same Sessions from the same metadata scan but returns no revision, so it never reads or stats the skipped directories for a fingerprint and a header-only caller cannot pay the corpus cost. With `compression: 'none'`, the log is newline-delimited text an external reader can consume directly; the compressed default must be read through the backend.

The backend also implements the optional bounded window capability. `readWindow(id, request)` returns the newest contiguous events of the current generation without decoding the omitted prefix: with Zstandard storage it scans complete frame boundaries, decompresses only the trailing frames needed to cover the requested event bound, seeds the current codec at the first selected row's sequence number, and decodes only those rows; with `compression: 'none'` it selects trailing newline-delimited rows the same way. A `beforeSeq` request pages backwards through the durable generation index. The index records row-aligned decode segments — one per complete Zstandard frame, or 256-row segments for plaintext — with each segment's byte range, first row and seq, and event count, plus the generation's size and modification time. A missing, stale, corrupt, or inconsistent index is rebuilt from one complete frame walk of the generation and persisted through a synced temporary file and atomic rename; a read-only generation directory serves the validated build without storing it, and the rebuild decompresses the generation through one synchronous frame-decoder pass — never one awaited decompression per frame — and counts newline-delimited records per frame instead of decoding every event; the served window's seeded strict decoder still proves the selected rows, and a generation whose counted rows do not decode one event per row falls back to the complete read. The backwards read selects the trailing segments covering the requested rows, reads only their byte range, rechecks the generation's size and modification time after that read, decompresses only the selected segments through one batched frame-decoder pass, seeds the codec at the earliest selected segment, and drops the rows below the requested cut. A structurally valid index that disagrees with the bytes triggers one rebuild and retry. One bounded in-process memo retains each accepted parse by the selected generation's exact path, byte size, and modification time, guarded by the sidecar's own file identity: warm pages reuse that parse without reading the sidecar again, concurrent readers share one parse, and a changed generation or a replaced, truncated, or deleted sidecar forces the same re-read and rebuild the uncached path performs; a generation that vanished drops its entry and keeps the complete-read fallback, and the backend releases the memo when it unloads. The request defaults to 2,000 events and is capped at 10,000. The backend returns `undefined` — never a partial or guessed window — when only a historical generation exists, when the header is seeded (its inherited cut lives in the omitted prefix), when the log has a torn tail or a frame does not end on a record boundary, when the selected rows do not decode to exactly the requested sequences, when the index cannot be built or validated, or when `beforeSeq` or `maxEvents` is not a valid bound; callers then read the complete log. A returned `SessionWindow` carries the stored header, the last event's `cursor`, and `hasMore` when the window starts above seq 0; its inherited count is zero because seeded heads take the complete read. On one measured 161 MB compressed log (182,347 events), the newest 2,000 events took about 0.21–0.34 s, a warm 2,000-event `beforeSeq` page 156–183 ms, and the complete read 3.20 s; every tail, warm, and sampled older window (92 pages) equalled its complete-read slice exactly. The first backwards page still builds the index synchronously before it answers. On that log, the earlier per-row decode build measured 2.17 s end to end (about 2.01 s building, 447.5 ms decompressing); the counted-record walk performs the same frame walk without decoding each event, so it costs less, and with about 1.3 GB already retained the first page can take about 3.28 s. The persisted sidecar was byte-identical to the one the earlier per-frame build produced.

`openWindow()` takes the write lease, reads the trailing events through the same tail-window reader, widening the window up to three times when the log grew past `endHint`, and primes the handle with them; an earlier read on that handle reads the stored log. It declines, releasing the claim and the lease, for seeded or historical generations, a torn tail, a log that ends before `fromSeq`, and any window it cannot validate. `readPrefix()` reads the file synchronously and decodes rows from the start until it has the requested count, ignoring a torn final frame or line.

A complete read — or an unindexed `readWindow`/`openWindow` when no table file exists yet — of an unseeded Zstandard generation of at least `frameTableMinBytes` (default 4 MiB, `0` for every size) writes `<generation>.frames` beside it (cooperatively in the background for window reads, without overwriting an existing or unknown-format table): an append-only table of fixed 24-byte records, one per physical frame, holding the frame's byte range, first row, and row count. The newest `readWindow` and `openWindow` binary-search that table, extend it over frames appended since it was written by reading only those bytes, and read only the frames their window needs; the seeded strict decoder still validates every served row. A table whose header frame, last frame, or bounds disagree with the generation is deleted, and any other failure falls back to the full-file read. On a 752 MB Session the newest 2000-event window dropped from 514 ms to 50 ms.

The bundled verifier passes the Worker an absolute path string, which the single-file runtime resolves through its embedded filesystem. Verification accepts a successful Worker response only after the Worker exits naturally with code 0. Its concurrency slot remains held through that exit; cancellation and Worker errors terminate and join the Worker before rejecting.

Historical body preparation completes the parent catalog through [V3→V4](../session-format-v3-to-v4/README.md). It finds candidate direct children from headers, reads each child's own descriptor through historical codecs, and retains compact evidence plus source revisions. It neither prepares child catalogs nor publishes child successors. Unreadable or unsupported headers, including corrupt Zstandard header frames, are omitted from discovery and `list()`. Direct access to a corrupt compressed header still rejects; header I/O and cancellation errors propagate. Child decoding and descriptor-field failures produce warnings naming the child path and retain header identity through `subagent/catalog` when the parent has no complete entry; healthy children and existing parent catalog entries remain available. Opening a damaged child still reports that child's error. Missing, unsupported, or multiple descriptors likewise produce unknown-mode membership without inventing a label. Published unknown entries remain browsable; child history reads retry the actual log and resolve its mode from a valid descriptor. Preparation rechecks membership and inspected source revisions before returning, reuse, and publication, including failed child reads so a repaired child invalidates stale preparation. Source drift retries a read open once and refuses a write open. Cancellation still aborts the operation. Current V4 opens bypass discovery and validate catalog fields, uniqueness, and current delivery ownership before exposing events.

Historical `stat` and `list` revisions require metadata work proportional to the root’s Session count. Fresh body preparation scans all selected headers and decodes direct-child bodies; memo reuse still scans membership and checks revisions. Read-only access never publishes an upgrade, so cold processes and evicted preparations repeat that work. Current V4 body reads and revisions avoid the historical corpus scan, and `listHeaders()` avoids it for a header-only caller. See the [measured costs and diagnostic command](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md#catalog-scan-measurements).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the physical encoding and write path; the observable contract is covered in [Use this package](#use-this-package).

### Design concept

The backend owns its complete storage runtime (`src/storage.ts`): `JsonlSessionHandle` carries the per-handle mutation chain, the routed live-event buffer with its fixed batching window and single-flight drain, monotonic reads, and idempotent close; a tracker holds the in-process single-writer claims, the open-handle set teardown sweeps, and the created-but-unmaterialized pending sessions the backend's own session listeners route into. Historical body reads share one per-session Decode/Migrate preparation, and a bounded revision-keyed memo lets an immediate observe-to-resume handoff reuse that parse; a second bounded memo retains each accepted window index for warm backwards pages, keyed by the generation identity and the sidecar's own file identity; the backend deep-freezes each event graph once before memoization, so later handle reads reuse it without copying or freezing. Only a write open publishes the prepared successor. The package exposes plugin exports and configuration types — the concrete class is private, so consumers couple to `ctx.sessionPersistence`, and the shared seam suites (`runPersistenceContract`/`runLiveWritePathContract`) pin its observable behavior. Physical revisions combine device, inode, size, and nanosecond timestamps for the preparation memo, stable-read retries, and publication checks. Historical public revisions add a SHA-256 fingerprint of sorted selected paths and their physical revisions; lock files and retained unselected generations do not contribute.

### Physical encoding

The default artifact is a standard concatenation of independent Zstandard frames: one checksummed frame containing only the header line, then one checksummed frame per durable append batch, using Node's built-in Zstandard API at its default compression level (no level knob). The current format writes one event per row; `sourceEventSeqs` uses a lossless storage representation in which consecutive runs of at least three sequence numbers become `[start, end]` pairs, any other list stays verbatim, and reading expands the exact in-memory array. Historical migration reuses one Zstandard decoder, passes parsed rows through stateful format stages, and streams current records through one compression context in about 1 MiB main-thread slices while retaining only final current events, bounded decoder state, and the required sequence-remap table. Listing reads and validates only the header frame. `compression: 'none'` keeps the same storage-form logical lines without frame compression. A root belongs to one encoding: a complete listing rejects every visited Session directory that holds the other suffix, and a targeted lookup rejects the Session directory it accesses, so a mixed root fails discovery and every access to an affected Session without a separate whole-root pre-scan on first access; a write validates only the directory it publishes into. Format migration preserves the configured encoding, while compression conversion, mixed-root fallback, and dual write remain unsupported. Frozen v0 and v1 codecs retain their packed-row decoders solely for historical generations.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, the backend service class, and file storage primitives |
| [`src/storage.ts`](src/storage.ts) | The JSONL handle, routed live-event buffer, in-process writer bookkeeping, listeners, teardown |
| [`src/format.ts`](src/format.ts) | Log path derivation, header encoding, and current record scanning |
| [`src/window.ts`](src/window.ts) | Index-free tail and indexed `beforeSeq` window selection, seeded row decoding, and selected-range reads for `readWindow` |
| [`src/window-index.ts`](src/window-index.ts) | Versioned generation index schema, structural validation, atomic persistence, and one-walk rebuild |
| [`src/window-index-memo.ts`](src/window-index-memo.ts) | Bounded identity-keyed memo of parsed window indexes shared by warm backwards pages |
| [`src/generation.ts`](src/generation.ts) | Single-pass historical restore, bounded stage encoding, source revision check, and exclusive successor publication |
| [`src/migration-verifier.ts`](src/migration-verifier.ts) | Worker lifecycle for staged and competing-generation verification |
| [`src/zstd.ts`](src/zstd.ts) | Zstandard frame compression, decoding, and frame scanning |
| [`src/win32.ts`](src/win32.ts) | Windows write-through publish and directory creation |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared persistence model to the sibling backend and the physical-format decisions.

- [Session persistence subsystem](../../../docs/subsystems/persistence.md) — backend-neutral service semantics and provider relationships.
- [Session persistence seam](../session-persistence/README.md) — the service contract this backend implements.
- [Released Session format migrations](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md) — immutable generations, adjacent migration edges, and publication rules.

-----

<a id="model-experience"></a>
## Model Experience

### Resumed conversation history

#### What the model sees

JSONL storage contributes no live prompt or schema. Loading restores stored surface history and preserves prior request headers for reconstruction; the new loop composes its current envelope. Recovery balances an assistant request without a durable call with `TOOL_NOT_STARTED`; a durable call without a result becomes `TOOL_OUTCOME_UNKNOWN`, which tells the model to retry only read-only or idempotent work and to verify possible side effects or ask the user. Embedded Assistant streams and log-only attempts do not duplicate messages.

#### Token effect

Zero live-request tokens. A resumed agent pays for retained history and its current envelope, plus the quoted repair result for each interrupted call.

#### KV Cache effect

JSONL storage does not mutate live request prefixes. A resumed loop can reuse provider cache only when its reconstructed history, current envelope, and model route match; crash-repair results append.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when this backend is a poor fit or needs special operational care. They are current package constraints, not a task backlog.

- **Format migration preserves the configured encoding and supports only the catalogued chain** — this build migrates supported historical generations to the current format; changing compression requires a separate root, and retained predecessors do not provide automatic fallback or downgrade support.
- **A wrong `compression` value is reported by discovery, not by a new write** — the backend runs no whole-root scan on first access: a complete listing rejects a Session directory holding the other encoding, a targeted access rejects the directory it reads, and a write validates only its own directory, so a Session created under a conflicting root surfaces at the next complete listing rather than at creation.
- **The flat-file storage layout does not load** — use a separate root or move pre-release artifacts into the project/session directory layout before loading.
- **Compressed files are not directly line-readable** — use the backend to load them, or select `compression: 'none'` before writing a fresh root when external line readers are required.
- **Backwards window paging needs a rebuildable sidecar** — the newest window stays index-free: it still reads the complete file bytes and scans every frame boundary, decompressing only the trailing frames. On a small or medium log, decompressing those trailing frames separately can make the newest window slower than one complete read, so a consumer may serve a small stored source from the complete read instead. The first `beforeSeq` page on a large log pays a one-time complete frame walk of the generation to build `<generation>.window-index.json`, synchronously in the reading process with no background or parallel prebuild; on the measured 161 MB log that first page costs about 0.68× one complete read, while every later page in the same process reuses the bounded in-process parse of that sidecar, and a missing, stale, corrupt, or inconsistent one repeats the rebuild. Seeded headers and historical generations keep the complete read path.
- **Nothing deletes session files** — logs accumulate under `root` until removed externally; the seam has no deletion API.
- **One live writer per session** — the write-handle claim excludes a second writer inside the owning backend instance, and a kernel lock (non-blocking `flock(2)` on `session.lock`; on Windows a named kernel semaphore derived from that path, with no filesystem footprint) excludes every other instance and process; the lock is taken at write-open of an existing artifact and, for a created session, only right before its first materializing write, so an unmaterialized session leaves no filesystem footprint. A crashed holder's lock dies with its process, so its session is writable again immediately, while a live-but-wedged holder blocks writers until its process exits (on POSIX, removing the lock file forfeits that exclusion; release itself never removes it). Advisory `flock` is unreliable on some network filesystems (NFSv3), and the Windows semaphore name is per login session.
- **Concurrent root disposal is not ordered** — Cordis can remove already-disposing consumers from its registry before the provider can join their cleanup. Dependency ordering here covers consumer unloads triggered by removing this provider.
- **POSIX materialization requires hard-link support** — first append uses `link()` so same-id races fail instead of overwriting a committed log; Windows uses write-through rename without replacement.
- **POSIX writes require the matching prebuilt system addon** — [`node-addon-system`](../../../native/system/README.md) supplies asynchronous flock without consumer-side compilation. A missing addon rejects write ownership; Windows retains its semaphore implementation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
