import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StorageError } from '@deepseek-ai/dsh-storage'
import type { KvUnitDescriptor } from '@deepseek-ai/dsh-storage'
import { Config, SqliteStorageBackend } from '../src/index.ts'
import { SqliteStorageWorkerClient } from '../src/sqlite-worker-client.ts'
import { deserializeWorkerError, serializeWorkerError } from '../src/sqlite-worker-ops.ts'

const DESCRIPTOR: KvUnitDescriptor = {
  name: 'worker_unit',
  version: 1,
  tables: ['records'],
  hasGlobal: true,
}

describe('SqliteStorageBackend off-main-thread Worker', () => {
  let dir: string
  const backends: SqliteStorageBackend[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-storage-sqlite-worker-'))
  })

  afterEach(async () => {
    for (const backend of backends.splice(0)) await backend.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('runs file-backed KV writes, batch deletes, and JSON.parse reads inside the dedicated worker', async () => {
    const path = join(dir, 'storage.db')
    const backend = new SqliteStorageBackend(new Config({ path }))
    backends.push(backend)
    const unit = await backend.kv.open(DESCRIPTOR)

    for (let i = 0; i < 60; i += 1) {
      await unit.putRecord('records', `k-${String(i)}`, { index: i, payload: 'data-'.repeat(20) })
    }
    await unit.putRecord('records', '__proto__', { ownProp: true })
    await unit.setGlobal({ count: 61 })

    const loaded = await unit.loadAll()
    const records = loaded.tables['records']!
    expect(Object.keys(records)).toHaveLength(61)
    expect(Object.hasOwn(records, '__proto__')).toBe(true)
    expect(records['__proto__']).toEqual({ ownProp: true })
    expect(loaded.global).toEqual({ count: 61 })

    await unit.deleteRecords('records', ['k-0', 'k-1', 'k-2'])
    const afterDelete = await unit.loadAll()
    expect(Object.keys(afterDelete.tables['records']!)).toHaveLength(58)
    await backend.close()
  })

  it('round-trips StorageError, AggregateError, and SQLite errcode across the worker boundary', () => {
    const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' })
    const restoredBusy = deserializeWorkerError(serializeWorkerError(busy)) as Error & { code?: string; errcode?: number; errstr?: string }
    expect(restoredBusy.message).toBe('database is locked')
    expect(restoredBusy.code).toBe('ERR_SQLITE_ERROR')
    expect(restoredBusy.errcode).toBe(5)
    expect(restoredBusy.errstr).toBe('database is locked')

    const writeErr = new Error('version write failed')
    const rollbackErr = new Error('rollback failed')
    const aggregate = new AggregateError([writeErr, rollbackErr], 'write and rollback failed', { cause: writeErr })
    const storageErr = new StorageError('unknown-state', 'rollback failed', { cause: aggregate })
    const restored = deserializeWorkerError(serializeWorkerError(storageErr))
    expect(restored).toBeInstanceOf(StorageError)
    expect(restored).toMatchObject({
      name: 'StorageError',
      code: 'unknown-state',
      cause: {
        name: 'AggregateError',
        cause: { message: 'version write failed' },
        errors: [{ message: 'version write failed' }, { message: 'rollback failed' }],
      },
    })
  })

  it('supports direct SqliteStorageWorkerClient open and clean close', async () => {
    const client = new SqliteStorageWorkerClient()
    await client.open(':memory:', 'wal')
    await client.openUnit(DESCRIPTOR)
    await client.putRecord(DESCRIPTOR.name, 'records', 'a', JSON.stringify({ ok: 1 }))
    const loaded = await client.loadAll(DESCRIPTOR.name)
    expect(loaded.tables).toEqual([['records', [['a', { ok: 1 }]]]])
    await client.closeUnit(DESCRIPTOR.name)
    await client.close()
  })
})
