/** Session-scoped durable image URL cache shared by Conversation targets; transient reads retry within a bound. */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { bytesToBase64 } from '@deepseek-ai/dsh-util-crypto'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'

/** Retry delays for a transient attachment read; one initial attempt plus these. */
const RETRY_DELAYS_MS = [300, 1200] as const
/** Attachment reads allowed in flight from one cache: full image payloads must not stack. */
const MAX_CONCURRENT_READS = 3
/** Wire codes worth another attempt: a reloaded Service, or transient Host load. */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'gateway/service-unavailable',
  'gateway/invocation-unavailable',
  'gateway/internal',
])
/** `session/attachment-invalid` reasons that may be transient; the rest are permanent. */
const RETRYABLE_REASONS: ReadonlySet<string> = new Set(['ATTACHMENT_READ_FAILED'])

/** Bytes and reference of one stored image, as the Session face returns them. */
type StoredImage = { attachment: ImageAttachmentRef; data: Uint8Array }

/** One failed attachment read with the wire code and whether another attempt may succeed. */
class ImageLoadError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(`${code}: ${message}`)
    this.name = 'ImageLoadError'
  }
}

interface ImageUrlEntry {
  readonly binding: SessionBinding
  current?: string
  pending: Promise<string>
}

/** Resolve durable Conversation images and release their browser URLs with Session scope. */
export class HistoricalImageCache {
  private readonly entries = new WeakMapWithValues<SessionBinding, Map<string, ImageUrlEntry>>()
  private readonly scopeDisposers = new WeakMapWithValues<SessionBinding, () => void>()
  private readonly urls = new Set<string>()
  private activeReads = 0
  private readonly readWaiters: (() => void)[] = []
  private disposed = false

  /**
   * @param ctx - Owning ui-conversation fiber.
   * @param sessions - Session Controller object layer.
   */
  constructor(ctx: Context, private readonly sessions: ISessions) {
    ctx.effect(() => () => { this.dispose() }, 'ui-conversation historical image cache')
  }

  /**
   * Resolve and cache one stored image URL.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference.
   * @returns browser URL valid until the Session binding is released.
   */
  resolve(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('ui-conversation image cache is disposed'))
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`))
    }
    const entries = this.bindScope(binding)
    const key = attachment.attachmentId
    const cached = entries.get(key)
    if (cached !== undefined) return cached.pending
    const direct = binding.session.attachmentUrl?.(attachment)
    if (direct !== undefined) return Promise.resolve(direct)
    const entry: ImageUrlEntry = {
      binding,
      pending: Promise.resolve(''),
    }
    entries.set(key, entry)
    entry.pending = this.loadCanonical(key, entry, attachment)
    return entry.pending
  }

  /**
   * Return an already-displayable URL without starting a read.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference.
   * @returns current preview or canonical URL when cached.
   */
  peek(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    const cached = this.entries.get(binding)?.get(attachment.attachmentId)?.current
    if (cached !== undefined) return cached
    return binding.session.attachmentUrl?.(attachment)
  }

  /**
   * Adopt a submission preview while fetching the durable admitted bytes.
   * The preview is available synchronously, then replaced and revoked when
   * the canonical attachment read completes.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference the URL temporarily displays.
   * @param url - browser URL to adopt.
   * @returns whether the cache took ownership.
   */
  seed(sessionId: SessionId, attachment: ImageAttachmentRef, url: string): boolean {
    if (this.disposed) return false
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return false
    const entries = this.bindScope(binding)
    const key = attachment.attachmentId
    if (entries.has(key)) return false
    const entry: ImageUrlEntry = {
      binding,
      current: url,
      pending: Promise.resolve(url),
    }
    this.urls.add(url)
    entries.set(key, entry)
    entry.pending = this.loadCanonical(key, entry, attachment).catch((error: unknown) => {
      if (entries.get(key) === entry && entry.current === url) {
        entries.delete(key)
        this.releaseUrl(url)
      }
      throw error
    })
    // Seed begins the durable read before a transcript image necessarily
    // mounts. Keep that legitimate no-consumer path from becoming an
    // unhandled rejection; resolve() still returns the rejecting promise.
    void entry.pending.catch(() => {})
    return true
  }

  private async loadCanonical(
    key: string,
    entry: ImageUrlEntry,
    attachment: ImageAttachmentRef,
  ): Promise<string> {
    try {
      const stored = await this.readWithRetry(entry, attachment)
      this.assertLive(key, entry)
      let url: string
      if (typeof URL.createObjectURL !== 'function') {
        url = `data:${stored.attachment.mediaType};base64,${bytesToBase64(stored.data)}`
      } else {
        url = URL.createObjectURL(new Blob([stored.data as Uint8Array<ArrayBuffer>], { type: stored.attachment.mediaType }))
      }
      this.assertLive(key, entry)
      this.urls.add(url)
      const previous = entry.current
      entry.current = url
      if (previous !== undefined && previous !== url) this.releaseUrl(previous)
      return url
    } catch (error: unknown) {
      const entries = this.entries.get(entry.binding)
      if (entries?.get(key) === entry && entry.current === undefined) entries.delete(key)
      throw error
    }
  }

  /**
   * Read one image, retrying only failures another attempt may resolve.
   * @param entry - cache entry naming the owning Session binding.
   * @param attachment - durable image reference.
   * @returns the stored bytes and verified reference.
   */
  private async readWithRetry(entry: ImageUrlEntry, attachment: ImageAttachmentRef): Promise<StoredImage> {
    let attempt = 0
    for (;;) {
      try {
        const result = await this.withReadSlot(() => entry.binding.session.readAttachment(attachment))
        if (result.ok) return result.value
        throw failureOf(result.error)
      } catch (error: unknown) {
        const failure = error instanceof ImageLoadError ? error : transportFailure(error)
        if (!failure.retryable || attempt >= RETRY_DELAYS_MS.length) throw failure
        await new Promise<void>((resolve) => { setTimeout(resolve, RETRY_DELAYS_MS[attempt]) })
        attempt += 1
      }
    }
  }

  /**
   * Hold one of the bounded read slots for the duration of a read.
   * @param read - the read to run once a slot is free.
   * @returns the read's result.
   */
  private async withReadSlot<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeReads >= MAX_CONCURRENT_READS) {
      await new Promise<void>((resolve) => { this.readWaiters.push(resolve) })
    }
    this.activeReads += 1
    try {
      return await read()
    } finally {
      this.activeReads -= 1
      this.readWaiters.shift()?.()
    }
  }

  private assertLive(key: string, entry: ImageUrlEntry): void {
    if (this.disposed) throw new Error('ui-conversation image cache was disposed before loading completed')
    if (this.entries.get(entry.binding)?.get(key) !== entry) {
      throw new Error('ui-conversation image scope was released before loading completed')
    }
  }

  private bindScope(binding: SessionBinding): Map<string, ImageUrlEntry> {
    const existing = this.entries.get(binding)
    if (existing !== undefined) return existing
    const entries = new Map<string, ImageUrlEntry>()
    this.entries.set(binding, entries)
    const dispose = binding.ctx.effect(() => () => {
      this.scopeDisposers.delete(binding)
      this.release(binding, entries)
    }, 'ui-conversation historical image scope')
    const release = (): void => { void dispose() }
    this.scopeDisposers.set(binding, release)
    return entries
  }

  private release(binding: SessionBinding, entries: Map<string, ImageUrlEntry>): void {
    if (this.entries.get(binding) === entries) this.entries.delete(binding)
    for (const entry of entries.values()) {
      if (entry.current !== undefined) this.releaseUrl(entry.current)
    }
    entries.clear()
  }

  private releaseUrl(url: string): void {
    if (!this.urls.delete(url)) return
    revokeUrl(url)
  }

  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const dispose of [...this.scopeDisposers.values]) dispose()
    this.scopeDisposers.clear()
    for (const url of this.urls) revokeUrl(url)
    this.urls.clear()
    for (const entries of this.entries.values) entries.clear()
    this.entries.clear()
  }
}

/** Map one wire failure to the error the Conversation image face receives. */
function failureOf(error: RemoteFailure): ImageLoadError {
  const reason = detailReason(error.details)
  const retryable = RETRYABLE_CODES.has(error.code)
    || (error.code === 'session/attachment-invalid' && reason !== undefined && RETRYABLE_REASONS.has(reason))
  return new ImageLoadError(error.code, reason === undefined ? error.message : `${error.message} (${reason})`, retryable)
}

/** A thrown transport failure is worth retrying; the code names its class. */
function transportFailure(error: unknown): ImageLoadError {
  return new ImageLoadError('transport', error instanceof Error ? error.message : String(error), true)
}

/** The `details.reason` a wire failure may carry (a string, never a structured value). */
function detailReason(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const reason = (details as Record<string, unknown>).reason
  return typeof reason === 'string' ? reason : undefined
}

function revokeUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}
