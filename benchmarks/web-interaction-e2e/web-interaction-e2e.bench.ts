/**
 * Formalized full-surface 4-layer E2E interactive & performance benchmark.
 *
 * Guarantees:
 * 1. Ephemeral `mkdtemp` persistence & workspace (never reads or mutates real user sessions).
 * 2. Strict loopback-only network isolation at both Node Host and Chromium layers (zero external egress).
 * 3. Every interactive surface — sidebar, global panels, settings, SPA session switch, history paging,
 *    composer inputs/menus/numeric dock values, session tabs (Chat/Trajectory/Context/Fleet) cold & warm,
 *    Trajectory inspector/search, Context lazy-scroll & event filters, subagents, right sidebar — is
 *    verified with 4-layer metrics (`T_feedback`, `T_ready`, `T_settled`, `maxFreezeMs` / `tbtMs`).
 */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold } from '../../apps/web/tests/scaffold.ts'
import { recordPeakMemory, recordTimings, type BenchmarkCase, type Timing } from '../support/scaling-report.ts'
import {
  formatLayeredRow,
  installLayeredProbes,
  measureLayeredStep,
  type LayeredInteractionResult,
} from './layered-probe.ts'
import { installBrowserLoopbackGuard, installHostLoopbackGuard } from './network-guard.ts'
import {
  collectSurfaceAudit,
  installSurfaceAudit,
  scanVisibleSurface,
  type SurfaceAuditReport,
} from './surface-audit.ts'
import {
  buildOfflineReplayReply,
  CANCEL_DONE_MARKER,
  CANCEL_START_MARKER,
  cloneReadOnlyCorpus,
  seedSyntheticInteractionCorpus,
  STREAM_DONE_MARKER,
  STREAM_START_MARKER,
  type CorpusProfile,
} from './synthetic-corpus.ts'

const BENCH_CASE: BenchmarkCase = {
  id: 'web-interaction-e2e',
  measures: 'End-to-end 4-layer latency (feedback, real data ready, RPC+DOM settled, max freeze) across all Web GUI interactive controls, numeric readouts, and fork dsh-context views under strict offline isolation.',
  affects: 'Every real-world Web GUI interaction on multi-session / multi-subagent workloads.',
}

const REPORT_DIR = resolve('benchmarks/.dsh-report')
const REPORT_FILE = join(REPORT_DIR, 'web-interaction-e2e.json')
const DSH_CONTEXT_DIR = resolve('fork-plugins/dsh-context')

/** Upper wall-clock budget for the default fast interactive benchmark loop (ms). */
const SUITE_WALL_BUDGET_MS = 26_000

/** Reviewed per-step ready-time budgets (ms) for regression gating on the synthetic offline corpus. */
const BUDGETS = {
  coldLoadReadyMs: 3_000,
  sessionSwitchReadyMs: 1_500,
  olderPageReadyMs: 1_500,
  tabColdReadyMs: 1_500,
  tabWarmReadyMs: 300,
  modelListReadyMs: 600,
  sendToStopReadyMs: 800,
  queueActionReadyMs: 600,
  stopToCancelReadyMs: 800,
  streamFirstChunkReadyMs: 1_500,
  streamConcurrentInputMs: 300,
  controlReadyMs: 400,
} as const

/**
 * Verify the hard offline network guard and read-only corpus cloning invariants directly.
 */
it('blocks external host network calls and clones corpus read-only', async () => {
  const guard = installHostLoopbackGuard()
  try {
    await expect(fetch('https://example.invalid/ping')).rejects.toThrow('ERR_E2E_EXTERNAL_NETWORK_BLOCKED')
    expect(guard.blocked.some(b => b.target.includes('example.invalid'))).toBe(true)
  } finally {
    guard.dispose()
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'dsh-e2e-readonly-'))
  try {
    const srcDir = join(sandbox, 'src')
    const dstDir = join(sandbox, 'dst')
    await mkdir(srcDir, { recursive: true })
    const sentinel = join(srcDir, 'sentinel.jsonl')
    await writeFile(sentinel, '{"ok":true}\n', 'utf8')
    const beforeStat = await stat(sentinel)
    const copied = await cloneReadOnlyCorpus(srcDir, dstDir)
    expect(copied).toBe(1)
    // Mutate clone and prove source remains byte-identical and untouched.
    await writeFile(join(dstDir, 'sentinel.jsonl'), '{"mutated":true}\n', 'utf8')
    expect(await readFile(sentinel, 'utf8')).toBe('{"ok":true}\n')
    const afterStat = await stat(sentinel)
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs)
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
})

it('exercises every interactive Web surface end-to-end offline without mutating real data', async () => {
  const suiteStart = performance.now()
  const profile: CorpusProfile = process.env.DSH_E2E_PROFILE === 'heavy' ? 'heavy' : 'fast'
  const rawThrottle = Number(process.env.DSH_E2E_CPU_THROTTLE ?? '1')
  const cpuThrottleRate = Number.isFinite(rawThrottle) && rawThrottle >= 1 ? rawThrottle : 1
  const externalCorpusDir = process.env.DSH_E2E_CORPUS_DIR
  const isDefaultGate = profile === 'fast' && cpuThrottleRate === 1 && (externalCorpusDir === undefined || externalCorpusDir === '')

  const hostNetGuard = installHostLoopbackGuard()
  let browser: import('playwright').Browser | null = null
  let scaffold: Awaited<ReturnType<typeof launchWebScaffold>> | null = null
  const replayTmpDir = await mkdtemp(join(tmpdir(), 'dsh-e2e-replay-'))
  const results: LayeredInteractionResult[] = []
  const push = (row: LayeredInteractionResult): LayeredInteractionResult => {
    results.push(row)
    console.log(formatLayeredRow(row))
    return row
  }

  try {
    const replayOverride = join(replayTmpDir, 'reply.json')
    await writeFile(replayOverride, JSON.stringify([
      { kind: 'chunks', chunks: buildOfflineReplayReply(24) },
      { kind: 'chunks', chunks: buildOfflineReplayReply(120, { start: CANCEL_START_MARKER, done: CANCEL_DONE_MARKER }) },
    ]), 'utf8')
    const hasContextPlugin = existsSync(join(DSH_CONTEXT_DIR, 'lib', 'client.js'))
    const [bootedScaffold, launchedBrowser] = await Promise.all([
      launchWebScaffold({
        profile: {
          hmr: false,
          packages: hasContextPlugin ? [{ dir: DSH_CONTEXT_DIR, enabled: true }] : [],
        },
        replayFixture: join(replayTmpDir, 'override-only.jsonl'),
        replayOverride,
        paceMs: Math.round(16 * cpuThrottleRate),
        replayContextWindow: 128_000,
      }),
      chromium.launch({ headless: true }),
    ])
    scaffold = bootedScaffold
    browser = launchedBrowser

    // Invariant: persistence and workspace roots live strictly inside OS tmpdir (never user DSH_HOME).
    const tempRoot = tmpdir().toLowerCase()
    expect(scaffold.persistenceRoot.toLowerCase().startsWith(tempRoot)).toBe(true)
    expect(scaffold.workspaceCwd.toLowerCase().startsWith(tempRoot)).toBe(true)
    expect(scaffold.harnessHome.toLowerCase().startsWith(tempRoot)).toBe(true)

    const corpus = externalCorpusDir !== undefined && externalCorpusDir !== ''
      ? (await cloneReadOnlyCorpus(externalCorpusDir, scaffold.persistenceRoot), null)
      : await seedSyntheticInteractionCorpus(scaffold.persistenceRoot, scaffold.workspaceCwd, profile)

    const scaffoldBootMs = Math.round(performance.now() - suiteStart)
    console.log(`\n=== Web Interaction E2E (4-Layer Offline Suite) ===`)
    console.log(`Scaffold + Corpus ready in ${scaffoldBootMs}ms | profile=${profile} | cpuThrottle=${cpuThrottleRate}x | dsh-context=${hasContextPlugin ? 'mounted' : 'absent'} | sessions=${corpus?.totalSessions ?? 'cloned'}`)

    const context = await browser.newContext({
      viewport: { width: 1440, height: 820 },
      locale: 'en-US',
      permissions: ['clipboard-read', 'clipboard-write'],
    })
    const browserNetGuard = await installBrowserLoopbackGuard(context)
    const page = await context.newPage()
    page.setDefaultTimeout(5_000)
    const cdp = await context.newCDPSession(page)
    if (cpuThrottleRate > 1) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottleRate })
    }
    const origin = new URL(scaffold.baseUrl).origin
    const probe = await installLayeredProbes(page, cdp, origin)
    await installSurfaceAudit(page)

    // -------------------------------------------------------------------------
    // [1] Cold App Load & Sidebar Controls
    // -------------------------------------------------------------------------
    console.log('\n--- [1] Cold Load & Sidebar Controls ---')
    const coldStart = performance.now()
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.locator('[data-sidebar-toggle]').first().waitFor({ timeout: 15_000 })
    if (corpus !== null) {
      const firstTreeItem = page.getByRole('treeitem').first()
      await firstTreeItem.waitFor({ timeout: 15_000 })
      if (await firstTreeItem.getAttribute('aria-expanded') === 'false') {
        await firstTreeItem.click()
      }
      await page.getByText(corpus.peerSessionTitle).first().waitFor({ timeout: 15_000 })
    }
    const coldLoadMs = Math.round(performance.now() - coldStart)
    const coldRow: LayeredInteractionResult = {
      group: '1-Boot',
      name: 'Cold app -> sidebar & sessions',
      ok: true,
      feedbackMs: coldLoadMs,
      readyMs: coldLoadMs,
      settledMs: coldLoadMs,
      maxFreezeMs: 0,
      tbtMs: 0,
      longTaskCount: 0,
      wsKB: Math.round((probe.net.wsBytes / 1024) * 10) / 10,
      wsFrames: probe.net.wsFrames,
      httpCount: probe.net.completed.length,
      slowestHttp: null,
      hostRssMB: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
    }
    push(coldRow)
    await scanVisibleSurface(page)

    // Sidebar overflow expand ("Show X more" / "展开其余")
    const expandOverflowBtn = page.getByRole('button', { name: /Show .* more|展开其余/i }).first()
    if (await expandOverflowBtn.count() > 0) {
      const beforeItems = await page.locator('[role="treeitem"]').count()
      push(await measureLayeredStep(page, probe, {
        group: '1-Sidebar',
        name: 'Sidebar: expand overflow list',
        trigger: () => expandOverflowBtn.click(),
        feedbackExpr: n => document.querySelectorAll('[role="treeitem"]').length > n,
        readyExpr: n => document.querySelectorAll('[role="treeitem"]').length > n,
        arg: beforeItems,
      }))
    }

    // Collapse & expand sidebar
    const sidebarToggle = page.locator('[data-sidebar-toggle]').first()
    const beforeCollapseLabel = (await sidebarToggle.getAttribute('aria-label')) ?? ''
    push(await measureLayeredStep(page, probe, {
      group: '1-Sidebar',
      name: 'Sidebar: collapse',
      trigger: () => sidebarToggle.click(),
      feedbackExpr: prev => (document.querySelector('[data-sidebar-toggle]')?.getAttribute('aria-label') ?? '') !== prev,
      readyExpr: prev => (document.querySelector('[data-sidebar-toggle]')?.getAttribute('aria-label') ?? '') !== prev,
      arg: beforeCollapseLabel,
    }))
    const afterCollapseLabel = (await sidebarToggle.getAttribute('aria-label')) ?? ''
    push(await measureLayeredStep(page, probe, {
      group: '1-Sidebar',
      name: 'Sidebar: expand',
      trigger: () => sidebarToggle.click(),
      feedbackExpr: prev => (document.querySelector('[data-sidebar-toggle]')?.getAttribute('aria-label') ?? '') !== prev,
      readyExpr: prev => (document.querySelector('[data-sidebar-toggle]')?.getAttribute('aria-label') ?? '') !== prev,
      arg: afterCollapseLabel,
    }))

    // -------------------------------------------------------------------------
    // [2] Global Panels (TRUE E2E: wait for real content, not static headers)
    // -------------------------------------------------------------------------
    console.log('\n--- [2] Global Panels (Real Data Ready) ---')
    const pluginsBtn = page.getByRole('button', { name: /^Plugins$|^插件$/ }).first()
    if (await pluginsBtn.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '2-GlobalPanels',
        name: 'Global: Plugins (cold)',
        trigger: () => pluginsBtn.click(),
        feedbackExpr: () => Boolean(document.querySelector('[data-global-panel="true"]')),
        readyExpr: () => {
          const p = document.querySelector<HTMLElement>('[data-main-panel-active]')
          if (p === null) return false
          const loading = p.querySelector('[data-plugin-loading], [data-plugin-panel][aria-busy="true"]')
          const cards = p.querySelectorAll('[data-plugin-package], [data-plugin-item], [data-plugin-row]').length
          return loading === null && cards >= 1
        },
        timeoutMs: 12_000,
      }))
      await scanVisibleSurface(page)
    }

    const automationsBtn = page.getByRole('button', { name: /^Automation tasks$|^Automations$|^Scheduled|^自动化任务$/i }).first()
    if (await automationsBtn.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '2-GlobalPanels',
        name: 'Global: Automations (cold)',
        trigger: () => automationsBtn.click(),
        feedbackExpr: () => Boolean(document.querySelector('[data-global-panel="true"]')),
        readyExpr: () => {
          const p = document.querySelector<HTMLElement>('[data-main-panel-active]')
          return p !== null && !p.querySelector('[aria-busy="true"]') && p.innerText.length > 20
        },
      }))
    }

    const insightsBtn = page.getByRole('button', { name: /^Context Insights$|^上下文洞察$/i }).first()
    if (hasContextPlugin && await insightsBtn.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '2-GlobalPanels',
        name: 'Global: Context Insights (cold)',
        trigger: () => insightsBtn.click(),
        feedbackExpr: () => Boolean(document.querySelector('[data-global-panel="true"]')),
        readyExpr: () => {
          const p = document.querySelector<HTMLElement>('[data-main-panel-active]')
          if (p === null) return false
          const busy = p.querySelector('[aria-busy="true"], .lc-loading-lane, .lc-deferred-skeleton')
          const rows = p.querySelectorAll('.lc-ov-session').length
          const hasNumericTotals = /\d/.test(p.innerText)
          return busy === null && rows > 0 && hasNumericTotals
        },
      }))

      if (await pluginsBtn.count() > 0) {
        push(await measureLayeredStep(page, probe, {
          group: '2-GlobalPanels',
          name: 'Global: Plugins (warm)',
          trigger: () => pluginsBtn.click(),
          feedbackExpr: () => Boolean(document.querySelector('[data-main-panel-active]')),
          readyExpr: () => {
            const p = document.querySelector<HTMLElement>('[data-main-panel-active]')
            return p !== null && p.innerText.length > 80 && p.querySelectorAll('.lc-ov-session').length === 0
          },
        }))
      }

      push(await measureLayeredStep(page, probe, {
        group: '2-GlobalPanels',
        name: 'Global: Context Insights (warm)',
        trigger: () => insightsBtn.click(),
        feedbackExpr: () => Boolean(document.querySelector('[data-main-panel-active] .lc-ov-session')),
        readyExpr: () => (document.querySelector('[data-main-panel-active]')?.querySelectorAll('.lc-ov-session').length ?? 0) > 0,
      }))
    }

    // -------------------------------------------------------------------------
    // [3] Account Menu & Settings Modal (All Nav Tabs)
    // -------------------------------------------------------------------------
    console.log('\n--- [3] Account Menu & Settings Modal ---')
    const accountMenuBtn = page.getByRole('button', { name: /Account menu|账号菜单|Settings/i }).first()
    if (await accountMenuBtn.count() > 0) {
      const opensModalDirectly = (await accountMenuBtn.getAttribute('aria-label'))?.toLowerCase().includes('settings') ?? false
      if (!opensModalDirectly) {
        push(await measureLayeredStep(page, probe, {
          group: '3-Settings',
          name: 'Sidebar: Account menu open',
          trigger: () => accountMenuBtn.click(),
          feedbackExpr: () => Boolean(document.querySelector('[role="menu"], [role="menuitem"]')),
          readyExpr: () => Boolean(document.querySelector('[role="menuitem"]')),
        }))
        const settingsItem = page.getByRole('menuitem', { name: /Settings|设置/i }).first()
        if (await settingsItem.count() > 0) {
          push(await measureLayeredStep(page, probe, {
            group: '3-Settings',
            name: 'Settings modal (cold open)',
            trigger: () => settingsItem.click(),
            feedbackExpr: () => Boolean(document.querySelector('[data-shortcut-modal="settings"]')),
            readyExpr: () => {
              const modal = document.querySelector('[data-shortcut-modal="settings"]')
              return modal !== null && modal.querySelectorAll('nav button').length >= 2
            },
          }))
        }
      } else {
        push(await measureLayeredStep(page, probe, {
          group: '3-Settings',
          name: 'Settings modal (cold open)',
          trigger: () => accountMenuBtn.click(),
          feedbackExpr: () => Boolean(document.querySelector('[data-shortcut-modal="settings"]')),
          readyExpr: () => {
            const modal = document.querySelector('[data-shortcut-modal="settings"]')
            return modal !== null && modal.querySelectorAll('nav button').length >= 2
          },
        }))
      }

      if (await page.locator('[data-shortcut-modal="settings"]').count() > 0) {
        const navLabels = await page.evaluate(() =>
          [...document.querySelectorAll('[data-shortcut-modal="settings"] nav button')]
            .map(b => (b.textContent ?? '').trim())
            .filter(Boolean)
            .slice(0, 5),
        )
        for (const label of navLabels.slice(1)) {
          const navBtn = page.locator('[data-shortcut-modal="settings"] nav button', { hasText: label }).first()
          const isModelsTab = /^Models$|^模型$/i.test(label)
          push(await measureLayeredStep(page, probe, {
            group: '3-Settings',
            name: isModelsTab ? 'Settings tab: Models (list ready)' : `Settings tab: ${label.slice(0, 18)}`,
            trigger: () => navBtn.click(),
            feedbackExpr: ({ l }) => [...document.querySelectorAll('[data-shortcut-modal="settings"] nav button')].some(b => (b.textContent ?? '').includes(l) && b.getAttribute('aria-current') === 'true'),
            readyExpr: ({ l, models }) => {
              const modal = document.querySelector<HTMLElement>('[data-shortcut-modal="settings"]')
              const active = [...(modal?.querySelectorAll('nav button') ?? [])].some(b => (b.textContent ?? '').includes(l) && b.getAttribute('aria-current') === 'true')
              if (!active || modal === null) return false
              if (!models) return true
              const busy = modal.querySelector('[aria-busy="true"]')
              const buttons = modal.querySelectorAll('section button, main button, [role="tabpanel"] button, button').length
              const text = modal.innerText
              return busy === null && buttons > 5 && /DeepSeek|Anthropic|OpenAI|Replay|Provider|模型|Add/i.test(text)
            },
            arg: { l: label, models: isModelsTab },
          }))
        }
        push(await measureLayeredStep(page, probe, {
          group: '3-Settings',
          name: 'Settings modal: close (Esc)',
          trigger: () => page.keyboard.press('Escape'),
          feedbackExpr: () => !document.querySelector('[data-shortcut-modal="settings"]'),
          readyExpr: () => !document.querySelector('[data-shortcut-modal="settings"]'),
          triggerEvent: 'keydown',
        }))
      }
    }

    // -------------------------------------------------------------------------
    // [4] Real SPA Sidebar Session Switching & History Paging
    // -------------------------------------------------------------------------
    console.log('\n--- [4] Real SPA Session Switch & History Paging ---')
    if (corpus !== null) {
      // Click Peer Session in sidebar
      const peerBtn = page.getByText(corpus.peerSessionTitle).first()
      push(await measureLayeredStep(page, probe, {
        group: '4-SessionSwitch',
        name: 'SPA switch -> Peer session',
        trigger: () => peerBtn.click(),
        feedbackExpr: sid => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === sid,
        readyExpr: sid => {
          const content = document.querySelector('[data-conversation-content]')
          const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
          return content?.getAttribute('data-conversation-session') === sid
            && content.getAttribute('data-content-phase') === 'active'
            && pane !== null
            && pane.innerText.includes('Completed turn 6')
        },
        arg: corpus.peerSessionId,
      }))

      // Click Large Session (64/200 turns + subagents) in sidebar
      const largeBtn = page.getByText(corpus.largeSessionTitle).first()
      push(await measureLayeredStep(page, probe, {
        group: '4-SessionSwitch',
        name: `SPA switch -> Large (${corpus.largeTurns}t+${corpus.subagentIds.length}sub)`,
        trigger: () => largeBtn.click(),
        feedbackExpr: spec => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === spec.sid,
        readyExpr: spec => {
          const content = document.querySelector('[data-conversation-content]')
          const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
          return content?.getAttribute('data-conversation-session') === spec.sid
            && content.getAttribute('data-content-phase') === 'active'
            && pane !== null
            && pane.innerText.includes(spec.expectedText)
        },
        arg: { sid: corpus.largeSessionId, expectedText: `Completed turn ${corpus.largeTurns}` },
      }))
      await scanVisibleSurface(page)

      // Dismiss first-run preset onboarding popover early so it never intercepts clicks near the lower chat viewport.
      const noticeCloseEarly = page.locator('[data-composer-card] button[aria-label="Close"], [data-composer-card] button[aria-label="关闭"]').first()
      if (await noticeCloseEarly.count() > 0 && await noticeCloseEarly.isVisible()) {
        await noticeCloseEarly.click()
      }

      // Transcript message-area interactions: expand collapsed tool/process card + copy fenced code block
      const collapsedCard = page.locator('[data-conversation-view-active] button[aria-expanded="false"][aria-controls]:visible').last()
      if (await collapsedCard.count() > 0) {
        await collapsedCard.scrollIntoViewIfNeeded()
        const expandedBefore = await page.locator('[data-conversation-view-active] button[aria-expanded="true"][aria-controls]').count()
        push(await measureLayeredStep(page, probe, {
          group: '4-MessageArea',
          name: 'Chat: expand tool/process card',
          trigger: () => collapsedCard.click(),
          feedbackExpr: prev => document.querySelectorAll('[data-conversation-view-active] button[aria-expanded="true"][aria-controls]').length > prev,
          readyExpr: prev => document.querySelectorAll('[data-conversation-view-active] button[aria-expanded="true"][aria-controls]').length > prev,
          arg: expandedBefore,
        }))
      }
      const copyCodeBtn = page.locator('[data-conversation-view-active] button[aria-label*="Copy" i], [data-conversation-view-active] button:has-text("Copy")').last()
      if (await copyCodeBtn.count() > 0) {
        await copyCodeBtn.scrollIntoViewIfNeeded()
        push(await measureLayeredStep(page, probe, {
          group: '4-MessageArea',
          name: 'Chat: copy code block',
          trigger: () => copyCodeBtn.click(),
          feedbackExpr: () => [...document.querySelectorAll('[data-conversation-view-active] button')].some(b => /Copied|已复制/i.test((b.getAttribute('aria-label') ?? '') + ' ' + (b.textContent ?? ''))),
          readyExpr: () => [...document.querySelectorAll('[data-conversation-view-active] button')].some(b => /Copied|已复制/i.test((b.getAttribute('aria-label') ?? '') + ' ' + (b.textContent ?? ''))),
          timeoutMs: 3_000,
        }))
      }

      // Older history pagination ("Load earlier" / "加载更早")
      const olderBtn = page.getByRole('button', { name: /Load earlier|加载更早/i }).first()
      if (await olderBtn.count() > 0) {
        const beforeLen = await page.evaluate(() => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').length)
        push(await measureLayeredStep(page, probe, {
          group: '4-SessionSwitch',
          name: 'Chat: Load earlier history page',
          trigger: () => olderBtn.click(),
          feedbackExpr: () => {
            const b = [...document.querySelectorAll('button')].find(x => /Load earlier|Loading|加载更早|正在加载/i.test(x.textContent ?? ''))
            return b === undefined || b.disabled || /Loading|正在加载/i.test(b.textContent ?? '')
          },
          readyExpr: prevLen => {
            const curLen = (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').length
            const busy = [...document.querySelectorAll('button')].some(x => /Loading earlier|正在加载/i.test(x.textContent ?? '') && x.disabled)
            return !busy && curLen > prevLen + 50
          },
          arg: beforeLen,
        }))
      }
    }

    // -------------------------------------------------------------------------
    // [5] Composer Controls, Numeric Displays & Dock Popovers
    // -------------------------------------------------------------------------
    console.log('\n--- [5] Composer Controls & Numeric Dock Displays ---')
    // Dismiss first-run preset onboarding popover if it overlays the composer input.
    const noticeClose = page.locator('[data-composer-card] button[aria-label="Close"], [data-composer-card] button[aria-label="关闭"]').first()
    if (await noticeClose.count() > 0 && await noticeClose.isVisible()) {
      await noticeClose.click()
    }
    const editor = page.locator('[data-composer-input][contenteditable="true"]:visible').last()
    if (await editor.count() > 0) {
      await editor.click()
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: 'Composer: type -> Send enabled',
        trigger: () => page.keyboard.type('ping'),
        feedbackExpr: () => {
          const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"], button[aria-label="发送消息"]')
          return send !== null && !send.disabled
        },
        readyExpr: () => {
          const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"], button[aria-label="发送消息"]')
          return send !== null && !send.disabled
        },
        triggerEvent: 'keydown',
      }))
      await page.keyboard.press('Control+A')
      await page.keyboard.press('Backspace')

      // Slash command menu
      const prevMenus = await page.evaluate(() => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length)
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: 'Composer: slash menu (/)',
        trigger: () => page.keyboard.type('/'),
        feedbackExpr: prev => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length > prev,
        readyExpr: prev => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length > prev,
        arg: prevMenus,
        triggerEvent: 'keydown',
      }))
      await page.keyboard.press('Escape')
      await page.keyboard.press('Backspace')

      // @ reference menu (files/sessions completion popup)
      const prevRefMenus = await page.evaluate(() => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length)
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: 'Composer: @ reference menu',
        trigger: () => page.keyboard.type('@'),
        feedbackExpr: prev => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length > prev,
        readyExpr: prev => document.querySelectorAll('[role="listbox"], [role="menu"], [data-menu-popup]').length > prev,
        arg: prevRefMenus,
        triggerEvent: 'keydown',
        timeoutMs: 3_000,
      }))
      await page.keyboard.press('Escape')
      await page.keyboard.press('Backspace')
    }

    // Exercise interactive composer buttons (model picker, preset/tools buttons)
    const composerButtons = await page.evaluate(() => {
      const card = document.querySelector('[data-composer-card]')
      if (card === null) return []
      return [...card.querySelectorAll('button')]
        .filter(b => !b.disabled && b.getBoundingClientRect().width > 0)
        .map((b, idx) => ({
          idx,
          label: (b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim(),
        }))
        .filter(b => b.label !== '' && !/Send message|发送消息|Attach|添加附件|Voice|语音/i.test(b.label))
        .slice(0, 4)
    })
    for (const btn of composerButtons) {
      const prevPopups = await page.evaluate(() =>
        document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [data-menu-popup]').length,
      )
      const targetBtn = page.locator('[data-composer-card] button').filter({ hasText: btn.label }).or(
        page.locator(`[data-composer-card] button[aria-label="${btn.label.replace(/"/gu, '\\"')}"]`),
      ).first()
      if (await targetBtn.count() === 0) continue
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: `Composer btn: ${btn.label.slice(0, 18)}`,
        trigger: () => targetBtn.click(),
        feedbackExpr: prev => document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [data-menu-popup]').length > prev,
        readyExpr: prev => document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [data-menu-popup]').length > prev,
        arg: prevPopups,
        timeoutMs: 3_000,
      }))
      await page.keyboard.press('Escape')
    }

    // Explicitly verify Composer Model Picker drills into the actual model list and loads real selectable models
    // (never stuck on loading, empty, or error state).
    const modelTrigger = page.locator(
      '[data-composer-card] button[aria-haspopup="menu"][aria-label*="model" i], [data-composer-card] button[aria-haspopup="menu"][aria-label*="模型"]',
    ).first()
    if (await modelTrigger.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: 'Composer: model list ready',
        trigger: async () => {
          await modelTrigger.click()
          await page.waitForSelector('[data-model-menu]', { timeout: 3_000 })
          // If the picker opens on the root menu (Model / Effort), drill into the Model list pane.
          const hasRadioOptions = await page.locator('[data-model-menu] button[role="menuitemradio"]').count()
          if (hasRadioOptions === 0) {
            const modelRow = page.locator('[data-model-menu] button[role="menuitem"]').first()
            if (await modelRow.count() > 0) await modelRow.click()
          }
        },
        feedbackExpr: () => document.querySelector('[data-model-menu]') !== null,
        readyExpr: () => {
          const menu = document.querySelector<HTMLElement>('[data-model-menu]')
          if (menu === null || menu.getAttribute('aria-busy') === 'true') return false
          const options = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not([disabled])')]
          return options.length >= 1
        },
        timeoutMs: 3_000,
      }))
      const listedModels = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLButtonElement>('[data-model-menu] button[role="menuitemradio"]:not([disabled])')]
          .map(btn => (btn.textContent ?? '').trim())
          .filter(Boolean),
      )
      expect(listedModels.length, 'Composer model list must render at least one selectable model').toBeGreaterThanOrEqual(1)
      // Dismiss drilled pane + root menu cleanly.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await page.locator('[data-model-menu]').count() === 0) break
        await page.keyboard.press('Escape')
      }
    }
    await scanVisibleSurface(page)

    // Verify real displayed numeric readouts in Composer Dock (ActivityPill, UsagePill, ContextMeter)
    const dockMetricsText = await page.evaluate(() => (document.querySelector<HTMLElement>('[data-composer-dock]')?.innerText ?? '').trim())
    expect(dockMetricsText, 'Composer dock must display non-zero numeric session metrics').toMatch(/[1-9]\d*/u)
    const dockButtons = await page.evaluate(() => {
      const dock = document.querySelector('[data-composer-dock]')
      if (dock === null) return []
      return [...dock.querySelectorAll('button')]
        .filter(b => !b.disabled && b.getBoundingClientRect().width > 0)
        .map((b, index) => ({
          index,
          label: (b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim(),
        }))
    })
    expect(dockButtons.length, 'Composer dock must expose clickable numeric stat/context buttons').toBeGreaterThanOrEqual(2)
    for (const btn of dockButtons) {
      const prevDialogs = await page.evaluate(() =>
        document.querySelectorAll('[role="dialog"], [role="tooltip"], [data-menu-popup]').length,
      )
      const target = page.locator('[data-composer-dock] button').nth(btn.index)
      push(await measureLayeredStep(page, probe, {
        group: '5-Composer',
        name: `Dock: ${btn.label.slice(0, 24)}`,
        trigger: () => target.click(),
        feedbackExpr: prev => document.querySelectorAll('[role="dialog"], [role="tooltip"], [data-menu-popup]').length > prev,
        readyExpr: prev => {
          const popups = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="tooltip"], [data-menu-popup]')]
          return popups.length > prev && popups.some(el => /\d/.test(el.innerText))
        },
        arg: prevDialogs,
        timeoutMs: 3_000,
      }))
      await page.keyboard.press('Escape')
    }

    // -------------------------------------------------------------------------
    // [6] Large Session Tabs (TRUE E2E Cold & Warm + Deep Sub-Interactions)
    // -------------------------------------------------------------------------
    console.log('\n--- [6] Session Tabs (Trajectory / Context / Fleet / Chat) ---')
    // 6.1 Trajectory cold
    const trajTab = page.getByRole('tab', { name: /^Trajectory$|^轨迹$/i }).first()
    if (await trajTab.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsCold',
        name: 'Tab: Trajectory (cold + rows)',
        trigger: () => trajTab.click(),
        feedbackExpr: () => [...document.querySelectorAll('[role="tab"]')].some(el => /^Trajectory$|^轨迹$/i.test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true'),
        readyExpr: () => {
          const pane = document.querySelector('[data-conversation-view-active]')
          const table = pane?.querySelector('table[data-scroll-ready="true"]')
          const rows = pane?.querySelectorAll('tbody tr[data-trajectory-row-key]').length ?? 0
          return table !== null && table !== undefined && rows >= 5
        },
      }))
      await scanVisibleSurface(page)

      // Click a row to open Trajectory detail inspector
      const trajRow = page.locator('[data-conversation-view-active] tbody tr[data-trajectory-row-key]').last()
      if (await trajRow.count() > 0) {
        push(await measureLayeredStep(page, probe, {
          group: '6-TabsDeep',
          name: 'Trajectory: click row -> Inspector',
          trigger: () => trajRow.click(),
          feedbackExpr: () => Boolean(document.querySelector('[data-conversation-view-active] aside')),
          readyExpr: () => {
            const aside = document.querySelector<HTMLElement>('[data-conversation-view-active] aside')
            return aside !== null && aside.innerText.length > 25
          },
        }))
      }

      // Search inside Trajectory
      const trajSearch = page.locator('[data-conversation-view-active] input[type="search"], [data-conversation-view-active] input[placeholder*="Search"], [data-conversation-view-active] input[placeholder*="搜索"]').first()
      if (await trajSearch.count() > 0) {
        await trajSearch.click()
        push(await measureLayeredStep(page, probe, {
          group: '6-TabsDeep',
          name: 'Trajectory: search filter',
          trigger: () => page.keyboard.type('metric'),
          feedbackExpr: () => {
            const input = document.querySelector<HTMLInputElement>('[data-conversation-view-active] input')
            return (input?.value ?? '').length >= 1
          },
          readyExpr: () => {
            const input = document.querySelector<HTMLInputElement>('[data-conversation-view-active] input')
            const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
            return (input?.value ?? '') === 'metric'
              && pane !== null
              && pane.querySelectorAll('tbody tr[data-trajectory-row-key]').length >= 1
          },
          triggerEvent: 'keydown',
        }))
        await trajSearch.fill('')
      }
    }

    // 6.2 Context cold + numeric verification + lazy below-fold scroll + event filter click
    const contextTab = page.getByRole('tab', { name: /^Context$|^上下文$/i }).first()
    if (hasContextPlugin && await contextTab.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsCold',
        name: 'Tab: Context (cold + charts)',
        trigger: () => contextTab.click(),
        feedbackExpr: () => [...document.querySelectorAll('[role="tab"]')].some(el => /^Context$|^上下文$/i.test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true'),
        readyExpr: () => {
          const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
          if (pane === null) return false
          const cards = pane.querySelectorAll('.lc-card').length
          const hasChart = Boolean(pane.querySelector('.lc-donut, .lc-fit-svg, .lc-bars'))
          const hasNumbers = /[1-9]\d*/u.test(pane.innerText)
          return cards >= 3 && hasChart && hasNumbers && pane.querySelector('.lc-head .lc-loading-lane') === null
        },
      }))
      await scanVisibleSurface(page)

      // Scroll Context down to trigger lazy-mounted below-fold cards (Browser / Events / Files / Commands)
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsDeep',
        name: 'Context: scroll lazy-load cards',
        trigger: async () => {
          await page.evaluate(() => {
            const sc = document.querySelector('[data-conversation-scroll]')
            if (sc !== null) sc.scrollTop = sc.scrollHeight
          })
        },
        feedbackExpr: () => (document.querySelector('[data-conversation-scroll]')?.scrollTop ?? 0) > 50,
        readyExpr: () => {
          const pane = document.querySelector('[data-conversation-view-active]')
          if (pane === null) return false
          const skeletons = pane.querySelectorAll('.lc-deferred-skeleton, .lc-loading-lane').length
          const loaded = Boolean(pane.querySelector('.lc-events-card, .lc-br-scroll, .lc-cmd-row'))
          return skeletons === 0 && loaded
        },
        triggerEvent: 'manual',
      }))

      // Click an event filter pill inside Context Events card
      const filterBtn = page.locator('[data-conversation-view-active] .lc-events-card button[data-kind="inject"]').first()
      if (await filterBtn.count() > 0) {
        push(await measureLayeredStep(page, probe, {
          group: '6-TabsDeep',
          name: 'Context: event filter toggle',
          trigger: () => filterBtn.click(),
          feedbackExpr: () => document.querySelector('[data-conversation-view-active] .lc-events-card button[data-kind="inject"]')?.getAttribute('aria-pressed') === 'true',
          readyExpr: () => document.querySelector('[data-conversation-view-active] .lc-events-card button[data-kind="inject"]')?.getAttribute('aria-pressed') === 'true',
        }))
      }
    }

    // 6.3 Fleet cold (10 subagents -> AgentGraph + MissionPulse)
    const fleetTab = page.getByRole('tab', { name: /^Fleet$|^编队$/i }).first()
    if (hasContextPlugin && await fleetTab.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsCold',
        name: 'Tab: Fleet (cold + 10 subagents)',
        trigger: () => fleetTab.click(),
        feedbackExpr: () => [...document.querySelectorAll('[role="tab"]')].some(el => /^Fleet$|^编队$/i.test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true'),
        readyExpr: () => {
          const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
          if (pane === null) return false
          const busy = pane.querySelector('[aria-busy="true"], .lc-loading-lane, .lc-deferred-skeleton')
          const hasPulse = pane.querySelector('.lc-pulse-header, .lc-pulse-stats, .lc-pulse-tasks') !== null
          return busy === null && hasPulse && /[1-9]\d*/u.test(pane.innerText)
        },
      }))
      await scanVisibleSurface(page)

      // Interactive Fleet work filter button
      const fleetFilterBtn = page.locator('[data-conversation-view-active] .lc-pulse-work-filters button').nth(1)
      if (await fleetFilterBtn.count() > 0) {
        push(await measureLayeredStep(page, probe, {
          group: '6-TabsDeep',
          name: 'Fleet: work filter toggle',
          trigger: () => fleetFilterBtn.click(),
          feedbackExpr: () => {
            const btn = document.querySelectorAll('[data-conversation-view-active] .lc-pulse-work-filters button')[1]
            return btn?.className.includes('lc-gran-on') === true || btn?.getAttribute('aria-pressed') === 'true'
          },
          readyExpr: () => {
            const btn = document.querySelectorAll('[data-conversation-view-active] .lc-pulse-work-filters button')[1]
            return btn?.className.includes('lc-gran-on') === true || btn?.getAttribute('aria-pressed') === 'true'
          },
        }))
      }
    }

    // 6.4 Return to Chat + Warm tab round-trip (after Context was scrolled & expanded!)
    const chatTab = page.getByRole('tab', { name: /^Chat$|^对话$/i }).first()
    if (await chatTab.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsWarm',
        name: 'Tab: Chat (warm return)',
        trigger: () => chatTab.click(),
        feedbackExpr: () => [...document.querySelectorAll('[role="tab"]')].some(el => /^Chat$|^对话$/i.test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true'),
        readyExpr: () => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').length > 150,
      }))
    }

    for (const [label, rx] of [
      ['Trajectory', /^Trajectory$|^轨迹$/i],
      ['Context', /^Context$|^上下文$/i],
      ['Fleet', /^Fleet$|^编队$/i],
    ] as const) {
      const tab = page.getByRole('tab', { name: rx }).first()
      if (await tab.count() === 0) continue
      push(await measureLayeredStep(page, probe, {
        group: '6-TabsWarm',
        name: `Tab: ${label} (warm settled)`,
        trigger: () => tab.click(),
        feedbackExpr: pattern => [...document.querySelectorAll('[role="tab"]')].some(el => new RegExp(pattern, 'i').test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true'),
        readyExpr: pattern => {
          const selected = [...document.querySelectorAll('[role="tab"]')].some(el => new RegExp(pattern, 'i').test((el.textContent ?? '').trim()) && el.getAttribute('aria-selected') === 'true')
          const pane = document.querySelector<HTMLElement>('[data-conversation-view-active]')
          return selected && pane !== null && pane.innerText.length > 80
        },
        arg: rx.source,
      }))
    }

    // -------------------------------------------------------------------------
    // [7] Subagent List Expand / Collapse & Right Sidebar Toggle
    // -------------------------------------------------------------------------
    console.log('\n--- [7] Subagents & Right Sidebar ---')
    const subagentToggle = page.locator(
      'button[aria-label*="descendants" i], button[aria-label*="子智能体"], button[aria-label*="subagent" i], aside button:has-text("Expand"), aside button:has-text("展开")',
    ).first()
    if (await subagentToggle.count() > 0) {
      const beforeText = (await subagentToggle.textContent()) ?? ''
      push(await measureLayeredStep(page, probe, {
        group: '7-Subagents',
        name: 'Subagents: expand list',
        trigger: () => subagentToggle.click(),
        feedbackExpr: () => document.body.innerText.includes('worker-1') || document.body.innerText.includes('E2E_SUBAGENT_1') || [...document.querySelectorAll('button')].some(b => /Collapse|收起/i.test(b.getAttribute('aria-label') ?? b.textContent ?? '')),
        readyExpr: () => document.body.innerText.includes('worker-1') || document.body.innerText.includes('E2E_SUBAGENT_1'),
        arg: beforeText,
        timeoutMs: 3_000,
      }))
    }

    // Right sidebar: ensure open -> switch tab -> collapse -> reopen (handles either initial collapsed or expanded state)
    const openRightBtn = page.locator('button[aria-label="Open right sidebar"], button[aria-label="打开右侧边栏"]').first()
    const collapseRightBtn = page.locator('button[aria-label="Collapse right sidebar"], button[aria-label="收起右侧边栏"]').first()
    const startsCollapsed = await page.evaluate(() => Boolean(document.querySelector('[data-rightbar-collapsed]')))
    if (startsCollapsed && await openRightBtn.count() > 0) {
      push(await measureLayeredStep(page, probe, {
        group: '7-RightSidebar',
        name: 'RightSidebar: open panel',
        trigger: () => openRightBtn.click(),
        feedbackExpr: () => !document.querySelector('[data-rightbar-collapsed]'),
        readyExpr: () => {
          const col = document.querySelector<HTMLElement>('[data-rightbar-col]')
          return !document.querySelector('[data-rightbar-collapsed]') && col !== null && col.getBoundingClientRect().width > 100
        },
        timeoutMs: 3_000,
      }))
    }
    const rightTabs = page.locator('[data-rightbar-col] [role="tab"]')
    if (await rightTabs.count() >= 2) {
      const secondTab = rightTabs.nth(1)
      const secondLabel = ((await secondTab.getAttribute('aria-label')) || (await secondTab.textContent()) || 'Tab 2').trim()
      push(await measureLayeredStep(page, probe, {
        group: '7-RightSidebar',
        name: `RightSidebar tab: ${secondLabel.slice(0, 14)}`,
        trigger: () => secondTab.click(),
        feedbackExpr: () => document.querySelectorAll('[data-rightbar-col] [role="tab"]')[1]?.getAttribute('aria-selected') === 'true',
        readyExpr: () => document.querySelectorAll('[data-rightbar-col] [role="tab"]')[1]?.getAttribute('aria-selected') === 'true',
        timeoutMs: 3_000,
      }))
    }
    if (await collapseRightBtn.count() > 0 && await collapseRightBtn.isVisible()) {
      push(await measureLayeredStep(page, probe, {
        group: '7-RightSidebar',
        name: 'RightSidebar: collapse panel',
        trigger: () => collapseRightBtn.click(),
        feedbackExpr: () => Boolean(document.querySelector('[data-rightbar-collapsed]')),
        readyExpr: () => Boolean(document.querySelector('[data-rightbar-collapsed]')),
        timeoutMs: 3_000,
      }))
    }
    if (!startsCollapsed && await openRightBtn.count() > 0 && await openRightBtn.isVisible()) {
      push(await measureLayeredStep(page, probe, {
        group: '7-RightSidebar',
        name: 'RightSidebar: reopen panel',
        trigger: () => openRightBtn.click(),
        feedbackExpr: () => !document.querySelector('[data-rightbar-collapsed]'),
        readyExpr: () => {
          const col = document.querySelector<HTMLElement>('[data-rightbar-col]')
          return !document.querySelector('[data-rightbar-collapsed]') && col !== null && col.getBoundingClientRect().width > 100
        },
        timeoutMs: 3_000,
      }))
    }
    await scanVisibleSurface(page)

    // -------------------------------------------------------------------------
    // [8] Live Offline Replay Streaming + Concurrent User Typing Overlap
    // -------------------------------------------------------------------------
    console.log('\n--- [8] Live Offline Streaming + Concurrent Typing ---')
    if (corpus !== null) {
      // Switch back to Peer session so streaming appends cleanly to a short persisted conversation.
      const peerBtnAgain = page.getByText(corpus.peerSessionTitle).first()
      await peerBtnAgain.click()
      await page.waitForFunction(
        sid => document.querySelector('[data-conversation-content]')?.getAttribute('data-conversation-session') === sid
          && document.querySelector('[data-conversation-content]')?.getAttribute('data-content-phase') === 'active',
        corpus.peerSessionId,
      )
      const streamEditor = page.locator('[data-composer-input][contenteditable="true"]:visible').last()
      await streamEditor.click()
      await page.keyboard.type('Run offline streaming overlap check')
      const settledPromise = scaffold.whenTurnSettled(15_000)
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Stream: Enter -> first chunk visible',
        trigger: () => page.keyboard.press('Enter'),
        feedbackExpr: marker => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(marker)
          || document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="停止"]').length > 0,
        readyExpr: marker => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(marker),
        arg: STREAM_START_MARKER,
        triggerEvent: 'keydown',
        quietMs: 0,
      }))

      // While the reply is actively streaming, verify concurrent composer input does not freeze.
      const overlapDuringStream = await page.evaluate(
        done => !(document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(done),
        STREAM_DONE_MARKER,
      )
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Stream: concurrent draft typing',
        trigger: () => page.keyboard.type('draft while streaming'),
        feedbackExpr: () => (document.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"]')?.textContent ?? '').includes('draft'),
        readyExpr: () => (document.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"]')?.textContent ?? '').includes('draft while streaming'),
        triggerEvent: 'keydown',
        quietMs: 40,
      }))
      expect(overlapDuringStream, 'Concurrent typing must start while replay stream is still in-flight').toBe(true)
      await page.waitForFunction(
        done => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(done),
        STREAM_DONE_MARKER,
      )
      await settledPromise

      // Clear the concurrent draft left from Turn 1, then measure:
      // 1) Send (Enter) -> Stop button visible & enabled
      // 2) Stop button click -> stream genuinely cancelled & Stop button reverts to Send/idle
      await streamEditor.click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.press('Backspace')
      await page.keyboard.type('Run offline stop latency check')
      const cancelTurnSettled = scaffold.whenTurnSettled(15_000)
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Stream: Send -> Stop button ready',
        trigger: () => page.keyboard.press('Enter'),
        feedbackExpr: () => {
          const card = document.querySelector('[data-composer-card]')
          if (card === null) return false
          return card.querySelector('[data-sending], [aria-busy="true"], button[aria-label*="Stop" i], button[aria-label*="停止"]') !== null
        },
        readyExpr: () => {
          const stopBtn = document.querySelector<HTMLButtonElement>(
            '[data-composer-card] button[aria-label*="Stop" i]:not([disabled]), [data-composer-card] button[aria-label*="停止"]:not([disabled])',
          )
          return stopBtn !== null && stopBtn.getBoundingClientRect().width > 0
        },
        triggerEvent: 'keydown',
        quietMs: 0,
      }))
      // Wait for the first chunk so cancellation runs mid-stream rather than before emission starts.
      await page.waitForFunction(
        marker => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(marker),
        CANCEL_START_MARKER,
        { timeout: 3_000 },
      )
      const beforeStopFinished = await page.evaluate(
        done => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(done),
        CANCEL_DONE_MARKER,
      )
      expect(beforeStopFinished, 'Turn 2 must still be streaming before queue/stop checks').toBe(false)

      // Exercise Queue Dock while streaming:
      // 1) Enqueue item A -> verify dock renders it -> Delete item A -> measure removal latency
      // 2) Enqueue item B -> verify dock renders it -> Steer item B -> measure steer latency
      await streamEditor.click()
      await page.keyboard.type('E2E_QUEUE_DELETE_ITEM')
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Queue: enqueue while streaming',
        trigger: () => page.keyboard.press('Enter'),
        feedbackExpr: () => document.querySelector('[data-queue-dock]') !== null
          || document.querySelector('[data-composer-card] [data-sending]') !== null,
        readyExpr: () => {
          const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
          if (dock === null || !dock.innerText.includes('E2E_QUEUE_DELETE_ITEM')) return false
          return dock.querySelector('button[aria-label*="Remove" i]:not([disabled]), button[aria-label*="删除"]:not([disabled])') !== null
        },
        triggerEvent: 'keydown',
        quietMs: 0,
      }))

      const removeQueueBtn = page.locator(
        '[data-queue-dock] button[aria-label*="Remove" i]:not([disabled]), [data-queue-dock] button[aria-label*="删除"]:not([disabled])',
      ).first()
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Queue: delete item',
        trigger: () => removeQueueBtn.click(),
        feedbackExpr: () => {
          const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
          return dock === null || !dock.innerText.includes('E2E_QUEUE_DELETE_ITEM') || dock.querySelector('[data-queue-busy="remove"]') !== null
        },
        readyExpr: () => {
          const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
          return dock === null || !dock.innerText.includes('E2E_QUEUE_DELETE_ITEM')
        },
        quietMs: 0,
      }))

      await streamEditor.click()
      await page.keyboard.type('E2E_QUEUE_STEER_ITEM')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => {
        const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
        return dock !== null
          && dock.innerText.includes('E2E_QUEUE_STEER_ITEM')
          && dock.querySelector('button[aria-label*="Steer" i]:not([disabled]), button[aria-label*="插话"]:not([disabled])') !== null
      }, { timeout: 3_000 })

      const steerQueueBtn = page.locator(
        '[data-queue-dock] button[aria-label*="Steer" i]:not([disabled]), [data-queue-dock] button[aria-label*="插话"]:not([disabled])',
      ).first()
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Queue: steer item',
        trigger: () => steerQueueBtn.click(),
        feedbackExpr: () => {
          const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
          return dock === null || !dock.innerText.includes('E2E_QUEUE_STEER_ITEM') || dock.querySelector('[data-queue-busy="steer"]') !== null
        },
        readyExpr: () => {
          const dock = document.querySelector<HTMLElement>('[data-queue-dock]')
          return dock === null || !dock.innerText.includes('E2E_QUEUE_STEER_ITEM')
        },
        quietMs: 0,
      }))

      const stopBtn = page.locator(
        '[data-composer-card] button[aria-label*="Stop" i]:not([disabled]), [data-composer-card] button[aria-label*="停止"]:not([disabled])',
      ).first()
      push(await measureLayeredStep(page, probe, {
        group: '8-LiveStream',
        name: 'Stream: Stop click -> cancelled',
        trigger: () => stopBtn.click(),
        feedbackExpr: () => document.querySelector(
          '[data-composer-card] button[data-stopping], [data-composer-card] button[aria-label*="Stop" i][disabled], [data-composer-card] button[aria-label*="停止"][disabled]',
        ) !== null || document.querySelector(
          '[data-composer-card] button[aria-label*="Stop" i], [data-composer-card] button[aria-label*="停止"]',
        ) === null,
        readyExpr: () => {
          const card = document.querySelector('[data-composer-card]')
          if (card === null) return false
          const stopStillVisible = card.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"]') !== null
          const sendRestored = card.querySelector('button[aria-label*="Send" i], button[aria-label*="发送"]') !== null
          return !stopStillVisible && sendRestored
        },
        quietMs: 40,
      }))
      await cancelTurnSettled
      await page.waitForTimeout(150)
      const afterStopFinished = await page.evaluate(
        done => (document.querySelector<HTMLElement>('[data-conversation-view-active]')?.innerText ?? '').includes(done),
        CANCEL_DONE_MARKER,
      )
      expect(afterStopFinished, 'Stream must halt after clicking Stop and never emit the final done marker').toBe(false)
    }

    const surfaceAudit: SurfaceAuditReport = await collectSurfaceAudit(page)
    const totalWallMs = Math.round(performance.now() - suiteStart)
    const peakRssBytes = process.memoryUsage().rss
    await mkdir(REPORT_DIR, { recursive: true })
    await writeFile(REPORT_FILE, JSON.stringify({
      timestamp: new Date().toISOString(),
      profile,
      cpuThrottleRate,
      totalWallMs,
      scaffoldBootMs,
      surfaceAudit,
      blockedBrowserRequests: browserNetGuard.blocked,
      blockedHostRequests: hostNetGuard.blocked,
      results,
    }, null, 2), 'utf8')

    console.log(`\n=== SUMMARY ===`)
    console.log(`Total wall=${totalWallMs}ms | Profile=${profile} (${cpuThrottleRate}x CPU) | Steps=${results.length} | Passed=${results.filter(r => r.ok).length} | Failed=${results.filter(r => !r.ok).length}`)
    console.log(`Interactive surface audit: ${surfaceAudit.totalTouched}/${surfaceAudit.totalDiscovered} visible controls exercised (${surfaceAudit.coveragePct}%)`)
    for (const region of surfaceAudit.byRegion) {
      const uncovered = region.uncoveredSample.length > 0 ? ` | uncovered sample: ${region.uncoveredSample.slice(0, 4).join(', ')}` : ''
      console.log(`  region=${region.region.padEnd(9)} ${String(region.touched).padStart(2)}/${String(region.discovered).padStart(2)}${uncovered}`)
    }
    console.log(`External network blocked: browser=${browserNetGuard.blocked.length}, host=${hostNetGuard.blocked.length}`)
    if (hostNetGuard.blocked.length > 0) {
      console.log(`  (Host attempted & blocked offline: ${hostNetGuard.blocked.map(b => `${b.api} ${b.target}`).join(', ')})`)
    }

    // Record headline timings into the shared benchmark scaling report.
    const timingMap: Record<string, Timing> = {
      coldLoad: { ms: coldLoadMs, ioShare: 0.15 },
    }
    const largeSwitch = results.find(r => r.name.includes('SPA switch -> Large'))
    if (largeSwitch !== undefined) timingMap.sessionSwitch = { ms: largeSwitch.readyMs, ioShare: 0.15 }
    const trajCold = results.find(r => r.name === 'Tab: Trajectory (cold + rows)')
    if (trajCold !== undefined) timingMap.trajectoryCold = { ms: trajCold.readyMs, ioShare: 0.1 }
    const ctxCold = results.find(r => r.name === 'Tab: Context (cold + charts)')
    if (ctxCold !== undefined) timingMap.contextCold = { ms: ctxCold.readyMs, ioShare: 0.25 }
    const fleetCold = results.find(r => r.name === 'Tab: Fleet (cold + 10 subagents)')
    if (fleetCold !== undefined) timingMap.fleetCold = { ms: fleetCold.readyMs, ioShare: 0.2 }
    const warmTabs = results.filter(r => r.group === '6-TabsWarm' && r.ok)
    if (warmTabs.length > 0) timingMap.warmTabMax = { ms: Math.max(...warmTabs.map(r => r.readyMs)), ioShare: 0.05 }
    const modelList = results.find(r => r.name === 'Composer: model list ready')
    if (modelList !== undefined) timingMap.modelListReady = { ms: modelList.readyMs, ioShare: 0.1 }
    const sendToStop = results.find(r => r.name === 'Stream: Send -> Stop button ready')
    if (sendToStop !== undefined) timingMap.sendToStop = { ms: sendToStop.readyMs, ioShare: 0.15 }
    const queueDelete = results.find(r => r.name === 'Queue: delete item')
    if (queueDelete !== undefined) timingMap.queueDelete = { ms: queueDelete.readyMs, ioShare: 0.15 }
    const queueSteer = results.find(r => r.name === 'Queue: steer item')
    if (queueSteer !== undefined) timingMap.queueSteer = { ms: queueSteer.readyMs, ioShare: 0.15 }
    const stopToCancel = results.find(r => r.name === 'Stream: Stop click -> cancelled')
    if (stopToCancel !== undefined) timingMap.stopToCancel = { ms: stopToCancel.readyMs, ioShare: 0.15 }
    const streamFirst = results.find(r => r.name === 'Stream: Enter -> first chunk visible')
    if (streamFirst !== undefined) timingMap.streamFirstChunk = { ms: streamFirst.readyMs, ioShare: 0.1 }
    const streamInput = results.find(r => r.name === 'Stream: concurrent draft typing')
    if (streamInput !== undefined) timingMap.streamConcurrentInput = { ms: streamInput.readyMs, ioShare: 0.05 }
    recordTimings(BENCH_CASE, timingMap, {
      coldLoad: BUDGETS.coldLoadReadyMs,
      sessionSwitch: BUDGETS.sessionSwitchReadyMs,
      trajectoryCold: BUDGETS.tabColdReadyMs,
      contextCold: BUDGETS.tabColdReadyMs,
      fleetCold: BUDGETS.tabColdReadyMs,
      warmTabMax: BUDGETS.tabWarmReadyMs,
      modelListReady: BUDGETS.modelListReadyMs,
      sendToStop: BUDGETS.sendToStopReadyMs,
      queueDelete: BUDGETS.queueActionReadyMs,
      queueSteer: BUDGETS.queueActionReadyMs,
      stopToCancel: BUDGETS.stopToCancelReadyMs,
      streamFirstChunk: BUDGETS.streamFirstChunkReadyMs,
      streamConcurrentInput: BUDGETS.streamConcurrentInputMs,
    })
    recordPeakMemory(BENCH_CASE, { hostPeakRss: Math.round((peakRssBytes / 1_048_576) * 10) / 10 })

    await browserNetGuard.dispose()

    // Strict invariants:
    // 1. Every executed interactive step succeeded.
    const failedSteps = results.filter(r => !r.ok)
    expect(failedSteps, `Failed interactive steps: ${JSON.stringify(failedSteps)}`).toEqual([])
    // 2. Surface coverage guard: ensure all major interactive groups actually ran (no silent skips).
    expect(results.length, 'Interactive E2E suite must exercise at least 42 steps').toBeGreaterThanOrEqual(42)
    const executedGroups = new Set(results.map(r => r.group))
    for (const requiredGroup of ['1-Boot', '1-Sidebar', '2-GlobalPanels', '3-Settings', '4-SessionSwitch', '5-Composer', '6-TabsCold', '6-TabsWarm', '7-RightSidebar', '8-LiveStream']) {
      expect(executedGroups.has(requiredGroup), `Missing coverage for group ${requiredGroup}`).toBe(true)
    }
    expect(surfaceAudit.totalTouched).toBeGreaterThanOrEqual(25)
    // 3. Offline network isolation: every non-loopback attempt was synchronously blocked (0 external egress),
    //    and no unexpected external host (e.g. LLM API / telemetry) was ever targeted.
    const KNOWN_BLOCKED_OFFLINE_HOSTS = new Set([
      'cdn.simpleicons.org',
      'models.dev',
      'registry.npmjs.org',
      'registry.npmmirror.com',
      'raw.githubusercontent.com',
      'gh-proxy.org',
    ])
    const unexpectedExternal = [...browserNetGuard.blocked, ...hostNetGuard.blocked].filter((attempt) => {
      try {
        const parsed = new URL(attempt.target)
        const host = parsed.hostname.toLowerCase()
        if (KNOWN_BLOCKED_OFFLINE_HOSTS.has(host)) return false
        // Post-turn balance refresh probe is safely aborted offline; LLM completion routes remain strictly forbidden.
        if (host === 'api.deepseek.com' && parsed.pathname === '/user/balance') return false
        return true
      } catch {
        return true
      }
    })
    expect(unexpectedExternal, `Unexpected external network attempts: ${JSON.stringify(unexpectedExternal)}`).toEqual([])
    // 4. Headline latency & total runtime budgets (enforced on the reviewed default fast profile).
    if (isDefaultGate) {
      expect(coldLoadMs).toBeLessThanOrEqual(BUDGETS.coldLoadReadyMs)
      if (largeSwitch !== undefined) expect(largeSwitch.readyMs).toBeLessThanOrEqual(BUDGETS.sessionSwitchReadyMs)
      if (trajCold !== undefined) expect(trajCold.readyMs).toBeLessThanOrEqual(BUDGETS.tabColdReadyMs)
      if (ctxCold !== undefined) expect(ctxCold.readyMs).toBeLessThanOrEqual(BUDGETS.tabColdReadyMs)
      if (fleetCold !== undefined) expect(fleetCold.readyMs).toBeLessThanOrEqual(BUDGETS.tabColdReadyMs)
      for (const warm of warmTabs) expect(warm.readyMs).toBeLessThanOrEqual(BUDGETS.tabWarmReadyMs)
      if (modelList !== undefined) expect(modelList.readyMs).toBeLessThanOrEqual(BUDGETS.modelListReadyMs)
      if (sendToStop !== undefined) expect(sendToStop.readyMs).toBeLessThanOrEqual(BUDGETS.sendToStopReadyMs)
      if (queueDelete !== undefined) expect(queueDelete.readyMs).toBeLessThanOrEqual(BUDGETS.queueActionReadyMs)
      if (queueSteer !== undefined) expect(queueSteer.readyMs).toBeLessThanOrEqual(BUDGETS.queueActionReadyMs)
      if (stopToCancel !== undefined) expect(stopToCancel.readyMs).toBeLessThanOrEqual(BUDGETS.stopToCancelReadyMs)
      if (streamFirst !== undefined) expect(streamFirst.readyMs).toBeLessThanOrEqual(BUDGETS.streamFirstChunkReadyMs)
      if (streamInput !== undefined) expect(streamInput.readyMs).toBeLessThanOrEqual(BUDGETS.streamConcurrentInputMs)
      expect(totalWallMs).toBeLessThanOrEqual(SUITE_WALL_BUDGET_MS)
    }
  } finally {
    await browser?.close()
    await scaffold?.close()
    await rm(replayTmpDir, { recursive: true, force: true })
    hostNetGuard.dispose()
  }
}, 120_000)
