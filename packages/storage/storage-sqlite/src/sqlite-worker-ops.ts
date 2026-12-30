/**
 * SQLite KV storage operations executed inside the dedicated SQLite Worker
 * thread so synchronous `node:sqlite` I/O, `BEGIN IMMEDIATE` transactions, and
 * `JSON.parse` never block the Host event loop.
 * @module @deepseek-ai/dsh-storage-sqlite/sqlite-worker-ops
 */

import type { DatabaseSync } from 'node:sqlite'
import { StorageError } from '@deepseek-ai/dsh-storage'
import type { KvUnitDescriptor, StorageErrorCode } from '@deepseek-ai/dsh-storage'
import { openDatabase, recordTableName, type JournalMode } from './schema.ts'
import { SqliteKvUnit } from './unit.ts'

/** Structured error payload crossing the worker `MessagePort`. */
export type SerializedWorkerError =
  | {
    readonly kind: 'storage'
    readonly code: StorageErrorCode
    readonly message: string
    readonly cause?: SerializedWorkerError | undefined
  }
  | {
    readonly kind: 'aggregate'
    readonly message: string
    readonly errors: readonly SerializedWorkerError[]
    readonly cause?: SerializedWorkerError | undefined
  }
  | {
    readonly kind: 'error'
    readonly name: string
    readonly message: string
    readonly code?: string | undefined
    readonly errcode?: number | undefined
    readonly errstr?: string | undefined
    readonly cause?: SerializedWorkerError | undefined
  }

/**
 * Table entries serialized as `[tableName, [key, value][]][]` so structured
 * cloning preserves prototype-polluting keys such as `__proto__`.
 */
export type WorkerTableEntries = readonly (readonly [string, readonly (readonly [string, unknown])[]])[]

/** Loaded unit snapshot returned by the SQLite storage worker. */
export interface WorkerLoadAllResult {
  readonly tables: WorkerTableEntries
  readonly global: unknown
}

interface ExtendedError extends Error {
  code?: string
  errcode?: number
  errstr?: string
}

/**
 * Serialize an error thrown inside the SQLite worker while retaining
 * `StorageError`, `AggregateError`, SQLite `errcode`, and filesystem `code`.
 * @param error - thrown value inside the worker.
 * @returns structured error payload suitable for `postMessage`.
 */
export function serializeWorkerError(error: unknown): SerializedWorkerError {
  if (error instanceof StorageError) {
    return {
      kind: 'storage',
      code: error.code,
      message: error.message,
      ...(error.cause !== undefined ? { cause: serializeWorkerError(error.cause) } : {}),
    }
  }
  if (error instanceof AggregateError) {
    return {
      kind: 'aggregate',
      message: error.message,
      errors: error.errors.map(item => serializeWorkerError(item)),
      ...(error.cause !== undefined ? { cause: serializeWorkerError(error.cause) } : {}),
    }
  }
  if (error instanceof Error) {
    const record = error as ExtendedError
    return {
      kind: 'error',
      name: error.name,
      message: error.message,
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      ...(typeof record.errcode === 'number' ? { errcode: record.errcode } : {}),
      ...(typeof record.errstr === 'string' ? { errstr: record.errstr } : {}),
      ...(error.cause !== undefined ? { cause: serializeWorkerError(error.cause) } : {}),
    }
  }
  return {
    kind: 'error',
    name: 'Error',
    message: String(error),
  }
}

/**
 * Reconstruct an Error instance from a {@link SerializedWorkerError}.
 * @param payload - structured error received from the worker.
 * @returns reconstructed `StorageError`, `AggregateError`, or `Error`.
 */
export function deserializeWorkerError(payload: SerializedWorkerError): Error {
  const cause = payload.cause !== undefined ? deserializeWorkerError(payload.cause) : undefined
  const options = cause !== undefined ? { cause } : undefined
  if (payload.kind === 'storage') {
    return new StorageError(payload.code, payload.message, options)
  }
  if (payload.kind === 'aggregate') {
    return new AggregateError(
      payload.errors.map(item => deserializeWorkerError(item)),
      payload.message,
      options,
    )
  }
  const err: ExtendedError = new Error(payload.message, options)
  err.name = payload.name
  if (payload.code !== undefined) err.code = payload.code
  if (payload.errcode !== undefined) err.errcode = payload.errcode
  if (payload.errstr !== undefined) err.errstr = payload.errstr
  return err
}

/** Owns one `DatabaseSync` handle and its open units inside the SQLite worker thread. */
export class SqliteStorageHandle {
  private db: DatabaseSync | undefined
  private readonly units = new Map<string, SqliteKvUnit>()
  private failure: StorageError | undefined

  /**
   * Open and configure the SQLite storage database.
   * @param path - filesystem database path or `:memory:`.
   * @param journalMode - SQLite journal mode.
   */
  async open(path: string, journalMode: JournalMode): Promise<void> {
    this.db = await openDatabase(path, journalMode)
  }

  /**
   * Validate the unit version stamp, create its STRICT record tables, and
   * prepare its statements inside the worker.
   * @param descriptor - validated KV unit descriptor.
   */
  openUnit(descriptor: KvUnitDescriptor): void {
    const db = this.requireDb()
    this.ensureUsable()
    const row = db.prepare('SELECT version FROM units WHERE name = ?').get(descriptor.name) as
      | { version: number }
      | undefined
    if (row === undefined) {
      db.prepare('INSERT INTO units (name, version) VALUES (?, ?)').run(descriptor.name, descriptor.version)
    } else if (row.version !== descriptor.version && !descriptor.compatibleVersions?.includes(row.version)) {
      throw new StorageError(
        'version-mismatch',
        `kv unit '${descriptor.name}' is stamped version ${row.version} on the medium, incompatible with descriptor version ${descriptor.version}`,
      )
    }
    for (const table of descriptor.tables) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS "${recordTableName(descriptor.name, table)}" (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT
      `)
    }
    const unit = new SqliteKvUnit(
      db,
      descriptor,
      row?.version ?? descriptor.version,
      () => { this.units.delete(descriptor.name) },
      () => { this.ensureUsable() },
      (error) => { this.failure = error },
    )
    this.units.set(descriptor.name, unit)
  }

  /**
   * Load and JSON-parse every table and global slot of one open unit.
   * @param unitName - opened unit name.
   * @returns tuple-encoded tables and global value.
   */
  async loadAll(unitName: string): Promise<WorkerLoadAllResult> {
    const loaded = await this.requireUnit(unitName).loadAll()
    const tables: Array<readonly [string, Array<readonly [string, unknown]>]> = []
    for (const [tableName, records] of Object.entries(loaded.tables)) {
      tables.push([tableName, Object.entries(records)])
    }
    return { tables, global: loaded.global }
  }

  /**
   * Insert or replace one pre-serialized record row.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param key - record key.
   * @param serialized - JSON-serialized record payload.
   */
  putRecord(unitName: string, table: string, key: string, serialized: string): Promise<void> {
    return this.requireUnit(unitName).putRecord(table, key, undefined, serialized)
  }

  /**
   * Delete one record row by key.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param key - record key.
   */
  deleteRecord(unitName: string, table: string, key: string): Promise<void> {
    return this.requireUnit(unitName).deleteRecord(table, key)
  }

  /**
   * Delete a batch of keys inside one `BEGIN IMMEDIATE` transaction.
   * @param unitName - opened unit name.
   * @param table - declared table name.
   * @param keys - keys to delete.
   */
  deleteRecords(unitName: string, table: string, keys: readonly string[]): Promise<void> {
    return this.requireUnit(unitName).deleteRecords(table, keys)
  }

  /**
   * Upsert one pre-serialized unit global slot.
   * @param unitName - opened unit name.
   * @param serialized - JSON-serialized global payload.
   */
  setGlobal(unitName: string, serialized: string): Promise<void> {
    return this.requireUnit(unitName).setGlobal(undefined, serialized)
  }

  /**
   * Close one open unit handle inside the worker.
   * @param unitName - unit name to close.
   */
  async closeUnit(unitName: string): Promise<void> {
    const unit = this.units.get(unitName)
    if (unit !== undefined) await unit.close()
  }

  /** Close every remaining unit and release the SQLite connection. */
  async close(): Promise<void> {
    for (const unit of [...this.units.values()]) {
      await unit.close()
    }
    this.units.clear()
    this.db?.close()
    this.db = undefined
  }

  private ensureUsable(): void {
    if (this.failure !== undefined) throw this.failure
  }

  private requireDb(): DatabaseSync {
    if (this.db === undefined) throw new StorageError('closed', 'sqlite storage backend is closed')
    return this.db
  }

  private requireUnit(unitName: string): SqliteKvUnit {
    this.ensureUsable()
    const unit = this.units.get(unitName)
    if (unit === undefined) throw new StorageError('closed', `kv unit '${unitName}' is closed`)
    return unit
  }
}
