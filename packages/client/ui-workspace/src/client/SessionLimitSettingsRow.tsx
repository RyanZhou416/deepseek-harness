/** General settings row controlling how many Sessions show when a Workspace expands. */
import { type ChangeEvent, type KeyboardEvent, useCallback, useState } from 'react'
import clsx from 'clsx'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { DEFAULT_INITIAL_VISIBLE_SESSIONS } from '../defaults.ts'
import css from './SessionLimitSettingsRow.module.css'

/** Host `ui-workspace` field this General settings row edits. */
export interface WorkspaceSessionLimitSettings {
  /** Non-blank Sessions shown per expanded Workspace; `0` expands all Sessions. */
  initialVisibleSessions: number
}

/** Accepted settings snapshot and writer supplied by the plugin. */
export interface SessionLimitSettingsRowInjected {
  hooks: {
    /** Host configuration form snapshot for `ui-workspace`. */
    workspaceSettings: HostObservable<ConfigFormSnapshot<WorkspaceSessionLimitSettings>>
  }
  /**
   * Persist the requested initial visible Session count.
   * @param count - non-negative integer; `0` expands all Sessions.
   * @returns whether the Host accepted the value; transport failures reject.
   */
  setInitialVisibleSessions(count: number): Promise<boolean>
}

/**
 * Render the numeric input for initial visible Sessions per Workspace (`0` shows all).
 * @param props - settings snapshot hook, writer callback, and localized copy.
 * @returns the General → Display settings row.
 */
export function SessionLimitSettingsRow({ useWorkspaceSettings, setInitialVisibleSessions, t }:
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'workspace'>
  & InjectFace<SessionLimitSettingsRowInjected>) {
  const settings = useWorkspaceSettings(snapshot => snapshot)
  const accepted = settings.value?.initialVisibleSessions ?? DEFAULT_INITIAL_VISIBLE_SESSIONS
  const [draft, setDraft] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const disabled = settings.status !== 'ready' || !settings.writable

  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const next = event.target.value
    setDraft(next)
    setFailed(false)
    const trimmed = next.trim()
    if (!/^\d+$/.test(trimmed)) return
    const parsed = Number.parseInt(trimmed, 10)
    if (!Number.isSafeInteger(parsed) || parsed === accepted) return
    void setInitialVisibleSessions(parsed).then((ok) => {
      if (ok) return
      setFailed(true)
      setDraft(null)
    }, () => {
      setFailed(true)
      setDraft(null)
    })
  }, [accepted, setInitialVisibleSessions])

  const onBlur = useCallback((): void => {
    setDraft(null)
  }, [])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Escape') {
      setDraft(null)
      setFailed(false)
      event.currentTarget.blur()
    }
  }, [])

  return (
    <div className={css.row}>
      <div className={css.text}>
        <div className={css.title}>{t('settings.initialVisibleSessions.title')}</div>
        <div className={css.description}>{t('settings.initialVisibleSessions.description')}</div>
        {failed && <div role="alert" className={css.error}>{t('settings.initialVisibleSessions.error')}</div>}
      </div>
      <Input
        className={clsx(css.input)}
        type="number"
        min={0}
        step={1}
        inputMode="numeric"
        aria-label={t('settings.initialVisibleSessions.title')}
        value={draft ?? String(accepted)}
        disabled={disabled}
        onChange={onChange}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
    </div>
  )
}
