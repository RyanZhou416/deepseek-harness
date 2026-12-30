/**
 * Pure cold-log decoder shared between the Host main thread (small logs) and
 * {@link JsonlDecodeWorkerPool} (large logs >= 256 KiB).
 * @module @deepseek-ai/dsh-session-persistence-jsonl/decode-log
 */

import { scheduler } from 'node:timers/promises'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionLogOffset as SessionLogOffsetType } from '@deepseek-ai/dsh-session/types'
import { scanLog, SessionLogScanner, type JsonlCompression } from './format.ts'
import { createZstdFrameDecoder, decompressZstdPrefix, scanZstdFrames, type ZstdFrameRange } from './zstd.ts'

/** Cooperative yield interval when decoding in-process on the main thread. */
const ZSTD_DECODE_YIELD_INTERVAL_MS = 16

/** Decoded result of one current-generation log buffer. */
export interface DecodedStoredLogPayload {
  readonly meta: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly events: SessionEvent[]
  readonly tornTruncateTo: number | undefined
  readonly recoveredTail: SessionEvent[]
  readonly frameRows?: { readonly frames: readonly ZstdFrameRange[]; readonly rows: readonly number[] }
}

/**
 * Assert that the independently decodable first frame contains only the header record.
 * @param plaintext - decompressed bytes of the first Zstandard frame.
 */
export function assertZstdHeaderFrame(plaintext: Buffer): void {
  if (plaintext.length === 0 || plaintext.indexOf(0x0A) !== plaintext.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
}

/**
 * Decode complete Zstandard frames and retain complete JSONL records from any
 * torn final frame.
 * @param buffer - complete bytes of the current generation file.
 * @param signal - optional cancellation signal.
 * @param yieldCooperatively - whether to yield periodically (true on main thread, false in worker).
 * @returns decoded header, events, torn offset, recovered tail, and per-frame row counts.
 */
export async function decodeZstdStoredLog(
  buffer: Buffer,
  signal?: AbortSignal,
  yieldCooperatively = true,
): Promise<DecodedStoredLogPayload> {
  signal?.throwIfAborted()
  const { frames, tornStart } = scanZstdFrames(buffer)
  signal?.throwIfAborted()
  if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')

  const decoder = createZstdFrameDecoder()
  let yieldDeadline = yieldCooperatively ? performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS : Number.POSITIVE_INFINITY
  try {
    const decodedFrames = decoder.decode(buffer, frames)
    signal?.throwIfAborted()
    const headerFrame = decodedFrames.next()
    signal?.throwIfAborted()
    /* v8 ignore next -- a non-empty structural frame list makes the decoder yield its first frame or throw. */
    if (headerFrame.done) throw new Error('empty or header-less Zstandard session log')
    assertZstdHeaderFrame(headerFrame.value)
    const scanner = new SessionLogScanner(headerFrame.value)

    let remainingFrames = frames.length - 1
    const rows: number[] = [0]
    for (const plaintext of decodedFrames) {
      signal?.throwIfAborted()
      let count = 0
      for (let newline = plaintext.indexOf(0x0A); newline !== -1; newline = plaintext.indexOf(0x0A, newline + 1)) count += 1
      rows.push(count)
      scanner.write(plaintext)
      remainingFrames -= 1
      if (yieldCooperatively && remainingFrames > 0 && performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS
      }
    }
    signal?.throwIfAborted()
    const complete = scanner.checkpoint()
    if (complete.committedBytes !== complete.inputBytes) {
      throw new Error('corrupt Zstandard session log: complete frame contains a torn JSONL record')
    }
    if (tornStart === undefined) {
      const prefix = scanner.finish()
      return {
        meta: prefix.meta,
        inheritedEventCount: prefix.inheritedEventCount,
        events: prefix.events,
        tornTruncateTo: undefined,
        recoveredTail: [],
        frameRows: { frames, rows },
      }
    }
    let recoveredPlaintext: Buffer = Buffer.alloc(0)
    try {
      signal?.throwIfAborted()
      recoveredPlaintext = await decompressZstdPrefix(buffer.subarray(tornStart))
    } catch {
      /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
      if (signal?.aborted) signal.throwIfAborted()
    }
    signal?.throwIfAborted()
    scanner.write(recoveredPlaintext)
    const prefix = scanner.finish()
    return {
      meta: prefix.meta,
      inheritedEventCount: prefix.inheritedEventCount,
      events: prefix.events,
      tornTruncateTo: tornStart,
      recoveredTail: prefix.events.slice(complete.eventCount),
    }
  } catch (error) {
    /* v8 ignore next -- decoder failure plus concurrent abort is timing-dependent */
    if (signal?.aborted) signal.throwIfAborted()
    throw error
  } finally {
    decoder.close()
  }
}

/**
 * Decode one current-generation log buffer in either Zstandard or plain JSONL encoding.
 * @param buffer - complete physical log bytes.
 * @param compression - configured physical encoding.
 * @param signal - optional cancellation signal.
 * @param yieldCooperatively - whether to yield periodically on the calling thread.
 * @returns decoded payload ready for identity verification and adoption.
 */
export async function decodeStoredLogPayload(
  buffer: Buffer,
  compression: JsonlCompression,
  signal?: AbortSignal,
  yieldCooperatively = true,
): Promise<DecodedStoredLogPayload> {
  if (compression === 'zstd') {
    return decodeZstdStoredLog(buffer, signal, yieldCooperatively)
  }
  signal?.throwIfAborted()
  const { meta, inheritedEventCount, events, committedBytes } = scanLog(buffer)
  signal?.throwIfAborted()
  return {
    meta,
    inheritedEventCount,
    events,
    tornTruncateTo: committedBytes < buffer.byteLength ? committedBytes : undefined,
    recoveredTail: [],
  }
}
