/**
 * Authenticated GET/HEAD /api/file reads bounded file responses through
 * the composed filesystem provider. Paths and MIME types do not restrict access;
 * the connection service authenticates requests before this handler. A request
 * without the current `v` version is redirected, uncached, to the versioned URL,
 * whose response is cacheable indefinitely.
 * @module @deepseek-ai/dsh-api-session-controller/media-references
 */

import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { FsError, type FileSystem } from '@deepseek-ai/dsh-fs'
import mime from 'mime-types'

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // HTML and SVG files may be opened directly on the authenticated API origin.
  'Content-Security-Policy': "sandbox; default-src 'none'",
}
const NO_STORE = { ...BASE_HEADERS, 'Cache-Control': 'private, no-store' }
// A versioned URL names one file version, so its response never changes.
const VERSIONED = { ...BASE_HEADERS, 'Cache-Control': 'private, max-age=31536000, immutable' }
const DEFAULT_PREVIEW_WIDTH = 1200
const MIN_PREVIEW_WIDTH = 64
const MAX_PREVIEW_WIDTH = 2400
const RASTER_PREVIEW_MIMES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/tiff', 'image/avif',
])
const ATTACHMENT_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u
const ATTACHMENT_MEDIA_TYPES: ReadonlySet<ImageMediaType> = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
])

function parsePreviewWidth(raw: string | null, fallback: number): number {
  if (raw === null || raw.length === 0) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(MIN_PREVIEW_WIDTH, Math.min(MAX_PREVIEW_WIDTH, Math.round(parsed)))
}

function toResponseBody(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer
  }
  return bytes.slice().buffer
}

async function serveFile(
  request: Request,
  fs: FileSystem,
  attachments: AttachmentStore,
  maxBytes: number,
): Promise<Response> {
  const fail = (status: number, text: string): Response =>
    new Response(request.method === 'HEAD' ? null : text, { status, headers: NO_STORE })
  const params = new URL(request.url).searchParams
  const path = params.get('path')
  if (path === null || path.length === 0) return fail(400, 'missing path')
  if (path.includes('\0') || !isAbsolute(path)) return fail(400, 'absolute path required')
  const wantPreview = params.get('preview') === '1'
  const previewWidth = wantPreview ? parsePreviewWidth(params.get('w'), DEFAULT_PREVIEW_WIDTH) : undefined
  try {
    const target = await fs.resolve(path, { signal: request.signal })
    const info = await fs.stat(target, request.signal)
    if (info === undefined) return fail(404, 'not found')
    if (info.type !== 'file') return fail(403, 'not a regular file')
    if (info.size !== undefined && info.size > maxBytes) return fail(413, 'file exceeds byte limit')
    if (params.get('v') !== info.version) {
      // Relative to the request URL, so deployment prefixes and the Desktop scheme are kept.
      const redirectParams = new URLSearchParams({ path, v: info.version })
      if (wantPreview) {
        redirectParams.set('preview', '1')
        redirectParams.set('w', String(previewWidth))
      }
      const location = `?${redirectParams.toString()}`
      return new Response(null, { status: 302, headers: { ...NO_STORE, Location: location } })
    }
    const detectedMime = mime.lookup(target.displayPath) || 'application/octet-stream'
    if (wantPreview && request.method === 'GET' && previewWidth !== undefined
      && RASTER_PREVIEW_MIMES.has(detectedMime) && typeof attachments.renderPreview === 'function') {
      const hostPath = fs.processPath(target)
      const preview = await attachments.renderPreview(hostPath, {
        maxWidth: previewWidth,
        version: info.version,
      }, request.signal)
      if (preview !== undefined) {
        return new Response(toResponseBody(preview.data), {
          headers: {
            ...VERSIONED,
            'Content-Type': preview.mediaType,
            'Content-Length': String(preview.data.byteLength),
          },
        })
      }
    }
    const headers: Record<string, string> = {
      ...VERSIONED,
      'Content-Type': detectedMime,
    }
    if (request.method === 'HEAD') {
      if (info.size !== undefined) headers['Content-Length'] = String(info.size)
      return new Response(null, { headers })
    }
    const bytes = await fs.readBytes(target, request.signal, maxBytes)
    headers['Content-Length'] = String(bytes.byteLength)
    return new Response(toResponseBody(bytes), { headers })
  } catch (error: unknown) {
    if (!(error instanceof FsError)) throw error
    const statuses: Partial<Record<FsError['code'], number>> = {
      FS_NOT_FOUND: 404,
      FS_NOT_REGULAR_FILE: 403,
      FS_PERMISSION_DENIED: 403,
      FS_SANDBOX_DENIED: 403,
      FS_TOO_LARGE: 413,
      FS_ABORTED: 499,
    }
    return fail(statuses[error.code] ?? 500, error.code)
  }
}

async function serveAttachment(request: Request, attachments: AttachmentStore): Promise<Response> {
  const fail = (status: number, text: string): Response =>
    new Response(request.method === 'HEAD' ? null : text, { status, headers: NO_STORE })
  const params = new URL(request.url).searchParams
  const id = params.get('id')
  const mediaType = params.get('type') as ImageMediaType | null
  if (id === null || !ATTACHMENT_ID_PATTERN.test(id)) return fail(400, 'invalid attachment id')
  if (mediaType === null || !ATTACHMENT_MEDIA_TYPES.has(mediaType)) return fail(400, 'invalid media type')
  const widthParam = params.get('w')
  const maxWidth = widthParam === null || widthParam.length === 0 ? undefined : parsePreviewWidth(widthParam, 512)
  if (typeof attachments.readAttachmentBinary !== 'function') return fail(404, 'not available')
  try {
    const payload = await attachments.readAttachmentBinary(
      id,
      mediaType,
      maxWidth === undefined ? undefined : { maxWidth },
      request.signal,
    )
    if (payload === undefined) return fail(404, 'not found')
    const headers: Record<string, string> = {
      ...VERSIONED,
      'Content-Type': payload.mediaType,
      'Content-Length': String(payload.data.byteLength),
    }
    return new Response(request.method === 'HEAD' ? null : toResponseBody(payload.data), { headers })
  } catch (error: unknown) {
    if (request.signal.aborted) return fail(499, 'ABORTED')
    if (error instanceof Error && 'code' in error && error.code === 'TOO_LARGE') return fail(413, 'too large')
    return fail(500, 'ATTACHMENT_READ_FAILED')
  }
}

/**
 * File-display contribution. The connection service supplies authentication;
 * `ctx.fs` supplies the execution world's paths, reads, and access policy.
 */
export const SessionMediaReferences = {
  inject: ['connection', 'fs', 'attachments'],
  apply(ctx: Context): void {
    const maxBytes = ctx.attachments.imageLimits.maxImageBytes
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/file',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: request => serveFile(request, ctx.fs, ctx.attachments, maxBytes),
    }), 'session-controller: /api/file')
  },
}

/**
 * Authenticated binary `GET|HEAD /api/attachment` route serving content-addressed
 * attachments (and optional off-main-thread WebP thumbnails) with immutable caching.
 */
export const SessionAttachmentMedia = {
  inject: ['connection', 'attachments'],
  apply(ctx: Context): void {
    ctx.effect(() => ctx.connection.fetch.register({
      path: '/api/attachment',
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: request => serveAttachment(request, ctx.attachments),
    }), 'session-controller: /api/attachment')
  },
}
