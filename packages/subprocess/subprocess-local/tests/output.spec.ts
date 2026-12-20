import { describe, expect, it } from 'vitest'
import { OutputCollector } from '../src/output.ts'

describe('OutputCollector UTF-8 boundary decoding', () => {
  it('skips orphaned UTF-8 continuation bytes after head trimming in finalize() and readFrom()', () => {
    // Each Chinese character is 3 UTF-8 bytes: 设(3) 计(3) 文(3) 档(3) = 12 bytes + ".md"(3) = 15 bytes.
    const payload = Buffer.from('设计文档.md', 'utf8')
    expect(payload.length).toBe(15)

    // Cut 1 byte and 2 bytes into the first character "设": both must skip the partial character cleanly.
    for (const cap of [14, 13]) {
      const buf = new OutputCollector(cap, 'stdout', undefined)
      buf.push(payload)
      const fromZero = buf.readFrom(0)
      expect(fromZero.lossy).toBe(true)
      expect(fromZero.text).toBe('计文档.md')
      expect(fromZero.text).not.toContain('\uFFFD')

      const atWindowStart = buf.readFrom(15 - cap)
      expect(atWindowStart.lossy).toBe(false)
      expect(atWindowStart.text).toBe('计文档.md')

      const final = buf.finalize()
      expect(final.truncated).toBe(true)
      expect(final.text).toBe('计文档.md')
      expect(final.text).not.toContain('\uFFFD')
    }

    // 4-byte emoji cut after 1, 2, or 3 bytes skips up to 3 continuation bytes cleanly.
    const emojiPayload = Buffer.from('🚀ok', 'utf8')
    expect(emojiPayload.length).toBe(6)
    for (const cap of [5, 4, 3]) {
      const buf = new OutputCollector(cap, 'stdout', undefined)
      buf.push(emojiPayload)
      const final = buf.finalize()
      expect(final.truncated).toBe(true)
      expect(final.text).toBe('ok')
      expect(final.text).not.toContain('\uFFFD')
    }
  })

  it('keeps non-truncated output verbatim without stripping bytes', () => {
    const buf = new OutputCollector(64, 'stdout', undefined)
    buf.push(Buffer.from('设计文档.md', 'utf8'))
    expect(buf.readFrom(0).text).toBe('设计文档.md')
    expect(buf.finalize()).toEqual({ text: '设计文档.md', truncated: false })
  })
})
