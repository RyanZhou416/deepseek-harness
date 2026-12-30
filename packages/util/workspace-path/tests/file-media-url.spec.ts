import { describe, expect, it } from 'vitest'
import { attachmentMediaUrl, fileMediaUrl, filePreviewMediaUrl } from '../src/index.ts'

describe('fileMediaUrl', () => {
  it.each(['/work/测试 文件#100%.png', 'C:\\work\\测试 文件.png'])(
    'preserves the decoded native path %s under a mounted application', (path) => {
      const url = new URL(fileMediaUrl('https://host/tools/dsh/', path)!)
      expect(url.pathname).toBe('/tools/dsh/api/file')
      expect(url.searchParams.get('path')).toBe(path)
    },
  )
  it.each(['image.png', '//host/image.png', '\\\\host\\image.png', '/work/\u0000.png', '/work/\n.png'])(
    'rejects a non-local or invalid path %s', (path) => {
      expect(fileMediaUrl('https://host/', path)).toBeUndefined()
    },
  )
  it.each(['dsh-app://app/', 'dsh-app://app/index.html'])(
    'serves decoded native paths through the Desktop application %s', (base) => {
      for (const path of ['/work/测试 文件#100%.png', 'C:\\work\\测试 文件.png']) {
        const url = new URL(fileMediaUrl(base, path)!)
        expect(url.href.split('?')[0]).toBe('dsh-app://app/api/file')
        expect(url.searchParams.get('path')).toBe(path)
      }
    },
  )
  it.each(['file:///app/', 'dsh-app://shell/', 'dsh-app://app.example/', 'dsh-app://app:80/',
    'dsh-app://user@app/', 'dsh-app://app@other/', 'about:blank'])(
    'rejects an unsupported application base %s', (base) => {
      expect(fileMediaUrl(base, '/work/image.png')).toBeUndefined()
    },
  )
})

describe('filePreviewMediaUrl & attachmentMediaUrl', () => {
  it('builds clamped preview URLs for valid paths and rejects invalid inputs', () => {
    const url = new URL(filePreviewMediaUrl('https://host/dsh/', 'C:\\work\\4k.png', 1200)!)
    expect(url.pathname).toBe('/dsh/api/file')
    expect(url.searchParams.get('path')).toBe('C:\\work\\4k.png')
    expect(url.searchParams.get('preview')).toBe('1')
    expect(url.searchParams.get('w')).toBe('1200')
    expect(new URL(filePreviewMediaUrl('https://host/', '/a.png', 99999)!).searchParams.get('w')).toBe('2400')
    expect(new URL(filePreviewMediaUrl('https://host/', '/a.png', 10)!).searchParams.get('w')).toBe('64')
    expect(filePreviewMediaUrl('https://host/', 'relative.png')).toBeUndefined()
  })

  it('builds authenticated immutable attachment URLs and rejects malformed ids or bases', () => {
    const id = `sha256:${'a'.repeat(64)}`
    const full = new URL(attachmentMediaUrl('https://host/dsh/', id, 'image/png')!)
    expect(full.pathname).toBe('/dsh/api/attachment')
    expect(full.searchParams.get('id')).toBe(id)
    expect(full.searchParams.get('type')).toBe('image/png')
    expect(full.searchParams.get('w')).toBeNull()

    const thumb = new URL(attachmentMediaUrl('dsh-app://app/', id, 'image/png', 512)!)
    expect(thumb.href.split('?')[0]).toBe('dsh-app://app/api/attachment')
    expect(thumb.searchParams.get('w')).toBe('512')

    expect(attachmentMediaUrl('https://host/', `sha256-${'a'.repeat(64)}`, 'image/png')).toBeUndefined()
    expect(attachmentMediaUrl('https://host/', '../escape', 'image/png')).toBeUndefined()
    expect(attachmentMediaUrl('file:///app/', id, 'image/png')).toBeUndefined()
  })
})
