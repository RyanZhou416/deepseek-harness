---
description: "The persisted session-projection cache for deployments and maintainers choosing, configuring, or debugging durable checkpoints, zero-I/O list reads, and accelerated cold projection folds."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-projection-cache

English | [中文](README.zh.md)

## Summary

This package keeps durable per-session projection checkpoints so history lists, statistics, and goal snapshots can read cached values without loading each session log. Cold projection folds can resume after the checkpointed prefix, reducing restart work. The session log remains authoritative: a crash can leave a checkpoint stale, but never ahead of committed events, and incompatible records are ignored or backed up. Choose it for restarted sessions with frequent projection reads; skip it when projections are live-only or extra storage writes and unbounded checkpoint retention outweigh the saved work.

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

Mount this package beside the projection registry and the storage stack when clients should list projection values for cold sessions without loading their logs. Without it, consumers must obtain the log before they can reconstruct cold projection values.

### When to choose it

Choose it when a deployment restarts sessions and needs durable projection values for history lists, statistics, or goal snapshots. Skip it when projections serve only live sessions, or when the extra storage writes cost more than the saved projection work.

### Minimal configuration

Both throttle fields are required — flush cadence is a deployment choice with no universally correct value:

The cache opens its domain through the storage stack, so base mounts `storage`, `storage-json` (root `dshHomePath('storages')`), and `storage-domain` (`backend: json`) before it:

```yaml
- id: session-projection-cache
  name: '@deepseek-ai/dsh-session-projection-cache'
  config:
    writeEveryEvents: 200
    writeIntervalMs: 5000
```

| Field | Default | Meaning |
|---|---|---|
| `writeEveryEvents` | required | Committed events per session that force a durable checkpoint write between mandatory points |
| `writeIntervalMs` | required | Longest time a dirty checkpoint may stay unwritten between mandatory points |
| `maxRetainedBytes` | `268435456` (256 MiB) | Total serialized checkpoint bytes kept resident; records load on demand and stay resident in least-recently-used order until this budget needs the space. The background retention pass also bounds the medium with it: the newest records stay complete and every older one keeps only its listing hint rows (`title`, `sessionListMetadata`, plus small `subagentCatalog` rows up to 512 bytes) or is deleted when it has none |
| `compactionBatchSize` | `16` | Records the background retention pass reads between event-loop yields; each record is one medium read plus one schema validation |
| `compactionStartDelayMs` | `10000` | Delay after init before the retention pass starts, so startup requests are served first |

The plugin injects `storageDomain`, `sessionProjections`, and `sessions`. The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-session-projection-cache) is the exhaustive source for every accepted field and its JSDoc.

### How checkpoints are written

Three mandatory points always write: session creation persists the seed-derived cut, `turn/end` persists the value that listing reads want, and session disposal persists the final live cut. Between them, the configured count and interval throttles write as events accumulate. Every write atomically replaces the session's complete record through the domain write chain; a failure logs a warning and keeps the cache stale, and the next write self-heals.

### Bounding retained bytes

The domain opens the cache for on-demand record reads: the open costs a key index, not the corpus, and a record is read (and validated against the record schema) only when a listing, fold, or resume needs it. Loaded records stay resident in least-recently-used order until `maxRetainedBytes` needs the space, so a long history never costs heap for records nothing uses; releasing a record only costs the next read of it, and the medium keeps every value.

The background retention pass bounds the medium too. It starts `compactionStartDelayMs` after init, streams every stored record without retaining it (one asynchronous medium read and one schema validation per record), and yields to the event loop every `compactionBatchSize` records, so it never blocks request handling. Records rank by their highest checkpoint `seq` — a Session that committed further has a newer row — and the newest stay complete until the budget is reached. Every remaining record is replaced by a lightweight record that keeps its identity and only the listing hint rows `title` and `sessionListMetadata` plus small `subagentCatalog` rows (up to 512 serialized bytes, such as empty leaf subagents), so listing and subagent tree discovery still work without opening cold logs; a record with none of those rows is deleted. A retained record keeps every row, so cached reads and `readWindow`'s complete-checkpoint gate are exactly as before, and a lightweight record is deliberately incomplete, so that gate still falls back to the exact observation for it. A dropped fold row is only a lost fold shortcut, never a lost value. The newest record always survives even when it alone exceeds the budget. A record the cache wrote while the pass runs is skipped, so a fresh checkpoint is never replaced by an older cut; a failed maintenance write warns and ends the pass for the next start to retry, and a closed domain ends it.

### Reading cached values

`cachedSnapshot(meta, keys?)` is the read-only face: it synchronously serves client values from the storage domain's bounded resident set, reading the one record it needs from the medium on demand when the resident set released it. `cachedSnapshotAsync(meta, keys?)` serves the same view for a pass over the whole corpus: a record the resident set does not hold is read asynchronously and not retained. It accepts a record whose lifecycle identity (`formatVersion`, `createdAt`, `cwd`, `isSeeded`) matches the header and serves its version- and schema-matching keys as one block whose `asOfSeq` is the lowest watermark among the served rows. That watermark is the stored record's own: a header witnesses no inherited cut and cannot vouch that the row sequence is comparable with the log a consumer later opens, so the Session list labels the block `cached` and the client lets every value the connected Session later produces supersede it. A row can also be frozen where its projection unit was released before the write, so its watermark may trail the log by more than the last checkpoint interval. Within one format generation the cut is fixed at fork time and distinguishes no lifecycle the other fields do not, and a viewed value never seeds a fold, so seeded (forked) sessions are served exactly like unseeded ones. `cachedPredecessorTitle(meta)` is the narrower listing-only exception across a Session-format edge: a structurally admitted predecessor record whose lifecycle matches may expose only a current-version-compatible `title` row, because title text is invariant across the adjacent edges. All other predecessor rows remain unavailable. `coldSnapshot(meta, inheritedEventCount, events)` is a fold face: it accepts the exact cut with a complete ordered log, skips the checkpointed prefix while folding, and refreshes the record without reading persistence itself while preserving existing `$resume` and `$ext:*` rows whose watermark does not lead the observed log end.

### What the cache guarantees

An optional third `excludeKeys` argument to `cachedSnapshot` skips unwanted rows before the registry validates their state or constructs their wire values. Exclusion takes precedence over selected keys, affects only that read, and leaves the full stored checkpoint available for explicit reads and hydration. The returned watermark still covers only the served rows.

The log leads and the cache follows: a live checkpoint flushes the session's buffered events durably before the cache row lands, so a crash can leave the cache behind the log but never ahead of it. Reads and writes share the storage domain's coherent in-memory state; the per-unit write chain mutates memory only after durability. Each version-stamped record must match the live unit schema and the lifecycle identity (`formatVersion`, `createdAt`, `cwd`, `isSeeded`); the fold faces (`hydratePrepared`, `coldSnapshot`, and checkpoint writes) also require the exact `inheritedEventCount`, so a row folded from another Session format generation or fork cut cannot seed the caller. The JSON backend stores each record as compact JSON at `<root>/session_projcache/sessions/<id>.json` in an owner-only directory tree. Domain read validation preserves every own JSON key in checkpoint values, including `__proto__` and `constructor` inside opaque metadata. It rejects values that cannot survive a lossless JSON round trip, using the same rules as checkpoint writes. Each projection then validates its hydration state with its own `stateSchema`; fields carrying opaque JSON need a validator that preserves their keys.

A live checkpoint write also stores the Session's `resumeState()` under the reserved `$resume` row at the same cut. Before persisting it, the write audits that state against the events it covers: a surface event at or below the cut must be one of the state's nodes or be shadowed by a replacement, and a state that contradicts the log is left out (the record keeps its other rows), so the next resume reads the complete log instead of trusting it. `windowResume(id)` validates that row and returns it with the lowest sequence a window restore must load, bounded by the unit rows' restore anchor; `hydratePrepared(session, events, baseSeq)` folds such a window from the stored rows. A record without a usable `$resume` row, including one the retention pass reduced to listing hints, plans no window restore.

Upgrades never block startup or expose an unproven fold. Records stamped with a version in the spec's `compatibleVersions` remain structurally readable for a current checkpoint rewrite, but a missing or older `formatVersion` never matches a current Session and therefore cannot seed hydration. A lifecycle-matching predecessor title remains available only through the listing hint above because title text is invariant across the adjacent Session-format edges and its row still passes the current projection `stateVersion` and schema. Once the format matches, absent lineage fields decode as the unseeded lineage — exact for unseeded sessions, while a seeded caller fails the identity match and refolds cold. A stored record that still fails schema validation is moved aside as `<id>.json.bak.<stamp>` under the domain's `invalidRecords: 'backup-and-skip'` policy, logged with its cause, and rebuilt by the next checkpoint.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the cache's durability and storage ownership; the observable behavior is covered in [Use this package](#use-this-package).

### Design concept

The cache is a fold shortcut over the projection registry's checkpoint face, stored in a `per-record` domain data table. It commits to six consequences: reads never bypass the domain write chain; every background write is fail-soft; a `ver` mismatch discards rather than migrates a row; a record must pass the live unit's `stateSchema`; writes replace one complete session record through the lossless-JSON boundary; and the log leads, the cache follows.

### Read and write ownership

The cache stores one version-stamped document per session in the `session_projcache` domain. It does not depend on a session-persistence backend, call `locate`, or inspect per-session directories. A malformed or stale record reads as absent, and consumers that require a cold value own any log refold.

Live writes validate and transfer the registry's already-detached checkpoint rows without making a second deep copy. The cut is still captured before awaiting log durability, so later live-state changes cannot alter the pending checkpoint. Cold-fold write-back keeps its own detached JSON snapshot because restored state can also appear in the returned view. Both paths enforce the same lossless-JSON rules and publish through the unchanged durable domain write chain.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `SessionProjectionCache` service, write-behind listeners, cache reads |
| [`src/spec.ts`](src/spec.ts) | The `session_projcache` domain spec and record identity types |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the cache to the registry it checkpoints and the storage domain that holds its records.

- [Session projections subsystem](../../../docs/subsystems/session-projection.md) — the projection unit contract and drive semantics this cache checkpoints.
- [Session projection registry](../session-projection/README.md) — the `ctx.sessionProjections` service whose checkpoints this cache persists.
- [Storage subsystem](../../../docs/subsystems/storage.md) — the domain routing and backend behavior that store cache records.
- [Session package map](../README.md) — adjacent persistence, title, and telemetry packages.
- [Session-projection RFC](../../../.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md) — the persisted projection cache design rationale.

-----

<a id="model-experience"></a>
## Model Experience

None, as the persisted cache accelerates host-side reads of projection state and registers nothing model-facing.

#### KV Cache effect

None; the cache never assembles or sends provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define where the cache needs operational care. They are current package constraints, not a task backlog.

- **No age-based eviction** — records outside the resident-byte budget are released from memory and re-read on demand, and the background pass reduces older stored records to their listing hint rows (or deletes them when they have none), but the cache never expires a record by age alone and the pass does not re-run while the process runs; a deployment that grows past `maxRetainedBytes` during one process lifetime keeps that growth (aside from resident eviction) until the next start.
- **Interval throttle is per-session coarse** — the timer arms at the first dirty event after a clean write; a steady sub-threshold trickle writes once per interval, not a sliding window.
- **No cache-side cold refold** — the cache serves and refreshes its rows but never reads the session log (it does not depend on the persistence layer); a consumer that needs a guaranteed cold snapshot refolds from the log itself.
- **Every schema or domain-version change must prove its upgrade story** — a change to the stored record schema or the domain version lands in the same PR with an archived fixture of the previously shipped on-disk format under `tests/fixtures/` and test cases in `tests/fixtures.spec.ts` proving the chosen disposition: read-compat recovery (`compatibleVersions`), current-version rewrite, or backup-and-skip salvage. A bump whose old records are simply discarded still proves that the discard neither causes startup to fail nor poisons the tree.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
