/**
 * SQLite storage backend for the storage hub: one database file hosts every
 * routed unit, document-per-row (`key TEXT` / `value TEXT` JSON). Registers
 * as backend `sqlite`; the disposer unregisters first, then closes the medium.
 * @module @deepseek-ai/dsh-storage-sqlite
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { DatabaseSync } from 'node:sqlite'
import { StorageError, UNIT_NAME_RE, storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import type { KvFacet, KvUnit, KvUnitDescriptor, StorageBackend } from '@deepseek-ai/dsh-storage'
import { openDatabase, recordTableName, type JournalMode } from './schema.ts'
import { SqliteKvUnit } from './unit.ts'
import { SqliteStorageWorkerClient } from './sqlite-worker-client.ts'

export { STORAGE_SQLITE_SCHEMA_VERSION, type JournalMode } from './schema.ts'

/** Cordis plugin name. */
export const name = 'storage-sqlite'
/** The backend registers on the storage hub. */
export const inject = ['storage']

/** Plugin configuration. */
export interface Config {
  /**
   * Filesystem path to the SQLite database file. The special value `:memory:`
   * opens an in-process database (tests). On filesystems with POSIX modes,
   * missing directories and databases are created owner-only; existing path
   * modes are preserved. Filesystem setup errors other than an existing
   * database fail the open. The backend does not protect confidentiality or
   * integrity when another principal can replace the database entry in its
   * parent directory.
   */
  path: string
  /**
   * SQLite `journal_mode` pragma. `wal` (the default) suits local disks; pick
   * a rollback-journal mode (`delete`/`truncate`/`persist`) on filesystems
   * where WAL's shared-memory files do not work (network mounts). See
   * {@link JournalMode}.
   */
  journalMode?: JournalMode
}

/** Schemastery validator for {@link Config}. */
export const Config: z<Config> = z.object({
  path: z.string().required(),
  journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
})

type BackendMedium =
  | { readonly kind: 'worker'; readonly worker: SqliteStorageWorkerClient }
  | { readonly kind: 'inline'; readonly db: DatabaseSync }

async function openMedium(path: string, journalMode: JournalMode): Promise<BackendMedium> {
  if (path !== ':memory:') {
    const worker = new SqliteStorageWorkerClient()
    try {
      await worker.open(path, journalMode)
      return { kind: 'worker', worker }
    } catch (error: unknown) {
      await worker.close()
      if (!(error instanceof Error && 'code' in error && error.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM')) {
        throw error
      }
    }
  }
  const db = await openDatabase(path, journalMode)
  return { kind: 'inline', db }
}

class WorkerSqliteKvUnit implements KvUnit {
  private readonly tableNames: ReadonlySet<string>
  private closed = false

  constructor(
    private readonly worker: SqliteStorageWorkerClient,
    private readonly descriptor: KvUnitDescriptor,
    private readonly onClose: () => void,
    private readonly ensureBackendUsable: () => void,
    private readonly onRollbackFailure: (error: StorageError) => StorageError,
  ) {
    this.tableNames = new Set(descriptor.tables)
  }

  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
    return this.runAsync(async () => {
      const loaded = await this.worker.loadAll(this.descriptor.name)
      const tables: Record<string, Record<string, unknown>> = {}
      for (const [tableName, entries] of loaded.tables) {
        const records: Record<string, unknown> = Object.create(null) as Record<string, unknown>
        for (const [key, value] of entries) {
          records[key] = value
        }
        tables[tableName] = records
      }
      return { tables, global: loaded.global }
    })
  }

  putRecord(table: string, key: string, value: unknown, serialized?: string): Promise<void> {
    return this.runAsync(async () => {
      this.assertTable(table)
      const text = serialized ?? JSON.stringify(value)
      await this.worker.putRecord(this.descriptor.name, table, key, text)
    })
  }

  deleteRecord(table: string, key: string): Promise<void> {
    return this.runAsync(async () => {
      this.assertTable(table)
      await this.worker.deleteRecord(this.descriptor.name, table, key)
    })
  }

  deleteRecords(table: string, keys: readonly string[]): Promise<void> {
    return this.runAsync(async () => {
      this.assertTable(table)
      if (keys.length === 0) return
      await this.worker.deleteRecords(this.descriptor.name, table, keys)
    })
  }

  setGlobal(value: unknown): Promise<void> {
    return this.runAsync(async () => {
      if (!this.descriptor.hasGlobal) {
        throw new Error(`kv unit '${this.descriptor.name}' declared no global slot`)
      }
      const text = JSON.stringify(value)
      await this.worker.setGlobal(this.descriptor.name, text)
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.onClose()
    try {
      await this.worker.closeUnit(this.descriptor.name)
    } catch (_alreadyClosed) {
      // Backend shutdown may close the worker before or alongside unit close.
    }
  }

  private async runAsync<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.ensureOpen()
      return await operation()
    } catch (error: unknown) {
      if (error instanceof StorageError && error.code === 'unknown-state') {
        throw this.onRollbackFailure(error)
      }
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new StorageError('closed', `kv unit '${this.descriptor.name}' is closed`)
    }
    this.ensureBackendUsable()
  }

  private assertTable(table: string): void {
    if (!this.tableNames.has(table)) {
      throw new Error(`kv unit '${this.descriptor.name}' declared no table '${table}'`)
    }
  }
}

/**
 * The SQLite {@link StorageBackend}. Owns one `DatabaseSync` connection and
 * the open-unit table; `kv.open` validates names, enforces the per-unit
 * version stamp in `units`, and ensures the unit's record tables. A failed
 * rollback makes all reads, writes, and opens reject the retained failure;
 * close the backend and recreate it before further use.
 */
export class SqliteStorageBackend implements StorageBackend {
  /** The key-value facet; the only shape this backend serves. */
  readonly kv: KvFacet = { open: descriptor => this.openUnit(descriptor) }

  private readonly ready: Promise<BackendMedium>
  /** Open (or still-opening) units by name; presence is the double-open guard. */
  private readonly units = new Map<string, Promise<KvUnit>>()
  private closing: Promise<void> | undefined
  private failure: StorageError | undefined

  /**
   * @param config - Validated plugin configuration.
   */
  constructor(config: Config) {
    this.ready = openMedium(config.path, (config as Required<Config>).journalMode)
    // Mark the rejection handled: every primitive re-awaits `ready`, so an
    // open failure still surfaces to each caller; this guard only prevents an
    // unhandled-rejection crash when the failure precedes the first use.
    this.ready.catch(() => {})
  }

  private openUnit(descriptor: KvUnitDescriptor): Promise<KvUnit> {
    if (this.closing !== undefined) {
      return Promise.reject(new StorageError('closed', 'sqlite storage backend is closed'))
    }
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (!UNIT_NAME_RE.test(descriptor.name)) {
      return Promise.reject(new Error(`kv unit name '${descriptor.name}' violates ${UNIT_NAME_RE}`))
    }
    for (const table of descriptor.tables) {
      if (!UNIT_NAME_RE.test(table)) {
        return Promise.reject(new Error(`kv table name '${table}' in unit '${descriptor.name}' violates ${UNIT_NAME_RE}`))
      }
    }
    if (this.units.has(descriptor.name)) {
      return Promise.reject(new Error(`kv unit '${descriptor.name}' is already open (double-open is a caller bug)`))
    }
    // Reserve the name synchronously so a concurrent second open of the same
    // name rejects instead of racing past the guard during the awaits below.
    const pending = this.materializeUnit(descriptor)
    this.units.set(descriptor.name, pending)
    pending.catch(() => this.units.delete(descriptor.name))
    return pending
  }

  private async materializeUnit(descriptor: KvUnitDescriptor): Promise<KvUnit> {
    const medium = await this.ready
    this.ensureUsable()
    if (medium.kind === 'worker') {
      try {
        await medium.worker.openUnit(descriptor)
      } catch (error: unknown) {
        if (error instanceof StorageError && error.code === 'unknown-state') {
          throw this.latchFailure(error)
        }
        throw error
      }
      this.ensureUsable()
      return new WorkerSqliteKvUnit(
        medium.worker,
        descriptor,
        () => { this.units.delete(descriptor.name) },
        () => { this.ensureUsable() },
        error => this.latchFailure(error),
      )
    }
    const db = medium.db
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
      // Both segments passed UNIT_NAME_RE, so the identifier is safe in DDL.
      db.exec(`
        CREATE TABLE IF NOT EXISTS "${recordTableName(descriptor.name, table)}" (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT
      `)
    }
    return new SqliteKvUnit(
      db,
      descriptor,
      row?.version ?? descriptor.version,
      () => { this.units.delete(descriptor.name) },
      () => { this.ensureUsable() },
      (error) => { this.latchFailure(error) },
    )
  }

  private latchFailure(error: StorageError): StorageError {
    this.failure ??= error
    return this.failure
  }

  private ensureUsable(): void {
    if (this.failure !== undefined) throw this.failure
  }

  /**
   * Close every open unit and release the database. Idempotent; concurrent
   * and repeated calls resolve once teardown finishes.
   * @returns resolution after the medium is released.
   */
  close(): Promise<void> {
    this.closing ??= this.doClose()
    return this.closing
  }

  private async doClose(): Promise<void> {
    let medium: BackendMedium
    try {
      medium = await this.ready
    } catch {
      // The medium never opened; that failure already rejected the opener and
      // every unit call, so there is nothing left to release here.
      return
    }
    for (const pending of [...this.units.values()]) {
      const unit = await pending.catch(() => undefined)
      await unit?.close()
    }
    if (medium.kind === 'worker') await medium.worker.close()
    else medium.db.close()
  }
}

/**
 * Register the SQLite backend as `sqlite` on the storage hub. The disposer
 * unregisters the name first, then closes the backend.
 * @param ctx - Plugin context (must inject `storage`).
 * @param config - Validated plugin configuration.
 */
export function apply(ctx: Context, config: Config) {
  const backend = new SqliteStorageBackend(config)
  ctx.effect(() => {
    const dispose = ctx.storage.backend.register('sqlite', backend)
    return async () => {
      dispose()
      await backend.close()
    }
  }, 'storage-sqlite.registerBackend')
  ctx.provide(storageBackendServiceKey('sqlite'), backend)
}
