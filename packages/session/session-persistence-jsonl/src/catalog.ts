/**
 * Header catalog for the JSONL session store.
 *
 * Listing the store used to decode the first log frame of every physical
 * Session directory just to learn that Session's immutable header. The
 * catalog persists those headers beside the store, keyed by directory
 * segment, so a listing can trust an entry while its log's byte size and
 * modification time are unchanged and fall back to a header read otherwise.
 * Deleted directories are pruned on a full scan; a missing, unreadable, or
 * outdated catalog is rebuilt by that same fallback.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/catalog
 */

import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'

/** Catalog filename inside the configured session root. */
export const SESSION_CATALOG_FILE = '.session-catalog.json'

/** On-disk format version; a mismatch discards the catalog and rebuilds it. */
const SESSION_CATALOG_VERSION = 1

/** One Session's cached immutable header and the log identity it described. */
export interface SessionCatalogEntry {
  readonly header: SessionHeader
  readonly formatStatus: NonNullable<SessionPersistenceSnapshot['formatStatus']>
  readonly sizeBytes: number
  readonly mtimeMs: number
}

interface CatalogFile {
  readonly version: number
  readonly sessions: Record<string, SessionCatalogEntry>
  /** Compact list of subagent directory segments; avoids retaining full headers for tens of thousands of subagents. */
  readonly subagentSegments?: readonly string[]
}

/** A log's current identity as returned by `stat(path, { bigint: true })`. */
export interface SessionLogIdentity {
  readonly size: bigint
  readonly mtimeMs: bigint
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCatalogEntry(raw: unknown): raw is SessionCatalogEntry {
  if (!isRecord(raw)) return false
  if (!isRecord(raw.header) || typeof raw.header.id !== 'string') return false
  return typeof raw.sizeBytes === 'number'
    && typeof raw.mtimeMs === 'number'
    && (raw.formatStatus === 'current' || raw.formatStatus === 'migration-required')
}

function sameEntry(left: SessionCatalogEntry | undefined, right: SessionCatalogEntry): boolean {
  return left !== undefined
    && left.sizeBytes === right.sizeBytes
    && left.mtimeMs === right.mtimeMs
    && left.formatStatus === right.formatStatus
    && JSON.stringify(left.header) === JSON.stringify(right.header)
}

/**
 * Durable header cache owned by one persistence backend instance.
 *
 * Writes are serialized and published with a same-directory rename, so a
 * concurrent reader sees either the previous complete file or the new one.
 * A failed write keeps the in-memory entries and retries on the next flush.
 */
export class SessionCatalog {
  private entries = new Map<string, SessionCatalogEntry>()
  private readonly subagentSegmentSet = new Set<string>()
  private loaded = false
  private dirty = false
  private flushChain: Promise<void> = Promise.resolve()

  /**
   * @param root - the session root directory holding the catalog file.
   * @param warn - receives a catalog read/write failure description; catalog failures never fail a listing.
   */
  constructor(
    private readonly root: string,
    private readonly warn: (message: string) => void,
  ) {}

  /** Load the catalog once; a missing or invalid file leaves an empty cache that the next scan rebuilds. */
  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.root, SESSION_CATALOG_FILE), 'utf8'))
      if (!isRecord(parsed) || parsed.version !== SESSION_CATALOG_VERSION || !isRecord(parsed.sessions)) {
        this.dirty = true
        return
      }
      for (const [segment, entry] of Object.entries(parsed.sessions)) {
        if (!isCatalogEntry(entry)) continue
        if (entry.header.origin === 'subagent') {
          this.subagentSegmentSet.add(segment)
          // Compact legacy v1 entries that stored full subagent headers inside `sessions`.
          this.dirty = true
          continue
        }
        this.entries.set(segment, entry)
      }
      if (Array.isArray(parsed.subagentSegments)) {
        for (const segment of parsed.subagentSegments) {
          if (typeof segment === 'string' && !this.entries.has(segment)) this.subagentSegmentSet.add(segment)
        }
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.warn(`session catalog unreadable at ${join(this.root, SESSION_CATALOG_FILE)}: ${String(error)}`)
        this.dirty = true
      }
    }
  }

  /**
   * Read a cached entry only while the log identity it recorded still matches.
   * @param segment - encoded Session directory name.
   * @param identity - the log file's current size and modification time.
   * @returns the cached entry, or undefined when a header read is required.
   */
  lookup(segment: string, identity: SessionLogIdentity): SessionCatalogEntry | undefined {
    const entry = this.entries.get(segment)
    if (entry === undefined) return undefined
    if (entry.sizeBytes !== Number(identity.size) || entry.mtimeMs !== Number(identity.mtimeMs)) return undefined
    return entry
  }

  /**
   * Read the cached catalog entry for an ordinary segment without verifying its log identity.
   * @param segment - encoded Session directory name.
   * @returns the cached ordinary entry, or undefined when absent or subagent-only.
   */
  entryFor(segment: string): SessionCatalogEntry | undefined {
    return this.entries.get(segment)
  }

  /**
   * Record or refresh one entry.
   * @param segment - encoded Session directory name.
   * @param entry - the header and log identity just observed.
   */
  remember(segment: string, entry: SessionCatalogEntry): void {
    if (entry.header.origin === 'subagent') {
      const removedOrdinary = this.entries.delete(segment)
      if (!removedOrdinary && this.subagentSegmentSet.has(segment)) return
      this.subagentSegmentSet.add(segment)
      this.dirty = true
      return
    }
    const removedSubagent = this.subagentSegmentSet.delete(segment)
    if (!removedSubagent && sameEntry(this.entries.get(segment), entry)) return
    this.entries.set(segment, entry)
    this.dirty = true
  }

  /**
   * Refresh the log identity of one already-known entry without scheduling a
   * durable rewrite.
   *
   * A live Session's log grows continuously, so every listing observes a new
   * size and modification time for it. That identity is worth remembering in
   * process — the next scan then trusts the cached header again — but it is not
   * worth rewriting the complete catalog file on the read path: the durable
   * entry keeps describing the older log, and the next process re-reads at most
   * one header per Session whose log grew after the last write.
   * @param segment - encoded Session directory name.
   * @param entry - the header and log identity just observed.
   * @returns whether an entry with this exact header was refreshed; `false`
   *   means the caller must record it through {@link remember}.
   */
  refreshIdentity(segment: string, entry: SessionCatalogEntry): boolean {
    if (entry.header.origin === 'subagent') {
      return !this.entries.has(segment) && this.subagentSegmentSet.has(segment)
    }
    const current = this.entries.get(segment)
    if (current === undefined) return false
    if (current.formatStatus !== entry.formatStatus
      || JSON.stringify(current.header) !== JSON.stringify(entry.header)) return false
    if (current.sizeBytes !== entry.sizeBytes || current.mtimeMs !== entry.mtimeMs) {
      this.entries.set(segment, entry)
    }
    return true
  }

  /**
   * Whether this catalog holds changes that have not reached the medium yet.
   * @returns true when a later {@link flush} would write the catalog file.
   */
  get needsFlush(): boolean {
    return this.dirty
  }

  /**
   * Drop entries whose directory no longer exists.
   * @param segments - every Session directory segment the scan observed.
   */
  prune(segments: ReadonlySet<string>): void {
    let removed = false
    for (const segment of this.entries.keys()) {
      if (segments.has(segment)) continue
      this.entries.delete(segment)
      removed = true
    }
    for (const segment of this.subagentSegmentSet) {
      if (segments.has(segment)) continue
      this.subagentSegmentSet.delete(segment)
      removed = true
    }
    if (removed) this.dirty = true
  }

  /**
   * Encoded directory segments whose cached Session header has subagent origin.
   * @returns the segments a listing may skip before any file read.
   */
  subagentSegments(): ReadonlySet<string> {
    return this.subagentSegmentSet
  }

  /** Publish pending changes, coalescing concurrent flushes onto one write. */
  async flush(): Promise<void> {
    if (!this.dirty) return
    this.dirty = false
    this.flushChain = this.flushChain.then(async () => {
      const sessions: Record<string, SessionCatalogEntry> = {}
      for (const [segment, entry] of this.entries) sessions[segment] = entry
      const content: CatalogFile = {
        version: SESSION_CATALOG_VERSION,
        sessions,
        ...(this.subagentSegmentSet.size === 0 ? {} : { subagentSegments: [...this.subagentSegmentSet] }),
      }
      const target = join(this.root, SESSION_CATALOG_FILE)
      const temp = `${target}.tmp-${process.pid}`
      try {
        await writeFile(temp, `${JSON.stringify(content)}\n`, 'utf8')
        await rename(temp, target)
      } catch (error: unknown) {
        this.dirty = true
        /* v8 ignore next -- best-effort cleanup of temp file; rm with force only rejects on host permission faults */
        await rm(temp, { force: true }).catch(() => undefined)
        this.warn(`session catalog write failed at ${target}: ${String(error)}`)
      }
    })
    await this.flushChain
  }
}
