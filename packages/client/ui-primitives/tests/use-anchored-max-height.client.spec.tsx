// @vitest-environment jsdom
/**
 * `useAnchoredMaxHeight` clamps a bottom-anchored overlay to the space above
 * its bottom edge, keeping a 12px viewport margin that widens to the frame's
 * published `--dsh-frame-top-clearance` (the macOS window strip).
 */
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { useAnchoredMaxHeight } from '../src/client/useAnchoredMaxHeight.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.style.removeProperty('--dsh-frame-top-clearance')
})

/** Render the hook against an element whose bottom edge sits at `bottom`. */
function Probe({ cap, margin }: { cap: number; margin?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const maxHeight = useAnchoredMaxHeight(ref, cap, 0, margin)
  return <div ref={ref} data-testid="probe" data-max-height={maxHeight} />
}

/** Pin jsdom's zero-size layout to a fixed bottom edge. */
function stubBottom(bottom: number): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, bottom - 100, 200, 100),
  )
}

describe('useAnchoredMaxHeight', () => {
  it('clamps to the space above the bottom edge minus the 12px margin', () => {
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('288')
  })

  it('widens the margin to the frame top clearance when published', () => {
    document.documentElement.style.setProperty('--dsh-frame-top-clearance', '48px')
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('232')
  })

  it('keeps a caller-raised margin over a published smaller clearance', () => {
    document.documentElement.style.setProperty('--dsh-frame-top-clearance', '48px')
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={400} margin={84} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('216')
  })

  it('never exceeds the design cap', () => {
    stubBottom(300)
    const { getByTestId } = render(<Probe cap={100} />)
    expect(getByTestId('probe').dataset.maxHeight).toBe('100')
  })

  it('re-measures on external scroll events while ignoring scrolls inside the overlay itself', () => {
    let bottom = 300
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, bottom - 100, 200, 100),
    )
    const { getByTestId } = render(<Probe cap={400} />)
    const probe = getByTestId('probe')
    const inner = document.createElement('div')
    probe.append(inner)
    expect(probe.dataset.maxHeight).toBe('288')
    const callsAfterMount = spy.mock.calls.length

    // Scroll inside the overlay does not move its bottom edge and skips layout reads.
    inner.dispatchEvent(new Event('scroll', { bubbles: false }))
    expect(spy.mock.calls.length).toBe(callsAfterMount)

    // Scroll outside the overlay triggers a fresh measurement.
    bottom = 200
    document.body.dispatchEvent(new Event('scroll', { bubbles: false }))
    expect(spy.mock.calls.length).toBeGreaterThan(callsAfterMount)
  })

  it('retains the cap without measuring when the ref is unattached', () => {
    function Detached() {
      const ref = useRef<HTMLDivElement>(null)
      const maxHeight = useAnchoredMaxHeight(ref, 400, 0)
      return <div data-testid="detached" data-max-height={maxHeight} />
    }
    const { getByTestId } = render(<Detached />)
    expect(getByTestId('detached').dataset.maxHeight).toBe('400')
  })
})
