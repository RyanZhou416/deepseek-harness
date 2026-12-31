import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import sharp from 'sharp'
import { LocalAttachmentStore } from '../src/index.ts'
import { ImagePreviewWorkerPool } from '../src/preview-worker-pool.ts'

async function makeLargePng(width: number, height: number): Promise<Buffer> {
  // Generate pseudo-random structured pixels so the encoded PNG exceeds 128 KiB.
  const channels = 3
  const raw = Buffer.alloc(width * height * channels)
  let seed = 0x12345678
  for (let i = 0; i < raw.length; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    raw[i] = (seed >>> 24) & 0xff
    raw[i + 1] = (seed >>> 16) & 0xff
    raw[i + 2] = (seed >>> 8) & 0xff
  }
  return sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 1 }).toBuffer()
}

describe('ImagePreviewWorkerPool & LocalAttachmentStore fast binary reads', () => {
  let dir: string
  const contexts: Context[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-preview-pool-'))
  })

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    await rm(dir, { recursive: true, force: true })
  })

  it('renders downscaled WebP previews off the main thread with memory and disk cache hits', async () => {
    const largePng = await makeLargePng(1600, 900)
    expect(largePng.byteLength).toBeGreaterThan(128 * 1024)
    const imagePath = join(dir, 'scene-4k.png')
    await writeFile(imagePath, largePng)

    const cacheDir = join(dir, 'cache')
    const pool1 = new ImagePreviewWorkerPool(cacheDir, 2)
    try {
      const first = await pool1.renderPreview(imagePath, { maxWidth: 800, version: 'v1' })
      expect(first).toBeDefined()
      expect(first?.mediaType).toBe('image/webp')
      expect(first!.data.byteLength).toBeLessThan(largePng.byteLength)
      const meta = await sharp(first!.data).metadata()
      expect(meta.format).toBe('webp')
      expect(meta.width).toBe(800)

      // Memory LRU hit returns identical cached bytes.
      const memHit = await pool1.renderPreview(imagePath, { maxWidth: 800, version: 'v1' })
      expect(memHit?.data).toBe(first?.data)
    } finally {
      await pool1.dispose()
    }

    // Fresh pool pointing at the same disk cache directory hits the persisted .webp file.
    const pool2 = new ImagePreviewWorkerPool(cacheDir, 1)
    try {
      const diskHit = await pool2.renderPreview(imagePath, { maxWidth: 800, version: 'v1' })
      expect(diskHit?.mediaType).toBe('image/webp')
      const meta = await sharp(diskHit!.data).metadata()
      expect(meta.width).toBe(800)
    } finally {
      await pool2.dispose()
    }
  })

  it('skips previews for small files and serves raw & thumbnail binaries via LocalAttachmentStore', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const store = new LocalAttachmentStore(ctx, { dshHome: join(dir, 'dsh-home') })

    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    }).png().toBuffer()
    const tinyPath = join(dir, 'tiny.png')
    await writeFile(tinyPath, tinyPng)
    expect(await store.renderPreview(tinyPath, { maxWidth: 800, version: 'v1' })).toBeUndefined()

    const largePng = await makeLargePng(1400, 800)
    const saved = await store.saveImage({ data: new Uint8Array(largePng), mediaType: 'image/png', name: 'capture.png' })

    const original = await store.readAttachmentBinary(saved.attachmentId, saved.mediaType)
    expect(original).toBeDefined()
    expect(original?.mediaType).toBe(saved.mediaType)
    expect(original?.data.byteLength).toBe(saved.bytes)

    const thumb = await store.readAttachmentBinary(saved.attachmentId, saved.mediaType, { maxWidth: 512 })
    expect(thumb).toBeDefined()
    expect(thumb?.mediaType).toBe('image/webp')
    const meta = await sharp(thumb!.data).metadata()
    expect(meta.width).toBe(512)

    // Large image saveImage (>= 64 KiB) and readImageRequest run through the worker pool
    // while preserving exact AttachmentError codes on invalid inputs.
    const requestImg = await store.readImageRequest(saved, {
      width: 512,
      height: 512,
      maxImageBytes: 256 * 1024,
      imageTargetBytes: 128 * 1024,
    })
    expect(requestImg.width).toBeLessThanOrEqual(512)
    expect(requestImg.data.byteLength).toBeLessThanOrEqual(256 * 1024)

    const bogusLarge = new Uint8Array(70 * 1024)
    await expect(store.saveImage({ data: bogusLarge, mediaType: 'image/png' }))
      .rejects.toMatchObject({ name: 'AttachmentError' })

    // Prewarm spawns at most one idle worker and is idempotent when already warm.
    const pool = new ImagePreviewWorkerPool(join(dir, 'prewarm-cache'), 1)
    try {
      pool.prewarm()
      pool.prewarm()
      await pool.readFile(tinyPath, 1024 * 1024)
    } finally {
      await pool.dispose()
    }
  })
})
