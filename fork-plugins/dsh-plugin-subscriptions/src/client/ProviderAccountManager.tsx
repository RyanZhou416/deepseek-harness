import { useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { AccountPreferences, ProviderPreferences } from '../provider-settings.js'
import type { SubscriptionProvider } from './SubscriptionsSection.js'
import type { SubscriptionsKey } from './locales.js'
import { callSubscriptionsAuth } from './subscriptions-rpc.js'
import { accountPoolSelection, mergeAccountChanges, mergeLatestAccounts, showsUsageFloorWaiver, unlistedPoolModels } from './account-preferences.js'
import type { AccountCatalogRow, ModelPoolAccount } from './account-preferences.js'
import { ProviderModelEditor } from './ProviderModelEditor.js'
import type { ModelPoolEditing, ProviderModelEditorHandle } from './ProviderModelEditor.js'

interface Catalog { settings: ProviderPreferences; accounts: AccountCatalogRow[] }
interface Props {
  provider: SubscriptionProvider
  name: string
  rpc: ConnectionHandle['rpc']
  t: (key: SubscriptionsKey, params?: Record<string, unknown>) => string
  onClose: () => void
}
const border = '1px solid var(--dsw-alias-border-l2)'
const control: CSSProperties = {
  font: 'inherit', color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)',
  border, borderRadius: 8, padding: '7px 12px', minWidth: 0,
}
const button: CSSProperties = { ...control, cursor: 'pointer' }
const hint: CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-tertiary)' }
const stack: CSSProperties = { display: 'grid', gap: 12, minWidth: 0 }
const actions: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }

/** Native top-layer dialog provides keyboard containment, Escape and focus restoration. */
export function ProviderAccountManager({ provider, name, rpc, t, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const description = useId()
  const [catalog, setCatalog] = useState<Catalog>()
  const [changes, setChanges] = useState<Record<string, AccountPreferences>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [modelsDirty, setModelsDirty] = useState(false)
  const [autoResetCredits, setAutoResetCredits] = useState<boolean>()
  const alive = useRef(true)
  const saveLock = useRef(false)
  const editor = useRef<ProviderModelEditorHandle>(null)
  useEffect(() => {
    alive.current = true
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    return () => {
      alive.current = false
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  useEffect(() => {
    let current = true
    setLoading(true)
    setError('')
    // The cached answer is what the dialog shows, immediately; the requested
    // provider's if-needed revalidation runs behind it and replaces the view
    // when it lands. A failed revalidation keeps the cached catalog on screen,
    // because the node half retains the previous values with its metadata.
    void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider }).then(data => {
      if (!current) return
      setCatalog(data)
      setLoading(false)
      void callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider, refresh: true }).then(refreshed => {
        if (current) setCatalog(refreshed)
      }).catch(() => { /* the cached catalog stays; the node half reports its own state */ })
    }).catch(error => {
      if (!current) return
      setError(t('accountsLoadFailed', { message: error instanceof Error ? error.message : String(error) }))
      setLoading(false)
    })
    return () => { current = false }
  }, [provider, rpc, attempt])

  function edit(key: string, next: AccountPreferences) {
    setChanges(current => ({ ...current, [key]: next }))
  }
  /** One account's pool preferences: this dialog's draft over the loaded catalog. */
  function poolPreferences(key: string): AccountPreferences {
    return changes[key] ?? catalog?.settings.accounts?.[key] ?? {}
  }
  /** Accounts the model list offers a pool checkbox for, aliased as the account rows show them. */
  const poolAccounts: ModelPoolAccount[] = (catalog?.accounts ?? []).map(account => ({
    key: account.key,
    label: poolPreferences(account.key).alias ?? account.label,
    models: account.models,
  }))
  /** One account's current pool selection, over the models its own catalog reports. */
  function poolSelection(key: string): ReadonlySet<string> {
    const account = catalog?.accounts.find(entry => entry.key === key)
    return accountPoolSelection(poolPreferences(key), account?.models ?? [])
  }
  /** Record one model's pool membership for one account. */
  function togglePoolModel(key: string, model: string): void {
    const selected = new Set(poolSelection(key))
    if (selected.has(model)) selected.delete(model)
    else selected.add(model)
    edit(key, { ...poolPreferences(key), poolModels: [...selected] })
  }
  /**
   * The pool membership the model list carries. The list is the only place a model is
   * listed, so each account's membership is edited on that model's own row.
   */
  const pool: ModelPoolEditing | undefined = catalog === undefined ? undefined : {
    accounts: poolAccounts,
    selectionOf: poolSelection,
    toggle: togglePoolModel,
    unlisted: unlistedPoolModels(poolAccounts, poolSelection),
  }
  /**
   * One submit for both drafts: the model editor's (visibility, effort,
   * speed, context, tools) and this dialog's account edits. A failure keeps the
   * dialog open with every edit intact.
   */
  async function save() {
    if (saveLock.current) return
    // An invalid model draft (e.g. a malformed context window) blocks the
    // whole submit; the editor shows the reason next to the field.
    const models = editor.current === null ? { efforts: [], speeds: [] } : editor.current.collect()
    if (models === undefined) return
    saveLock.current = true
    setSaving(true)
    setSaveError('')
    let savedModels = 0
    try {
      for (const { model, effort } of models.efforts) {
        await callSubscriptionsAuth(rpc, 'setModelDefault', { provider, model, ...(effort ? { effort } : {}) })
        savedModels++
        if (!alive.current) return
      }
      for (const { model, tier } of models.speeds) {
        await callSubscriptionsAuth(rpc, 'setSpeed', { provider, model, tier })
        savedModels++
        if (!alive.current) return
      }
      // Re-read before writing: another client may have saved since this
      // dialog loaded, and a stale snapshot must never be written back.
      const latest = await callSubscriptionsAuth<Catalog>(rpc, 'providerSettings', { provider })
      if (!alive.current) return
      const base = models.settings === undefined ? latest.settings : mergeLatestAccounts(models.settings, latest.settings)
      const settings = mergeAccountChanges(base, changes)
      if (autoResetCredits !== undefined) settings.autoResetCredits = autoResetCredits
      await callSubscriptionsAuth(rpc, 'setProviderSettings', { provider, settings })
      if (alive.current) onClose()
    } catch (error) {
      if (alive.current) {
        const message = error instanceof Error ? error.message : String(error)
        setSaveError((savedModels ? t('modelsPartialSave') + ' ' : '') + t('accountsSaveFailed', { message }))
      }
    } finally {
      saveLock.current = false
      if (alive.current) setSaving(false)
    }
  }
  return <dialog ref={dialog} aria-labelledby={title} aria-describedby={description}
    onCancel={event => { if (saveLock.current) event.preventDefault() }} onClose={onClose}
    style={{ width: 620, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100dvh - 32px)', boxSizing: 'border-box',
      padding: 0, border, borderRadius: 16, color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-bg-layer-1)', boxShadow: '0 20px 70px #0004', overflow: 'auto' }}>
    <div style={{ ...stack, padding: 20 }}>
      <header style={{ ...actions, justifyContent: 'space-between' }}>
        <h2 id={title} style={{ margin: 0, fontSize: 18 }}>{t('accountsTitle', { provider: name })}</h2>
        <button type="button" autoFocus style={button} disabled={saving} onClick={onClose}>{t('accountsClose')}</button>
      </header>
      <p id={description} style={hint}>{t('accountsHint')}</p>
      {error && <p role="alert" style={{ ...hint, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</p>}
      {loading && <p role="status" style={hint}>{t('accountsLoading')}</p>}
      {!loading && !catalog && <button type="button" style={button} onClick={() => setAttempt(value => value + 1)}>{t('accountsRetry')}</button>}
      {catalog && <fieldset disabled={saving || loading} style={{ ...stack, border: 0, margin: 0, padding: 0 }}>
        {provider === 'codex' && <div style={{ ...stack, gap: 6, border, borderRadius: 12, padding: 14 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
            <input type="checkbox" checked={autoResetCredits ?? catalog.settings.autoResetCredits ?? false}
              onChange={event => setAutoResetCredits(event.target.checked)} />
            {t('accountsAutoResetCredits')}
          </label>
          <p style={hint}>{t('accountsAutoResetCreditsHint')}</p>
        </div>}
        {catalog.accounts.length === 0 && <p style={hint}>{t('accountsEmpty')}</p>}
        {catalog.accounts.map(account => {
          const preferences = changes[account.key] ?? catalog.settings.accounts?.[account.key] ?? {}
          return <fieldset key={account.key} style={{ ...stack, border, borderRadius: 12, padding: 14, margin: 0 }}>
            <legend style={{ padding: '0 6px', fontWeight: 600, fontSize: 14, overflowWrap: 'anywhere', maxWidth: '100%' }}>{account.label}</legend>
            {account.unavailable && <p style={hint}>{t('accountsCatalogUnavailable')}</p>}
            <label style={{ ...stack, gap: 6 }}>
              <span style={{ fontSize: 12 }}>{t('accountsAlias')}</span>
              <input style={control} value={preferences.alias ?? ''} placeholder={account.label}
                onChange={event => {
                  const next = { ...preferences }
                  if (event.target.value.trim()) next.alias = event.target.value
                  else delete next.alias
                  edit(account.key, next)
                }} />
            </label>
            <label><input type="checkbox" checked={preferences.poolEnabled !== false}
              onChange={event => edit(account.key, { ...preferences, poolEnabled: event.target.checked })} /> {t('accountsPoolEnabled')}</label>
            {showsUsageFloorWaiver(provider) && <>
              <label><input type="checkbox" checked={preferences.ignoreUsageFloor === true}
                onChange={event => edit(account.key, { ...preferences, ignoreUsageFloor: event.target.checked })} /> {t('accountsIgnoreUsageFloor')}</label>
              <p style={hint}>{t('accountsIgnoreUsageFloorHint')}</p>
            </>}
            <label><input type="checkbox" checked={preferences.independentEntry === true}
              onChange={event => edit(account.key, { ...preferences, independentEntry: event.target.checked })} /> {t('accountsIndependent')}</label>
            <p style={hint}>{t('accountsIndependentHint')}</p>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{t('accountsModels')}</span>
            <label><input type="checkbox" checked={preferences.poolModels === undefined} onChange={event => {
              const next = { ...preferences }
              if (event.target.checked) delete next.poolModels
              else next.poolModels = account.models.map(model => model.id)
              edit(account.key, next)
            }} /> {t('accountsModelsAutomatic')}</label>
            <p style={hint}>{t('accountsModelsHint')}</p>
            <div style={actions}>
              <button type="button" style={button} onClick={() => edit(account.key, { ...preferences, poolModels: account.models.map(model => model.id) })}>{t('modelsSelectAll')}</button>
              <button type="button" style={button} onClick={() => edit(account.key, { ...preferences, poolModels: [] })}>{t('modelsSelectNone')}</button>
            </div>
          </fieldset>
        })}
      </fieldset>}
      <ProviderModelEditor ref={editor} provider={provider} rpc={rpc} t={t} disabled={saving} onDirtyChange={setModelsDirty} pool={pool} />
      <footer style={{ ...stack, gap: 8, borderTop: border, padding: '14px 0 0',
        position: 'sticky', bottom: 0, background: 'var(--dsw-alias-bg-layer-1)' }}>
        {saveError && <p role="alert" style={{ ...hint, color: 'var(--dsw-alias-state-error-primary)' }}>{saveError}</p>}
        <div style={{ ...actions, justifyContent: 'flex-end' }}>
          <button type="button" style={button} disabled={saving} onClick={onClose}>{t('cancel')}</button>
          <button type="button" style={{ ...button, fontWeight: 600 }} disabled={loading || saving || (!Object.keys(changes).length && !modelsDirty && autoResetCredits === undefined)}
            onClick={() => { void save() }}>{saving ? t('modelDefaultsSaving') : t('modelsSave')}</button>
        </div>
      </footer>
    </div>
  </dialog>
}
