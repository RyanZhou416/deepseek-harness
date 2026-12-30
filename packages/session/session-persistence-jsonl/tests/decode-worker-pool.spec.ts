import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '../src/index.ts'
import { decodeStoredLogPayload } from '../src/decode-log.ts'
import {
  JsonlDecodeWorkerPool,
  MAX_OFFLOAD_FULL_PLAIN_BYTES,
  MAX_OFFLOAD_FULL_ZSTD_BYTES,
  MAX_OFFLOAD_TAIL_BYTES,
  MIN_OFFLOAD_DECODE_BYTES,
  shouldOffloadFullDecode,
  shouldOffloadTailWindow,
} from '../src/decode-worker-pool.ts'
import { logPath, toHeaderLine } from '../src/format.ts'
import { readJsonlTailWindow } from '../src/window.ts'
import { meta } from '../../session-persistence/tests/contract.ts'

function makePseudoRandomText(seedInit: number, length: number): string {
  let seed = seedInit >>> 0
  const chars: string[] = []
  for (let i = 0; i < length; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    chars.push(String.fromCharCode(35 + ((seed >>> 24) % 88)))
  }
  return chars.join('')
}

describe('JsonlDecodeWorkerPool', () => {
  let root: string
  const contexts: Context[] = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-decode-pool-'))
  })

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    await rm(root, { recursive: true, force: true })
  })

  it('decodes full zstd logs and tail windows off the main thread identically to in-process decoders', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd', coldLogMemoRetentionMs: 0 }).await()
    const persistence = ctx.sessionPersistence

    const header = meta('decode-worker-session', '/work')
    const handle = await persistence.create(header)
    // Write enough high-entropy events that the compressed .jsonl.zstd file exceeds 256 KiB.
    let seq = 0
    let turn = 1
    for (let batch = 0; batch < 12; batch += 1) {
      const events: SessionEvent[] = []
      for (let i = 0; i < 15; i += 1) {
        events.push({ type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn } })
        seq += 1
        events.push({
          seq: SessionSeq(seq),
          time: seq,
          type: 'user/message',
          surfaceOp: 'append',
          data: {
            id: brandString<MessageId>(`msg-${String(seq)}`),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: makePseudoRandomText(seq + 1, 2_800) }],
          },
        })
        seq += 1
        events.push({
          type: 'turn/end', seq: SessionSeq(seq), time: seq, data: { turn, reason: { kind: 'completed' } },
        })
        seq += 1
        turn += 1
      }
      await handle.append(events)
    }
    await handle.close()

    const filePath = logPath(root, header.cwd, header.id, 'zstd')
    const buffer = await readFile(filePath)
    expect(buffer.byteLength).toBeGreaterThanOrEqual(MIN_OFFLOAD_DECODE_BYTES)

    const headerLine = JSON.stringify(toHeaderLine(header))
    const pool = new JsonlDecodeWorkerPool(2)
    try {
      const [workerFull, localFull] = await Promise.all([
        pool.decodeStoredLog(buffer, 'zstd'),
        decodeStoredLogPayload(buffer, 'zstd', undefined, false),
      ])
      expect(workerFull.meta).toEqual(localFull.meta)
      expect(workerFull.events).toEqual(localFull.events)
      expect(workerFull.frameRows).toEqual(localFull.frameRows)

      const headerValue: unknown = JSON.parse(headerLine)
      const [workerTail, localTail] = await Promise.all([
        pool.readTailWindow(buffer, 'zstd', headerValue, headerLine, 25),
        readJsonlTailWindow(buffer, 'zstd', headerValue, headerLine, 25),
      ])
      expect(workerTail).toEqual(localTail)
    } finally {
      await pool.dispose()
    }

    // Exercise automatic >= 256 KiB worker offloading through JsonlSessionPersistence.open & readWindow.
    const loaded = await persistence.open(SessionId('decode-worker-session'), 'read')
    try {
      const snap = await loaded.read()
      expect(snap.events).toHaveLength(540)
    } finally {
      await loaded.close()
    }
    const tail = await persistence.readWindow?.(SessionId('decode-worker-session'), { maxEvents: 20 })
    expect(tail?.events).toHaveLength(20)
    expect(tail?.hasMore).toBe(true)
  })

  it('bounds worker offloading so giant logs stay on the cooperative in-process decoder', () => {
    expect(shouldOffloadFullDecode(MIN_OFFLOAD_DECODE_BYTES - 1, 'zstd')).toBe(false)
    expect(shouldOffloadFullDecode(MIN_OFFLOAD_DECODE_BYTES, 'zstd')).toBe(true)
    expect(shouldOffloadFullDecode(MAX_OFFLOAD_FULL_ZSTD_BYTES, 'zstd')).toBe(true)
    expect(shouldOffloadFullDecode(MAX_OFFLOAD_FULL_ZSTD_BYTES + 1, 'zstd')).toBe(false)

    expect(shouldOffloadFullDecode(MAX_OFFLOAD_FULL_ZSTD_BYTES + 1, 'none')).toBe(true)
    expect(shouldOffloadFullDecode(MAX_OFFLOAD_FULL_PLAIN_BYTES, 'none')).toBe(true)
    expect(shouldOffloadFullDecode(MAX_OFFLOAD_FULL_PLAIN_BYTES + 1, 'none')).toBe(false)

    expect(shouldOffloadTailWindow(MIN_OFFLOAD_DECODE_BYTES - 1)).toBe(false)
    expect(shouldOffloadTailWindow(MIN_OFFLOAD_DECODE_BYTES)).toBe(true)
    expect(shouldOffloadTailWindow(MAX_OFFLOAD_TAIL_BYTES)).toBe(true)
    expect(shouldOffloadTailWindow(MAX_OFFLOAD_TAIL_BYTES + 1)).toBe(false)
  })
})
