/**
 * SQLite FTS5 index operations executed inside the dedicated SQLite Worker thread
 * so synchronous `node:sqlite` indexing transactions and FTS5 `MATCH` queries never
 * block the Host event loop.
 * @module @deepseek-ai/dsh-session-query-sqlite/sqlite-worker-ops
 */

import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { SessionEventSearchDocument } from '@deepseek-ai/dsh-session-query'
import { sanitizeFtsText } from './query.ts'
import { openSearchDatabase, type JournalMode } from './schema.ts'

function asString(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asNullableString(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function asNullableNumber(value: SQLOutputValue | undefined): number | null {
  if (value === null || value === undefined) return null
  return typeof value === 'number' ? value : Number(value)
}

function toPersistedRow(row: Record<string, SQLOutputValue>): WorkerPersistedRow {
  return {
    id: asString(row.id),
    revision: asString(row.revision),
    generation: asNumber(row.generation),
  }
}

function toLiveRow(row: Record<string, SQLOutputValue>): WorkerLiveRow {
  return {
    id: asString(row.id),
    fingerprint: asString(row.fingerprint),
    persisted: asNumber(row.persisted),
    generation: asNumber(row.generation),
  }
}

function toHeaderRow(row: Record<string, SQLOutputValue>): WorkerSessionHeaderRow {
  return {
    session_id: asString(row.session_id),
    version: asNumber(row.version),
    created_at: asNumber(row.created_at),
    cwd: asNullableString(row.cwd),
    parent_session: asNullableString(row.parent_session),
    seed_length: asNullableNumber(row.seed_length),
    delegation_depth: asNullableNumber(row.delegation_depth),
    agent_preset: asNullableString(row.agent_preset),
  }
}

function toSearchRow(row: Record<string, SQLOutputValue>): WorkerSearchRow {
  return {
    ...toHeaderRow(row),
    live: asNumber(row.live),
    persisted: asNumber(row.persisted),
    seq: asNumber(row.seq),
    type: asString(row.type),
    time: asNumber(row.time),
    surface: asString(row.surface),
    marked_text: asString(row.marked_text),
    match_count: asNumber(row.match_count),
    document_length: asNumber(row.document_length),
  }
}

/** Persisted session index metadata row. */
export interface WorkerPersistedRow {
  readonly id: string
  readonly revision: string
  readonly generation: number
}

/** Live session index metadata row. */
export interface WorkerLiveRow {
  readonly id: string
  readonly fingerprint: string
  readonly persisted: number
  readonly generation: number
}

/** Session header columns returned from SQLite queries. */
export interface WorkerSessionHeaderRow {
  readonly session_id: string
  readonly version: number
  readonly created_at: number
  readonly cwd: string | null
  readonly parent_session: string | null
  readonly seed_length: number | null
  readonly delegation_depth: number | null
  readonly agent_preset: string | null
}

/** Ranked search hit row returned from FTS5 queries. */
export interface WorkerSearchRow extends WorkerSessionHeaderRow {
  readonly live: number
  readonly persisted: number
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly surface: string
  readonly marked_text: string
  readonly match_count: number
  readonly document_length: number
}

/** Serialized header binding tuple matching the session table columns. */
export type HeaderBindingTuple = readonly [
  string,
  number,
  number,
  string | null,
  string | null,
  number | null,
  number | null,
  string | null,
]

/** Serialized persisted-session replacement payload for the worker transaction. */
export interface WorkerPersistedReplacement {
  readonly id: string
  readonly headerBindings: HeaderBindingTuple
  readonly revision: string
  readonly generation: number
  readonly documents: readonly SessionEventSearchDocument[]
}

/** Serialized live-session update payload for the worker transaction. */
export type WorkerLiveWrite =
  | {
    readonly kind: 'replace'
    readonly id: string
    readonly headerBindings: HeaderBindingTuple
    readonly fingerprint: string
    readonly persisted: boolean
    readonly generation: number
    readonly documents: readonly SessionEventSearchDocument[]
  }
  | {
    readonly kind: 'append'
    readonly id: string
    readonly fingerprint: string
    readonly persisted: boolean
    readonly generation: number
    readonly documents: readonly SessionEventSearchDocument[]
  }
  | {
    readonly kind: 'metadata'
    readonly id: string
    readonly fingerprint: string
    readonly persisted: boolean
    readonly generation: number
  }

/** Complete atomic reconciliation write batch sent to the SQLite worker. */
export interface WorkerReconcileBatch {
  readonly persistentDeletes: readonly string[]
  readonly persistentChanges: readonly WorkerPersistedReplacement[]
  readonly updateMainGeneration?: number | undefined
  readonly liveDeletes: readonly string[]
  readonly liveWrites: readonly WorkerLiveWrite[]
}

/** Target session lookup result returned from the SQLite worker. */
export interface WorkerTargetObservation {
  readonly source: 'live' | 'persisted'
  readonly row: WorkerSessionHeaderRow
  readonly generation: number
}

/** State snapshot returned before each reconciliation pass. */
export interface WorkerIndexState {
  readonly persistedRows: readonly WorkerPersistedRow[]
  readonly liveRows: readonly WorkerLiveRow[]
  readonly mainGeneration: number
}

/** Owns one `DatabaseSync` handle inside the SQLite worker thread. */
export class SqliteIndexHandle {
  private db: DatabaseSync | undefined

  /**
   * Open and initialize the SQLite FTS5 search database.
   * @param path - database path or `:memory:`.
   * @param journalMode - SQLite journal mode.
   * @returns initial persisted global generation counter.
   */
  async open(path: string, journalMode: JournalMode): Promise<{ readonly globalGeneration: number }> {
    this.db = await openSearchDatabase(path, journalMode)
    const state = this.db.prepare(
      'SELECT global_generation FROM search_state WHERE singleton = 1',
    ).get() as { global_generation: number }
    return { globalGeneration: state.global_generation }
  }

  /**
   * Read the current persisted/live session inventories and main generation.
   * @returns persisted/live metadata inventories and main generation counter.
   */
  readIndexState(): WorkerIndexState {
    const db = this.requireDb()
    const persistedRows = db.prepare(
      'SELECT id, revision, generation FROM persisted_sessions',
    ).all().map(toPersistedRow)
    const liveRows = db.prepare(
      'SELECT id, fingerprint, persisted, generation FROM temp.live_sessions',
    ).all().map(toLiveRow)
    const state = db.prepare(
      'SELECT global_generation FROM search_state WHERE singleton = 1',
    ).get() as { global_generation: number }
    return { persistedRows, liveRows, mainGeneration: state.global_generation }
  }

  /**
   * Apply all persisted and live index mutations in one `BEGIN IMMEDIATE`
   * transaction, rolling back on any SQLite failure.
   * @param batch - pre-extracted session and document writes.
   */
  commitReconcile(batch: WorkerReconcileBatch): void {
    const db = this.requireDb()
    let began = false
    try {
      db.exec('BEGIN IMMEDIATE')
      began = true
      for (const id of batch.persistentDeletes) this.deleteSession(db, 'persisted', id)
      for (const entry of batch.persistentChanges) this.replacePersistedSession(db, entry)
      if (batch.updateMainGeneration !== undefined) {
        db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1')
          .run(batch.updateMainGeneration)
      }
      for (const id of batch.liveDeletes) this.deleteSession(db, 'live', id)
      for (const write of batch.liveWrites) {
        if (write.kind === 'append') {
          this.updateLiveSession(db, write.id, write.fingerprint, write.persisted, write.generation)
          this.insertLiveDocuments(db, write.documents)
        } else if (write.kind === 'metadata') {
          this.updateLiveSession(db, write.id, write.fingerprint, write.persisted, write.generation)
        } else {
          this.replaceLiveSession(db, write)
        }
      }
      db.exec('COMMIT')
    } catch (error: unknown) {
      if (began) {
        try {
          db.exec('ROLLBACK')
        } catch (_rollbackFailed) {
          // The original SQLite failure remains the actionable cause.
        }
      }
      throw error
    }
  }

  /**
   * Execute one parameterized FTS5 `MATCH` query on the worker connection.
   * @param sql - prepared SQL query string.
   * @param bindings - positional parameter bindings.
   * @returns matching search rows.
   */
  query(sql: string, bindings: readonly SQLInputValue[]): WorkerSearchRow[] {
    return this.requireDb().prepare(sql).all(...bindings).map(toSearchRow)
  }

  /**
   * Look up the authoritative header and generation for one target session.
   * @param sessionId - target session id.
   * @param hasPersistence - whether persisted sessions are currently visible.
   * @returns target observation, or undefined when absent.
   */
  targetObservation(sessionId: string, hasPersistence: boolean): WorkerTargetObservation | undefined {
    const db = this.requireDb()
    const live = db.prepare(
      `SELECT
        id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, generation
      FROM temp.live_sessions
      WHERE id = ?`,
    ).get(sessionId)
    if (live !== undefined) {
      return { source: 'live', row: toHeaderRow(live), generation: asNumber(live.generation) }
    }
    if (hasPersistence) {
      const persisted = db.prepare(
        `SELECT
          id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, generation
        FROM persisted_sessions
        WHERE id = ?`,
      ).get(sessionId)
      if (persisted !== undefined) {
        return { source: 'persisted', row: toHeaderRow(persisted), generation: asNumber(persisted.generation) }
      }
    }
    return undefined
  }

  /** Close the underlying `DatabaseSync` handle. */
  close(): void {
    this.db?.close()
    this.db = undefined
  }

  private requireDb(): DatabaseSync {
    if (this.db === undefined) throw new Error('session-search SQLite index is closed')
    return this.db
  }

  private deleteSession(db: DatabaseSync, source: 'persisted' | 'live', id: string): void {
    if (source === 'persisted') {
      db.prepare('DELETE FROM persisted_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM persisted_sessions WHERE id = ?').run(id)
    } else {
      db.prepare('DELETE FROM temp.live_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM temp.live_sessions WHERE id = ?').run(id)
    }
  }

  private replacePersistedSession(db: DatabaseSync, entry: WorkerPersistedReplacement): void {
    this.deleteSession(db, 'persisted', entry.id)
    db.prepare(`
      INSERT INTO persisted_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, revision, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...entry.headerBindings, entry.revision, entry.generation)
    const insert = db.prepare(`
      INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const document of entry.documents) {
      const text = sanitizeFtsText(document.text)
      insert.run(
        text,
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
    }
  }

  private replaceLiveSession(
    db: DatabaseSync,
    write: Extract<WorkerLiveWrite, { kind: 'replace' }>,
  ): void {
    this.deleteSession(db, 'live', write.id)
    db.prepare(`
      INSERT INTO temp.live_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, fingerprint, persisted, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...write.headerBindings, write.fingerprint, write.persisted ? 1 : 0, write.generation)
    this.insertLiveDocuments(db, write.documents)
  }

  private updateLiveSession(
    db: DatabaseSync,
    id: string,
    fingerprint: string,
    persisted: boolean,
    generation: number,
  ): void {
    db.prepare(`
      UPDATE temp.live_sessions
      SET fingerprint = ?, persisted = ?, generation = ?
      WHERE id = ?
    `).run(fingerprint, persisted ? 1 : 0, generation, id)
  }

  private insertLiveDocuments(db: DatabaseSync, documents: readonly SessionEventSearchDocument[]): void {
    const insert = db.prepare(`
      INSERT INTO temp.live_docs (text, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const document of documents) {
      const text = sanitizeFtsText(document.text)
      insert.run(
        text,
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
    }
  }
}
