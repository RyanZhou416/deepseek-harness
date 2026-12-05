/**
 * The Manage dialog's account cards, mounted in jsdom: the Claude card offers
 * the usage-floor waiver, another provider's card does not, and the checked
 * value reaches the settings write. jsdom is the declared DOM fixture for this
 * tier; the spec imports it directly so a missing fixture fails here instead of
 * passing silently.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import type { ConnectionHandle, RpcResult } from '@deepseek-ai/dsh-api-remotes/client'
import { en } from '../src/client/locales.js'
import type { SubscriptionsKey } from '../src/client/locales.js'
import type { ProviderPreferences } from '../src/provider-settings.js'

// The components reach host primitives that ship CSS modules; Node needs only
// their empty class map, not a browser stylesheet loader.
const css = registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.css')
    ? { format: 'module', source: 'export default {}', shortCircuit: true }
    : nextLoad(url, context)
} })
const { ProviderAccountManager } = await import('../src/client/ProviderAccountManager.js')

/** The translate seat the dialog is handed in production. */
const t = (key: SubscriptionsKey): string => en[key]

/** A settings catalog of one account, as the node half answers `providerSettings`. */
function catalog(waiver: boolean): {
  settings: ProviderPreferences
  accounts: { key: string; label: string; models: never[] }[]
  models: never[]
  tools: string[]
} {
  return {
    settings: { accounts: { 'a@example.com': waiver ? { ignoreUsageFloor: true } : {} } },
    accounts: [{ key: 'a@example.com', label: 'a@example.com', models: [] }],
    models: [],
    tools: [],
  }
}

/** One scripted `subscriptions-auth` face, recording every call it receives. */
function scripted(waiver: boolean): {
  rpc: ConnectionHandle['rpc']
  calls: { endpoint: string; payload: unknown }[]
} {
  const calls: { endpoint: string; payload: unknown }[] = []
  const rpc: ConnectionHandle['rpc'] = {
    call: (_channel, endpoint, payload): Promise<RpcResult<unknown>> => {
      calls.push({ endpoint, payload })
      if (endpoint === 'subscriptions-auth.providerSettings') {
        return Promise.resolve({ ok: true as const, value: catalog(waiver) })
      }
      return Promise.resolve({ ok: true as const, value: {} })
    },
  }
  return { rpc, calls }
}

/** Install the jsdom globals the components and React reach for. */
function installDom(JSDOMClass: typeof JSDOM): () => Promise<void> {
  const { window } = new JSDOMClass('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  // jsdom implements no modal dialog; the dialog's own open/close behavior is the
  // browser's, and this fixture only needs the element the component reaches for.
  const dialogProto = window.HTMLDialogElement.prototype
  dialogProto.showModal = function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  dialogProto.close = function close(this: HTMLDialogElement) { this.removeAttribute('open') }
  const names = [
    'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent',
    'KeyboardEvent', 'MutationObserver', 'getComputedStyle',
  ]
  const previous = new Map<string, PropertyDescriptor | undefined>()
  for (const name of names) {
    const raw: unknown = window[name]
    if (raw === undefined) continue
    const value = typeof raw === 'function' ? (raw as (...args: never[]) => unknown).bind(window) : raw
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  return async () => {
    // React 19 schedules passive effect flushes on setImmediate and reads window.event there.
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

/** Render one element into a fresh container and return its unmount. */
function render(element: ReactElement): () => void {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  flushSync(() => { root.render(element) })
  return () => {
    flushSync(() => { root.unmount() })
    container.remove()
  }
}

/** Wait for a rendered fact, giving a loaded suite its own headroom. */
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(predicate(), `timed out waiting for ${what}`)
}

/** Every label the dialog rendered, by its visible text. */
function labelTexts(): string[] {
  return [...document.querySelectorAll('label')].map(label => label.textContent ?? '')
}

/** The waiver checkbox on the Claude card, when the dialog rendered one. */
function waiverInput(): HTMLInputElement | undefined {
  return [...document.querySelectorAll('input[type="checkbox"]')].find(input =>
    input.closest('label')?.textContent?.includes(en.accountsIgnoreUsageFloor)) as HTMLInputElement | undefined
}

test('the Claude account card offers the usage-floor waiver and saves it', async () => {
  const restore = installDom(JSDOM)
  try {
    const { rpc, calls } = scripted(false)
    const stop = render(createElement(ProviderAccountManager, {
      provider: 'claude', name: 'Claude', rpc, t, onClose: () => {},
    }))
    try {
      await until(() => waiverInput() !== undefined, 'the account card to load')
      const input = waiverInput()
      assert.ok(input)
      assert.equal(input.checked, false, 'stored policy starts without the waiver')
      input.click()
      await until(() => waiverInput()?.checked === true, 'the draft switch to turn on')
      const save = [...document.querySelectorAll('button')].find(button => button.textContent === en.modelsSave)
      assert.ok(save, 'the dialog has one Save control')
      assert.equal(save.disabled, false, 'an account edit enables Save')
      save.click()
      await until(
        () => calls.some(entry => entry.endpoint === 'subscriptions-auth.setProviderSettings'),
        'the settings write',
      )
      const write = calls.filter(entry => entry.endpoint === 'subscriptions-auth.setProviderSettings').at(-1)
      assert.ok(write, 'the dialog submitted its draft')
      const accounts = (write.payload as { settings: ProviderPreferences }).settings.accounts ?? {}
      assert.equal(accounts['a@example.com']?.ignoreUsageFloor, true, 'the checked waiver reached the write')
    } finally {
      stop()
    }
  } finally {
    await restore()
  }
})

test('a catalog that stored the waiver renders the switch checked', async () => {
  const restore = installDom(JSDOM)
  try {
    const { rpc } = scripted(true)
    const stop = render(createElement(ProviderAccountManager, {
      provider: 'claude', name: 'Claude', rpc, t, onClose: () => {},
    }))
    try {
      await until(() => waiverInput() !== undefined, 'the account card to load')
      assert.equal(waiverInput()?.checked, true, 'the stored waiver is the switch position')
    } finally {
      stop()
    }
  } finally {
    await restore()
  }
})

test('another provider card carries no usage-floor waiver', async () => {
  const restore = installDom(JSDOM)
  try {
    const { rpc } = scripted(false)
    const stop = render(createElement(ProviderAccountManager, {
      provider: 'codex', name: 'ChatGPT', rpc, t, onClose: () => {},
    }))
    try {
      // Wait for the account card before asserting absence, or the check would pass
      // on a dialog that has not rendered anything yet.
      await until(
        () => document.querySelector('legend')?.textContent?.includes('a@example.com') === true,
        'the account card to load',
      )
      assert.equal(labelTexts().some(text => text.includes(en.accountsIgnoreUsageFloor)), false)
      assert.equal(waiverInput(), undefined)
    } finally {
      stop()
    }
  } finally {
    await restore()
  }
})
