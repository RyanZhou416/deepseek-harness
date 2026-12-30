// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { HistoricalImageCache } from '../src/client/conversation/historical-images.ts'

describe('HistoricalImageCache', () => {
  it('invalidates a pending image load when its Session binding is released', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
    const runtime = await SlotTestRuntime.create()
    const load = vi.fn(() => read.promise)
    const sessionId = await runtime.sessions.add({
      id: 's1',
      session: { readAttachment: load },
    })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const

    const pending = cache.resolve(sessionId, attachment)
    expect(load).toHaveBeenCalledExactlyOnceWith(attachment)
    reference.release()
    await runtime.flush()
    read.resolve({ ok: true, value: { attachment, data: Uint8Array.of(1) } })

    await expect(pending).rejects.toThrow('ui-conversation image scope was released before loading completed')
    await runtime.dispose()
  })

  it('shows a seeded URL synchronously, replaces it with canonical bytes, and revokes both', async () => {
    const revoked: string[] = []
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:canonical')
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: () => read.promise } })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
      const attachment = {
        attachmentId: brandString<AttachmentId>('image-seeded'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      } as const

      expect(cache.seed(sessionId, attachment, 'blob:seeded')).toBe(true)
      expect(cache.peek(sessionId, attachment)).toBe('blob:seeded')
      expect(cache.seed(sessionId, attachment, 'blob:duplicate')).toBe(false)
      const canonical = cache.resolve(sessionId, attachment)
      read.resolve({ ok: true, value: { attachment, data: Uint8Array.of(9, 1, 2, 9).subarray(1, 3) } })
      await expect(canonical).resolves.toBe('blob:canonical')
      const blob = created.mock.calls[0]?.[0]
      if (!(blob instanceof Blob)) throw new Error('expected the canonical image Blob')
      expect(blob.type).toBe('image/png')
      expect(await blob.bytes()).toEqual(Uint8Array.of(1, 2))
      expect(cache.peek(sessionId, attachment)).toBe('blob:canonical')
      expect(revoked).toContain('blob:seeded')

      reference.release()
      await runtime.flush()
      expect(revoked).toContain('blob:canonical')
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('revokes a seeded preview when canonical bytes cannot be read', async () => {
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    try {
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({
        id: 's1',
        session: {
          readAttachment: () => Promise.resolve({
            ok: false,
            error: new RemoteError('session/attachment-invalid', 'missing', { reason: 'missing' }),
          } as never),
        },
      })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
      const attachment = {
        attachmentId: brandString<AttachmentId>('image-missing'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      } as const

      expect(cache.seed(sessionId, attachment, 'blob:seeded')).toBe(true)
      await expect(cache.resolve(sessionId, attachment)).rejects.toThrow('attachment-invalid: missing')
      expect(cache.peek(sessionId, attachment)).toBeUndefined()
      expect(revoked).toHaveBeenCalledWith('blob:seeded')
      reference.release()
      await runtime.dispose()
    } finally {
      revoked.mockRestore()
    }
  })

  it('refuses to seed for an unknown session', async () => {
    const runtime = await SlotTestRuntime.create()
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-unknown'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    expect(cache.seed('missing' as never, attachment, 'blob:orphan')).toBe(false)
    await runtime.dispose()
  })
})

it('retries a transient read failure under the same promise', async () => {
  const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retried')
  try {
    const runtime = await SlotTestRuntime.create()
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-retry'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    const read = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/service-unavailable', 'reloading', { endpoint: 'session/attachment' }) })
      .mockResolvedValueOnce({ ok: true, value: { attachment, data: Uint8Array.of(1) } })
    const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: read } })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    const pending = cache.resolve(sessionId, attachment)
    await expect(pending).resolves.toBe('blob:retried')
    expect(read).toHaveBeenCalledTimes(2)
    reference.release()
    await runtime.dispose()
  } finally {
    created.mockRestore()
  }
})

it('returns a direct authenticated HTTP URL synchronously without invoking readAttachment', async () => {
  const runtime = await SlotTestRuntime.create()
  const attachment = {
    attachmentId: brandString<AttachmentId>(`sha256:${'b'.repeat(64)}`),
    mediaType: 'image/png' as const, bytes: 1024, width: 1200, height: 800,
  }
  const directUrl = `http://127.0.0.1:3080/api/attachment?id=${encodeURIComponent(attachment.attachmentId)}&type=image%2Fpng`
  const readAttachment = vi.fn()
  const sessionId = await runtime.sessions.add({
    id: 's-direct',
    session: { readAttachment, attachmentUrl: () => directUrl },
  })
  const reference = runtime.sessions.retain(sessionId)
  await reference.ready
  const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
  expect(cache.peek(sessionId, attachment)).toBe(directUrl)
  await expect(cache.resolve(sessionId, attachment)).resolves.toBe(directUrl)
  expect(readAttachment).not.toHaveBeenCalled()
  reference.release()
  await runtime.dispose()
})

it('retries an ATTACHMENT_READ_FAILED reason and rejects a permanent reason once', async () => {
  const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:read-failed')
  try {
    const runtime = await SlotTestRuntime.create()
    const retryable = {
      attachmentId: brandString<AttachmentId>('image-read-failed'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    const read = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        error: new RemoteError('session/attachment-invalid', 'read failed', { reason: 'ATTACHMENT_READ_FAILED' }),
      })
      .mockResolvedValueOnce({ ok: true, value: { attachment: retryable, data: Uint8Array.of(1) } })
    const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: read } })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    await expect(cache.resolve(sessionId, retryable)).resolves.toBe('blob:read-failed')
    expect(read).toHaveBeenCalledTimes(2)

    const permanentRead = vi.fn(async () => ({
      ok: false as const,
      error: new RemoteError('session/attachment-invalid', 'missing', { reason: 'missing' }),
    }))
    const permanentRuntime = await SlotTestRuntime.create()
    const permanentId = await permanentRuntime.sessions.add({ id: 's1', session: { readAttachment: permanentRead } })
    const permanentRef = permanentRuntime.sessions.retain(permanentId)
    await permanentRef.ready
    const permanentCache = new HistoricalImageCache(permanentRuntime.ctx, permanentRuntime.ctx.sessions)
    const missing = {
      attachmentId: brandString<AttachmentId>('image-missing-direct'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    await expect(permanentCache.resolve(permanentId, missing)).rejects.toThrow('attachment-invalid')
    expect(permanentRead).toHaveBeenCalledOnce()
    permanentRef.release()
    await permanentRuntime.dispose()
    reference.release()
    await runtime.dispose()
  } finally {
    created.mockRestore()
  }
})

it('bounds concurrent reads and releases a slot as each settles', async () => {
  const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bounded')
  try {
    const runtime = await SlotTestRuntime.create()
    let active = 0
    let peak = 0
    const read = vi.fn(async (attachment: { attachmentId: AttachmentId; mediaType: 'image/png'; bytes: number; width: number; height: number }) => {
      active += 1
      peak = Math.max(peak, active)
      await Promise.resolve()
      active -= 1
      return { ok: true as const, value: { attachment, data: Uint8Array.of(1) } }
    })
    const attachments = Array.from({ length: 5 }, (_, index) => ({
      attachmentId: brandString<AttachmentId>(`image-bounded-${index}`),
      mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1,
    }))
    const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: read } })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    await Promise.all(attachments.map(attachment => cache.resolve(sessionId, attachment)))
    expect(read).toHaveBeenCalledTimes(5)
    expect(peak).toBeLessThanOrEqual(3)
    reference.release()
    await runtime.dispose()
  } finally {
    created.mockRestore()
  }
})

it('retries a thrown transport failure before rejecting', async () => {
  const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:transport')
  try {
    const runtime = await SlotTestRuntime.create()
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-transport'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ ok: true, value: { attachment, data: Uint8Array.of(1) } })
    const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: read } })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    await expect(cache.resolve(sessionId, attachment)).resolves.toBe('blob:transport')
    expect(read).toHaveBeenCalledTimes(2)
    reference.release()
    await runtime.dispose()
  } finally {
    created.mockRestore()
  }
})
