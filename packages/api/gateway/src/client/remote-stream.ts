/** Reconnecting lifecycle for one single-consumer Remote stream. */

import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  isRemoteStreamCarrierFailure,
  RemoteStreamCarrierError,
  RemoteStreamSocketLostError,
  type RemoteStreamCarrierFailure,
} from './stream-client.ts'

/**
 * Gateway failures a Host answers while the service behind an endpoint restarts (a profile change or plugin reload)
 * with the socket still open. A stream reopens through them with backoff instead of ending.
 */
const SERVICE_RESTARTING: ReadonlySet<string> = new Set(['gateway/service-unavailable', 'gateway/invocation-unavailable'])
/** First wait before reopening through a restarting service; doubles per attempt up to {@link RESTART_RETRY_MAX_MS}. */
const RESTART_RETRY_FIRST_MS = 250
const RESTART_RETRY_MAX_MS = 5_000
/** Total wait after which a service that never returns ends the stream. */
const RESTART_RETRY_WINDOW_MS = 120_000

/** A carrier failure that marks a restarting service, which retries with backoff on an open socket. */
class ServiceRestartingError extends RemoteStreamCarrierError {}

/** One item annotated with the physical Remote-stream generation that delivered it. */
export interface RemoteStreamItem<Item> {
  /** Monotone physical generation number within this logical stream. */
  readonly generation: number
  /** Decoded item yielded by the generated Remote method. */
  readonly value: Item
  /** Cancellation lifetime of the generation that delivered this item. */
  readonly signal: AbortSignal
  /** Mark this generation's opening baseline or cursor as accepted. */
  accept(): void
}

/** Domain-owned operations used by {@link RemoteStream}. */
export interface RemoteStreamOptions<Item> {
  /** Diagnostic owner name used for cancellation failures. */
  readonly name: string
  /** Open one physical generation of the logical stream. */
  readonly open: (signal: AbortSignal) => AsyncIterable<Item>
  /**
   * Classify a normal generation end after or before its opening item was accepted; a returned error whose `code` is
   * `gateway/carrier-lost` reconnects, and any other error is terminal.
   */
  readonly ended: (accepted: boolean) => Error
  /** Observe a retryable carrier loss before the supervisor waits or reopens. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
}

/**
 * Reopens one logical Remote stream across carrier generations.
 *
 * Connection owns physical retry timing; Gateway performs each requested
 * replacement. The domain consumer owns its opening item and every later
 * item, and calls {@link RemoteStreamItem.accept} only after validating the
 * opening baseline or cursor.
 */
export class RemoteStream<Item> implements AsyncIterable<RemoteStreamItem<Item>> {
  private readonly lifetime = new AbortController()
  private generationAbort: AbortController | undefined
  private iterator: AsyncGenerator<RemoteStreamItem<Item>> | undefined
  private closing: Promise<void> | undefined
  private revision = 0
  private taken = false

  /**
   * @param connection - observable Host generation source used to pace retries.
   * @param options - domain stream opener, end classification, and diagnostics.
   */
  constructor(
    private readonly connection: Pick<ConnectionHandle, 'generation'>,
    private readonly options: RemoteStreamOptions<Item>,
  ) {}

  /** Cancellation lifetime shared by the stream and sibling page requests. */
  get signal(): AbortSignal {
    return this.lifetime.signal
  }

  /** Interrupt the current generation and immediately request a replacement. */
  restart(): void {
    if (this.lifetime.signal.aborted) return
    this.revision++
    this.generationAbort?.abort(new Error(`${this.options.name} generation restarted`))
  }

  /**
   * Permanently stop this stream and wait for its iterator to close.
   * @returns when the active generation and consumer iterator are quiescent.
   */
  dispose(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    if (!this.lifetime.signal.aborted) {
      const reason = new Error(`${this.options.name} disposed`)
      this.lifetime.abort(reason)
      this.generationAbort?.abort(reason)
    }
    const iterator = this.iterator
    if (iterator === undefined) return Promise.resolve()
    const closing = closeRemoteStreamIterator(iterator)
    this.closing = closing
    return closing
  }

  /** @inheritdoc */
  [Symbol.asyncIterator](): AsyncIterator<RemoteStreamItem<Item>> {
    if (this.taken) throw new Error(`${this.options.name} already has a consumer`)
    this.taken = true
    const iterator = this.read()
    this.iterator = iterator
    return iterator
  }

  private async * read(): AsyncGenerator<RemoteStreamItem<Item>> {
    let attempt = 0
    // Time already spent waiting for a restarting service since the last accepted opening.
    let restartWaitMs = 0
    let generation = 0
    let observedRevision = this.revision
    try {
      while (!isAborted(this.lifetime.signal)) {
        if (observedRevision !== this.revision) {
          observedRevision = this.revision
          attempt = 0
        }
        const revision = this.revision
        const generationAbort = new AbortController()
        this.generationAbort = generationAbort
        const signal = AbortSignal.any([this.lifetime.signal, generationAbort.signal])
        const generationId = ++generation
        let accepted = false
        try {
          for await (const value of this.options.open(signal)) {
            if (isAborted(this.lifetime.signal)) return
            if (revision !== this.revision) break
            yield {
              generation: generationId,
              value,
              signal,
              accept: () => {
                if (this.generationAbort !== generationAbort || revision !== this.revision) return
                accepted = true
                attempt = 0
                restartWaitMs = 0
              },
            }
          }
          if (isAborted(this.lifetime.signal)) return
          if (revision !== this.revision) continue
          throw this.options.ended(accepted)
        } catch (error) {
          if (isAborted(this.lifetime.signal)) return
          if (revision !== this.revision) continue
          const failure = isRemoteStreamCarrierFailure(error) ? error : serviceRestarting(error)
          if (failure === undefined) throw terminalStreamFailure(error)
          this.options.carrierFailed?.(failure)
          if (revision !== this.revision) continue
          // A socket loss spends no retry: every stream on the socket fails with it.
          if (!(failure instanceof RemoteStreamSocketLostError)) attempt++
          if (!(failure instanceof ServiceRestartingError)) restartWaitMs = 0
          // The failed generation's items stop being valid now, not when the retry wait ends; restart() still
          // interrupts the wait through its own controller.
          generationAbort.abort(new Error(`${this.options.name} generation ended`))
          const retryAbort = new AbortController()
          this.generationAbort = retryAbort
          try {
            restartWaitMs = await waitForRemoteStreamRetry(
              this.connection, failure, attempt, AbortSignal.any([this.lifetime.signal, retryAbort.signal]), restartWaitMs,
            )
          } catch (retryError) {
            if (isAborted(this.lifetime.signal)) return
            if (revision !== this.revision) continue
            throw terminalStreamFailure(retryError)
          }
        } finally {
          this.generationAbort = undefined
          if (!generationAbort.signal.aborted) {
            generationAbort.abort(new Error(`${this.options.name} generation ended`))
          }
        }
      }
    } finally {
      if (!this.lifetime.signal.aborted) {
        this.lifetime.abort(new Error(`${this.options.name} consumer closed`))
      }
      this.generationAbort?.abort(this.lifetime.signal.reason)
      this.generationAbort = undefined
    }
  }
}

/**
 * Classify a Gateway answer for a restarting service as a retryable carrier failure.
 * @param error - one generation's failure.
 * @returns the carrier failure, or undefined for any other failure.
 */
function serviceRestarting(error: unknown): ServiceRestartingError | undefined {
  const code = remoteErrorOf(error)?.code
  if (code === undefined || !SERVICE_RESTARTING.has(code)) return undefined
  return new ServiceRestartingError(`Remote service restarting (${code})`, { cause: error })
}

/**
 * Wait before reopening one generation. On an open socket an ordinary carrier failure retries once at once; a
 * restarting service retries with backoff until {@link RESTART_RETRY_WINDOW_MS} of waiting has passed. Without a
 * socket the wait lasts until the Connection has a generation again.
 * @returns the restart wait accumulated after this wait.
 */
async function waitForRemoteStreamRetry(
  connection: Pick<ConnectionHandle, 'generation'>,
  error: RemoteStreamCarrierFailure,
  attempt: number,
  signal: AbortSignal,
  restartWaitMs: number,
): Promise<number> {
  signal.throwIfAborted()
  // Connection withdraws a lost socket's generation only later, and reopening before the next generation is ready
  // would queue this stream's opening items ahead of the readiness item on the replacement socket.
  const socketLoss = error instanceof RemoteStreamSocketLostError
  const stale = socketLoss ? error.lostGeneration : undefined
  const current = connection.generation.getSnapshot()
  if (current !== undefined && current !== stale) {
    if (error instanceof ServiceRestartingError) {
      if (restartWaitMs >= RESTART_RETRY_WINDOW_MS) throw error.cause
      const delay = Math.min(RESTART_RETRY_FIRST_MS * 2 ** (attempt - 1), RESTART_RETRY_MAX_MS)
      await abortableDelay(delay, signal)
      return restartWaitMs + delay
    }
    if (socketLoss || attempt === 1) return restartWaitMs
    throw error
  }
  await new Promise<void>((resolve, reject) => {
    const subscription: {
      dispose?: () => void
      finished: boolean
    } = { finished: false }
    const finish = (failure?: Error): void => {
      if (subscription.finished) return
      subscription.finished = true
      subscription.dispose?.()
      signal.removeEventListener('abort', aborted)
      if (failure === undefined) resolve()
      else reject(failure)
    }
    const inspect = (): void => {
      const generation = connection.generation.getSnapshot()
      if (generation !== undefined && generation !== stale) finish()
    }
    const aborted = (): void => {
      finish(new Error('Remote stream retry aborted', { cause: signal.reason }))
    }
    const dispose = connection.generation.subscribe(inspect)
    subscription.dispose = dispose
    if (subscription.finished) dispose()
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    else inspect()
  })
  return restartWaitMs
}

/** Resolve after `ms`, or reject when `signal` aborts first. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer)
      reject(new Error('Remote stream retry aborted', { cause: signal.reason }))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted)
      resolve()
    }, ms)
    signal.addEventListener('abort', aborted, { once: true })
  })
}

/**
 * Mark a terminal escape before it crosses the stream boundary: consumers
 * discriminate failures by code, so an unmarked throw reads as a local bug.
 * Marked failures pass through verbatim. A carrier failure never escapes as a
 * terminal outcome — it stays the retry-internal signal fed to `carrierFailed`
 * and the `ended(true)` retry trigger.
 */
function terminalStreamFailure(error: unknown): Error {
  return remoteErrorOf(error) ?? new RemoteError(
    'gateway/internal',
    error instanceof Error ? error.message : String(error),
    {},
    { cause: error },
  )
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

async function closeRemoteStreamIterator<Item>(
  iterator: AsyncIterator<RemoteStreamItem<Item>>,
): Promise<void> {
  try {
    await iterator.return?.()
  } catch (_iteratorReturnFailed) {
    // The disposed logical stream has no remaining consumer for cancellation failures.
  }
}
