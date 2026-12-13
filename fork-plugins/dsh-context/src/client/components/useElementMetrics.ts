import { useEffect, useRef, useState, type RefObject } from 'react'

export interface ElementSize {
  width: number
  height: number
}

export interface ScrollMetrics extends ElementSize {
  scrollTop: number
  scrollLeft: number
  measured: boolean
}

const EMPTY_SIZE: ElementSize = { width: 0, height: 0 }
const EMPTY_METRICS: ScrollMetrics = { width: 0, height: 0, scrollTop: 0, scrollLeft: 0, measured: false }

export type SizeMode = 'client' | 'content'

function pxOf(value: string): number {
  return Number.parseFloat(value) || 0
}

function contentSizeOf(el: HTMLElement): ElementSize {
  const rect = el.getBoundingClientRect()
  const style = getComputedStyle(el)
  const padX = pxOf(style.paddingLeft) + pxOf(style.paddingRight)
  const padY = pxOf(style.paddingTop) + pxOf(style.paddingBottom)
  return { width: Math.round(rect.width - padX), height: Math.round(rect.height - padY) }
}

/** True when the runtime provides a native ResizeObserver that delivers an initial observation automatically. */
export function hasNativeResizeObserver(): boolean {
  return typeof ResizeObserver === 'function'
    && Function.prototype.toString.call(ResizeObserver).includes('[native code]')
}

export function useElementSize(
  ref: RefObject<HTMLElement | null>,
  mode: SizeMode = 'client',
  enabled = true,
): ElementSize {
  const [size, setSize] = useState<ElementSize>(EMPTY_SIZE)
  useEffect(() => {
    if (!enabled) {
      setSize(prev => (prev.width === 0 && prev.height === 0 ? prev : EMPTY_SIZE))
      return undefined
    }
    const el = ref.current
    /* v8 ignore next 1 */
    if (el === null) return undefined
    const apply = (next: ElementSize): void => {
      setSize(prev => (prev.width === next.width && prev.height === next.height ? prev : next))
    }
    const sync = (): void => {
      apply(mode === 'content' ? contentSizeOf(el) : { width: el.clientWidth, height: el.clientHeight })
    }
    const nativeObserver = hasNativeResizeObserver()
    /* v8 ignore next 1 */
    if (!nativeObserver) sync()
    /* v8 ignore start */
    if (typeof ResizeObserver !== 'function') return undefined
    let frame = 0
    const observer = new ResizeObserver((entries) => {
      if (!nativeObserver) {
        sync()
        return
      }
      const first = entries.length > 0 ? entries[0] : undefined
      if (mode === 'content' && first !== undefined) {
        apply({ width: Math.round(first.contentRect.width), height: Math.round(first.contentRect.height) })
        return
      }
      if (frame === 0) {
        frame = requestAnimationFrame(() => {
          frame = 0
          sync()
        })
      }
    })
    observer.observe(el)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer.disconnect()
    }
    /* v8 ignore stop */
  }, [enabled, mode, ref])
  return size
}

export function useScrollMetrics(
  ref: RefObject<HTMLElement | null>,
  enabled = true,
): ScrollMetrics {
  const [metrics, setMetrics] = useState<ScrollMetrics>(EMPTY_METRICS)
  const frame = useRef(0)
  useEffect(() => {
    if (!enabled) {
      setMetrics(prev => (prev === EMPTY_METRICS ? prev : EMPTY_METRICS))
      return undefined
    }
    const el = ref.current
    /* v8 ignore next 1 */
    if (el === null) return undefined
    const sync = (): void => {
      frame.current = 0
      setMetrics(prev => (
        prev.measured
        && prev.width === el.clientWidth
        && prev.height === el.clientHeight
        && prev.scrollTop === el.scrollTop
        && prev.scrollLeft === el.scrollLeft
          ? prev
          : { width: el.clientWidth, height: el.clientHeight, scrollTop: el.scrollTop, scrollLeft: el.scrollLeft, measured: true }
      ))
    }
    const schedule = (): void => { if (frame.current === 0) frame.current = requestAnimationFrame(sync) }
    el.addEventListener('scroll', schedule, { passive: true })
    /* v8 ignore next 1 */
    if (!hasNativeResizeObserver()) sync()
    /* v8 ignore start */
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(el)
    /* v8 ignore stop */
    return () => {
      el.removeEventListener('scroll', schedule)
      if (frame.current !== 0) cancelAnimationFrame(frame.current)
      /* v8 ignore next */
      observer?.disconnect()
    }
  }, [enabled, ref])
  return metrics
}
