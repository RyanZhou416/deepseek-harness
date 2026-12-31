// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { ImageLightbox } from '../src/client/ImageLightbox.tsx'
import { Menu } from '../src/client/Menu.tsx'

afterEach(cleanup)

const labels = { dialog: '原图预览', close: '关闭原图预览' }

describe('ImageLightbox', () => {
  it('focuses its close control, closes by button and Escape, and restores focus', () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const onClose = vi.fn()
    const view = render(<ImageLightbox src="blob:original" alt="原图" labels={labels} onClose={onClose} />)
    const close = view.getByRole('button', { name: '关闭原图预览' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(close, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(window, { key: 'a' })
    expect(onClose).not.toHaveBeenCalled()
    const outerKey = vi.fn()
    document.body.addEventListener('keydown', outerKey)
    try {
      fireEvent.keyDown(close, { key: 'Escape' })
      expect(outerKey).not.toHaveBeenCalled()
    } finally { document.body.removeEventListener('keydown', outerKey) }
    fireEvent.click(close)
    expect(onClose).toHaveBeenCalledTimes(2)
    view.unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('tolerates a focus owner it cannot restore (no active element at mount)', () => {
    // jsdom always reports body as the fallback active element; stub the
    // element-less state a detached focus can leave.
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => null })
    try {
      const view = render(<ImageLightbox src="blob:original" alt="原图" labels={labels} onClose={vi.fn()} />)
      view.unmount()
    } finally {
      delete (document as { activeElement?: unknown }).activeElement
    }
  })

  it('closes on a mask press but not on a press over the image', () => {
    const onClose = vi.fn()
    const view = render(<ImageLightbox src="blob:original" alt="原图" labels={labels} onClose={onClose} />)
    fireEvent.mouseDown(view.getByRole('img'))
    expect(onClose).not.toHaveBeenCalled()
    const mask = document.querySelector('[aria-hidden="true"]') as HTMLElement
    fireEvent.mouseDown(mask)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('zooms with the wheel and pans by dragging while zoomed', () => {
    const view = render(<ImageLightbox src="blob:original" alt="原图" labels={labels} onClose={vi.fn()} />)
    const image = view.getByRole('img')
    const viewport = image.parentElement as HTMLElement
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0,
      toJSON: () => ({}),
    })

    fireEvent.doubleClick(image)
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(2)')
    fireEvent.doubleClick(image)
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)')

    fireEvent.wheel(viewport, { deltaY: -100 })
    expect(image.style.transform).toContain('scale(1.25)')

    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 180, clientY: 160 })
    fireEvent.pointerUp(viewport, { pointerId: 1 })
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(1.25)')

    fireEvent.pointerDown(viewport, { pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 180, clientY: 160 })
    fireEvent.pointerUp(image, { pointerId: 1 })
    expect(image.style.transform).toBe('translate3d(80px, 60px, 0) scale(1.25)')

    fireEvent.doubleClick(image)
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)')

    fireEvent.wheel(viewport, { deltaY: -100 })
    fireEvent.wheel(viewport, { deltaY: 100 })
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)')
  })

  it('closes on a blank press and ignores a drag before zoom', () => {
    const onClose = vi.fn()
    const view = render(<ImageLightbox src="blob:original" alt="原图" labels={labels} onClose={onClose} />)
    const image = view.getByRole('img')
    const viewport = image.parentElement as HTMLElement

    fireEvent.pointerDown(viewport, { pointerId: 1, clientX: 10, clientY: 10 })
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 80, clientY: 60 })
    fireEvent.pointerCancel(viewport, { pointerId: 1 })
    expect(image.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)')

    fireEvent.mouseDown(viewport)
    expect(onClose).toHaveBeenCalledTimes(1)
    const stage = view.getByRole('dialog').firstElementChild as HTMLElement
    fireEvent.mouseDown(stage)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('displays placeholderSrc immediately and upgrades to full src when loaded', () => {
    const instances: Array<{ src: string; decoding: string; onload: (() => void) | null; onerror: (() => void) | null }> = []
    class FakeImage {
      src = ''
      decoding = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() { instances.push(this) }
    }
    vi.stubGlobal('Image', FakeImage)
    try {
      const view = render(
        <ImageLightbox src="blob:original" placeholderSrc="blob:thumb" alt="原图" labels={labels} onClose={vi.fn()} />,
      )
      const image = view.getByRole('img')
      expect(image.getAttribute('src')).toBe('blob:thumb')
      expect(image.getAttribute('decoding')).toBe('async')
      expect(instances).toHaveLength(1)
      expect(instances[0]?.src).toBe('blob:original')
      expect(instances[0]?.decoding).toBe('async')
      act(() => { instances[0]?.onload?.() })
      expect(image.getAttribute('src')).toBe('blob:original')
      view.unmount()
      expect(instances[0]?.onload).toBeNull()

      // Late settlement after unmount does not update state.
      const view2 = render(
        <ImageLightbox src="blob:original-2" placeholderSrc="blob:thumb-2" alt="原图2" labels={labels} onClose={vi.fn()} />,
      )
      const savedOnload = instances[1]?.onload
      view2.unmount()
      act(() => { savedOnload?.() })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it('leaves Escape to an open context menu before closing the image', () => {
  const onClose = vi.fn()
  const view = render(<ImageLightbox src="blob:original" alt="Image" labels={labels} onClose={onClose} />)
  const menu = document.createElement('div')
  menu.setAttribute('role', 'menu')
  menu.tabIndex = 0
  document.body.append(menu)
  menu.focus()
  try {
    fireEvent.keyDown(view.getByRole('button'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  } finally { menu.remove() }
  fireEvent.keyDown(view.getByRole('button'), { key: 'Escape' })
  expect(onClose).toHaveBeenCalledOnce()
})

it('leaves Tab and Escape to the search controls in a portaled image menu', () => {
  const onClose = vi.fn()
  function Preview() {
    const [point, setPoint] = useState<{ x: number; y: number }>()
    return <>
      <ImageLightbox src="blob:original" alt="Image" labels={labels} onClose={onClose}
        contextMenuProps={{ tabIndex: 0, onContextMenu: (event) => {
          event.preventDefault()
          setPoint({ x: event.clientX, y: event.clientY })
        } }} />
      <Menu open={point !== undefined} anchor={null} anchorPoint={point} portal contextual
        search={{ label: 'Search actions', clearLabel: 'Clear search', value: '', onChange: () => {} }}
        items={[{ id: 'copy', label: 'Copy image' }]} onClose={() => { setPoint(undefined) }} />
    </>
  }
  const view = render(<Preview />)
  const image = view.getByRole('img')
  image.focus()
  fireEvent.contextMenu(image)
  const search = view.getByRole('searchbox', { name: 'Search actions' })
  const clear = view.getByRole('button', { name: 'Clear search' })
  expect(document.activeElement).toBe(search)
  expect(fireEvent.keyDown(search, { key: 'Tab' })).toBe(true)
  clear.focus()
  fireEvent.keyDown(clear, { key: 'Tab' })
  expect(document.activeElement).toBe(view.getByRole('menuitem', { name: 'Copy image' }))
  clear.focus()
  fireEvent.keyDown(clear, { key: 'Escape' })
  expect(view.queryByRole('searchbox')).toBeNull()
  expect(document.activeElement).toBe(image)
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.keyDown(image, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledOnce()
})
