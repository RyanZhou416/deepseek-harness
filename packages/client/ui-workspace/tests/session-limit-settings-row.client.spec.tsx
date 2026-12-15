// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  SessionLimitSettingsRow,
  type WorkspaceSessionLimitSettings,
} from '../src/client/SessionLimitSettingsRow.tsx'

const t = makeTranslate(zh, commonZh)
const runtimeProps = {} as PropsRuntime<'settings.general.group.display.item'>

function ready(value?: WorkspaceSessionLimitSettings, writable = true): ConfigFormSnapshot<WorkspaceSessionLimitSettings> {
  return { status: 'ready', value, base: undefined, user: undefined, revision: 1, writable }
}

function mountRow(
  initial: ConfigFormSnapshot<WorkspaceSessionLimitSettings> = ready({ initialVisibleSessions: 5 }),
  setInitialVisibleSessions: (count: number) => Promise<boolean> = vi.fn(async () => true),
) {
  const store = createSnapshotStore(initial)
  render(
    <SessionLimitSettingsRow
      {...runtimeProps}
      t={t}
      useWorkspaceSettings={bindSnapshotSelector(store)}
      setInitialVisibleSessions={setInitialVisibleSessions}
    />,
  )
  return { store, setInitialVisibleSessions }
}

afterEach(cleanup)

describe('SessionLimitSettingsRow', () => {
  it('renders the accepted count, falls back to 5 when omitted, and disables while loading or read-only', () => {
    const { store } = mountRow(ready(undefined, true))
    const input = screen.getByLabelText(zh['settings.initialVisibleSessions.title']) as HTMLInputElement
    expect(input.value).toBe('5')
    expect(input.disabled).toBe(false)

    act(() => { store.set({ status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }) })
    expect(input.disabled).toBe(true)

    act(() => { store.set(ready({ initialVisibleSessions: 0 }, false)) })
    expect(input.value).toBe('0')
    expect(input.disabled).toBe(true)
    expect(en['settings.initialVisibleSessions.title']).toBe('Initial sessions per workspace')
  })

  it('persists valid non-negative integers including 0 and ignores empty, invalid, unchanged, or unsafe drafts', async () => {
    const set = vi.fn(async () => true)
    const { store } = mountRow(ready({ initialVisibleSessions: 5 }), set)
    const input = screen.getByLabelText(zh['settings.initialVisibleSessions.title']) as HTMLInputElement

    // Empty or non-numeric draft stays local without writing and restores on blur.
    fireEvent.change(input, { target: { value: '' } })
    expect(input.value).toBe('')
    expect(set).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(input.value).toBe('5')

    // Unchanged value or unsafe integer does not write.
    fireEvent.change(input, { target: { value: '5' } })
    fireEvent.change(input, { target: { value: '99999999999999999999' } })
    expect(set).not.toHaveBeenCalled()

    // Typing 0 commits immediately to expand all Sessions.
    fireEvent.change(input, { target: { value: '0' } })
    expect(set).toHaveBeenCalledWith(0)
    act(() => { store.set(ready({ initialVisibleSessions: 0 })) })

    // Enter blurs and commits the settled display; Escape resets draft and clears errors.
    input.focus()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input.value).toBe('0')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('0')
    // Unrelated keys leave the draft alone.
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.value).toBe('0')
  })

  it('reverts the draft and shows an alert when the Host refuses or rejects the write', async () => {
    const set = vi.fn(async () => false)
    mountRow(ready({ initialVisibleSessions: 5 }), set)
    const input = screen.getByLabelText(zh['settings.initialVisibleSessions.title']) as HTMLInputElement

    fireEvent.change(input, { target: { value: '12' } })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(input.value).toBe('5')

    set.mockRejectedValueOnce(new Error('transport failed'))
    fireEvent.change(input, { target: { value: '8' } })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(input.value).toBe('5')
  })
})
