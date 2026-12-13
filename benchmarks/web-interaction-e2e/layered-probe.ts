/** True 4-layer end-to-end browser interaction & performance measurement engine. */
import { performance } from 'node:perf_hooks'
import type { CDPSession, Page } from 'playwright'

interface BrowserProbeState {
  armStep(fbSrc: string, rdSrc: string, passedArg: unknown, trig: string): void
  readyMs(): number | null
  evalError(): string | null
  isQuiet(quietMs: number): boolean
  finishStep(): {
    feedbackMs: number | null
    readyMs: number | null
    pageSettledMs: number
    maxFreezeMs: number
    tbtMs: number
    longTaskCount: number
    evalError: string | null
  }
}

interface ProbeWindow extends Window {
  __dshLayeredProbe?: BrowserProbeState
}

/** Completed HTTP request telemetry captured via CDP Network. */
export interface HttpSample {
  readonly url: string
  readonly ms: number
  readonly bytes: number
  readonly status: number
}

/** Complete 4-layer E2E verdict for one user interaction. */
export interface LayeredInteractionResult {
  readonly group: string
  readonly name: string
  readonly ok: boolean
  /** Trigger -> first visual feedback + rAF paint (ms). */
  readonly feedbackMs: number
  /** Trigger -> real content rendered, numeric values verified, no loading skeletons + rAF paint (ms). */
  readonly readyMs: number
  /** Trigger -> last network/DOM/longtask activity before quiet window (ms). */
  readonly settledMs: number
  /** Maximum single main-thread freeze (max of LongTask and LoAF) over [trigger..settled] (ms). */
  readonly maxFreezeMs: number
  /** Total Blocking Time = sum(max(0, longTask - 50)) over [trigger..settled] (ms). */
  readonly tbtMs: number
  readonly longTaskCount: number
  readonly wsKB: number
  readonly wsFrames: number
  readonly httpCount: number
  readonly slowestHttp: string | null
  readonly hostRssMB: number
  readonly error?: string
}

/** Browser + CDP probe handle attached to a single Playwright Page. */
export interface LayeredProbeHandle {
  readonly net: {
    readonly inflight: Map<string, { url: string; t0: number }>
    readonly completed: HttpSample[]
    wsFrames: number
    wsBytes: number
    lastNetAt: number
  }
  resetNet(): void
}

/** Configuration for measuring a single interactive step. */
export interface MeasureStepOptions<Arg = null> {
  readonly group: string
  readonly name: string
  readonly trigger: () => Promise<void>
  /** Predicate evaluated inside the browser page for first visual feedback. */
  readonly feedbackExpr: (arg: Arg) => boolean
  /** Predicate evaluated inside the browser page for real content readiness (no skeletons, data visible). */
  readonly readyExpr: (arg: Arg) => boolean
  readonly arg?: Arg
  readonly triggerEvent?: 'click' | 'keydown' | 'manual'
  readonly timeoutMs?: number
  readonly quietMs?: number
}

const delay = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

/** Plain JS injected into every page load via addInitScript so Vitest/esbuild helpers never leak into browser scope. */
const INIT_PROBE_SCRIPT = `(() => {
  const longTasks = [];
  const loafs = [];
  let lastMutAt = performance.now();
  let lastLongTaskEndAt = 0;
  let step = null;

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({ start: entry.startTime, dur: Math.round(entry.duration * 10) / 10 });
        const end = entry.startTime + entry.duration;
        if (end > lastLongTaskEndAt) lastLongTaskEndAt = end;
      }
    }).observe({ type: 'longtask', buffered: false });
  } catch {}

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        loafs.push({ start: entry.startTime, dur: Math.round(entry.duration * 10) / 10 });
      }
    }).observe({ type: 'long-animation-frame', buffered: false });
  } catch {}

  function attachBodyObserver() {
    if (!document.body) { setTimeout(attachBodyObserver, 10); return; }
    new MutationObserver(() => {
      lastMutAt = performance.now();
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  }
  attachBodyObserver();

  window.__dshLayeredProbe = {
    armStep(fbSrc, rdSrc, passedArg, trig) {
      if (step) {
        step.done = true;
        if (step.obs) step.obs.disconnect();
        if (step.timer !== null) clearInterval(step.timer);
      }
      longTasks.length = 0;
      loafs.length = 0;
      lastLongTaskEndAt = 0;
      const fbFn = new Function('arg', 'return (' + fbSrc + ')(arg)');
      const rdFn = new Function('arg', 'return (' + rdSrc + ')(arg)');
      const current = { t0: 0, feedbackMs: null, readyMs: null, readyAt: 0, done: false, timer: null, obs: null, evalError: null };
      step = current;

      function check() {
        if (current.t0 === 0 || current.done) return;
        try {
          if (current.feedbackMs === null && fbFn(passedArg)) {
            requestAnimationFrame(() => {
              if (current.feedbackMs === null) {
                current.feedbackMs = Math.round((performance.now() - current.t0) * 10) / 10;
              }
            });
          }
          if (current.readyMs === null && rdFn(passedArg)) {
            requestAnimationFrame(() => {
              if (current.readyMs === null) {
                current.readyAt = performance.now();
                current.readyMs = Math.round((current.readyAt - current.t0) * 10) / 10;
              }
            });
          }
        } catch (err) {
          current.evalError = String(err && err.message ? err.message : err);
          current.done = true;
        }
      }

      function arm() {
        if (current.t0 !== 0) return;
        current.t0 = performance.now();
        lastMutAt = current.t0;
        queueMicrotask(check);
        current.obs = new MutationObserver(check);
        current.obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        current.timer = setInterval(check, 16);
      }

      if (trig === 'manual') {
        arm();
      } else {
        window.addEventListener(trig, arm, { capture: true, once: true });
      }
    },
    readyMs() {
      return step ? step.readyMs : null;
    },
    evalError() {
      return step ? step.evalError : null;
    },
    isQuiet(q) {
      const now = performance.now();
      return (now - lastMutAt) >= q && (now - lastLongTaskEndAt) >= q;
    },
    finishStep() {
      const current = step;
      step = null;
      if (current) {
        current.done = true;
        if (current.obs) current.obs.disconnect();
        if (current.timer !== null) clearInterval(current.timer);
      }
      const t0 = current && current.t0 ? current.t0 : performance.now();
      const lts = longTasks.filter(x => x.start + x.dur >= t0 - 5);
      const lfs = loafs.filter(x => x.start + x.dur >= t0 - 5);
      const maxLt = lts.length > 0 ? Math.max(...lts.map(x => x.dur)) : 0;
      const maxLoaf = lfs.length > 0 ? Math.max(...lfs.map(x => x.dur)) : 0;
      const tbt = Math.round(lts.reduce((sum, x) => sum + Math.max(0, x.dur - 50), 0));
      const lastPageAct = Math.max(current && current.readyAt ? current.readyAt : t0, lastMutAt, lastLongTaskEndAt);
      return {
        feedbackMs: current ? current.feedbackMs : null,
        readyMs: current ? current.readyMs : null,
        pageSettledMs: Math.round(Math.max(0, lastPageAct - t0)),
        maxFreezeMs: Math.round(Math.max(maxLt, maxLoaf)),
        tbtMs: tbt,
        longTaskCount: lts.length,
        evalError: current ? current.evalError : null,
      };
    },
  };
})();`

/**
 * Attach CDP Network and browser PerformanceObserver + MutationObserver probes to a page.
 * @param page - Playwright page (before first navigation).
 * @param cdp - CDP session attached to `page`.
 * @param origin - Loopback origin prefix stripped from logged HTTP paths.
 * @returns Probe handle shared across measured interactions.
 */
export async function installLayeredProbes(
  page: Page,
  cdp: CDPSession,
  origin: string,
): Promise<LayeredProbeHandle> {
  await cdp.send('Network.enable')
  const net = {
    inflight: new Map<string, { url: string; t0: number }>(),
    completed: [] as HttpSample[],
    wsFrames: 0,
    wsBytes: 0,
    lastNetAt: performance.now(),
  }
  const resetNet = (): void => {
    net.completed.length = 0
    net.wsFrames = 0
    net.wsBytes = 0
    net.lastNetAt = performance.now()
  }
  cdp.on('Network.requestWillBeSent', (ev) => {
    const url = ev.request.url
    if (!url.startsWith('http')) return
    net.inflight.set(ev.requestId, { url, t0: performance.now() })
    net.lastNetAt = performance.now()
  })
  const finish = (id: string, status: number, bytes: number): void => {
    const rec = net.inflight.get(id)
    if (rec === undefined) return
    net.inflight.delete(id)
    const now = performance.now()
    net.lastNetAt = now
    net.completed.push({
      url: rec.url.replace(origin, '').slice(0, 90),
      ms: Math.round(now - rec.t0),
      bytes,
      status,
    })
  }
  cdp.on('Network.loadingFinished', ev => { finish(ev.requestId, 200, ev.encodedDataLength) })
  cdp.on('Network.loadingFailed', ev => { finish(ev.requestId, -1, 0) })
  cdp.on('Network.webSocketFrameReceived', (ev) => {
    net.wsFrames += 1
    net.wsBytes += ev.response.payloadData.length
    net.lastNetAt = performance.now()
  })

  await page.addInitScript(INIT_PROBE_SCRIPT)

  return { net, resetNet }
}

/**
 * Execute and measure one user interaction across all 4 layers (feedback, ready, settled, blocking).
 * @param page - Playwright page running the built Web app.
 * @param probe - Installed probe handle from `installLayeredProbes`.
 * @param options - Step metadata, trigger callback, and browser predicates.
 * @returns Complete 4-layer measurement record.
 */
export async function measureLayeredStep<Arg = null>(
  page: Page,
  probe: LayeredProbeHandle,
  options: MeasureStepOptions<Arg>,
): Promise<LayeredInteractionResult> {
  const {
    group,
    name,
    trigger,
    feedbackExpr,
    readyExpr,
    arg = null as Arg,
    triggerEvent = 'click',
    timeoutMs = 8_000,
    quietMs = 60,
  } = options
  probe.resetNet()
  const hostStart = performance.now()
  try {
    await page.evaluate(({ fbSrc, rdSrc, passedArg, trig }) => {
      ;(window as ProbeWindow).__dshLayeredProbe!.armStep(fbSrc, rdSrc, passedArg, trig)
    }, { fbSrc: feedbackExpr.toString(), rdSrc: readyExpr.toString(), passedArg: arg, trig: triggerEvent })

    await trigger()

    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      const poll = await page.evaluate(() => {
        const probeApi = (window as ProbeWindow).__dshLayeredProbe!
        return { ready: probeApi.readyMs(), error: probeApi.evalError() }
      })
      if (poll.ready !== null || poll.error !== null) break
      await delay(12)
    }

    const settleDeadline = Math.min(deadline + 2_500, performance.now() + 3_000)
    while (performance.now() < settleDeadline) {
      const nowHost = performance.now()
      const netQuiet = probe.net.inflight.size === 0 && (nowHost - probe.net.lastNetAt) >= quietMs
      const pageQuiet = await page.evaluate(q => (window as ProbeWindow).__dshLayeredProbe!.isQuiet(q), quietMs)
      if (netQuiet && pageQuiet) break
      await delay(12)
    }

    const snap = await page.evaluate(() => (window as ProbeWindow).__dshLayeredProbe!.finishStep())

    const netSettledMs = Math.round(Math.max(0, probe.net.lastNetAt - hostStart))
    const settledMs = Math.max(
      snap.readyMs ?? 0,
      snap.pageSettledMs,
      probe.net.completed.length > 0 || probe.net.wsFrames > 0 ? netSettledMs : 0,
    )
    const slowest = [...probe.net.completed].sort((a, b) => b.ms - a.ms)[0]
    const hostRssMB = Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10
    const ok = snap.readyMs !== null && snap.evalError === null
    return {
      group,
      name,
      ok,
      feedbackMs: snap.feedbackMs ?? -1,
      readyMs: snap.readyMs ?? -1,
      settledMs,
      maxFreezeMs: snap.maxFreezeMs,
      tbtMs: snap.tbtMs,
      longTaskCount: snap.longTaskCount,
      wsKB: Math.round((probe.net.wsBytes / 1024) * 10) / 10,
      wsFrames: probe.net.wsFrames,
      httpCount: probe.net.completed.length,
      slowestHttp: slowest === undefined ? null : `${slowest.ms}ms ${slowest.url}`,
      hostRssMB,
      ...ok ? {} : { error: snap.evalError ?? `ready predicate timed out after ${timeoutMs}ms` },
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message.split('\n')[0] ?? error.message : String(error)
    return {
      group,
      name,
      ok: false,
      feedbackMs: -1,
      readyMs: -1,
      settledMs: -1,
      maxFreezeMs: 0,
      tbtMs: 0,
      longTaskCount: 0,
      wsKB: 0,
      wsFrames: 0,
      httpCount: 0,
      slowestHttp: null,
      hostRssMB: Math.round((process.memoryUsage().rss / 1_048_576) * 10) / 10,
      error: message.slice(0, 140),
    }
  }
}

/**
 * Format one measurement row for terminal diagnostics.
 * @param row - Completed 4-layer step result.
 * @returns Fixed-width summary line.
 */
export function formatLayeredRow(row: LayeredInteractionResult): string {
  if (!row.ok) return `  [FAIL      ] ${row.name.padEnd(32)} -> ${row.error ?? 'failed'}`
  const tier = row.readyMs >= 1000 || row.settledMs >= 1000 || row.maxFreezeMs >= 300 ? 'SEC>=1s!! '
    : row.readyMs >= 200 || row.settledMs >= 300 || row.maxFreezeMs >= 100 ? 'LAG>=200ms'
    : row.readyMs >= 50 || row.maxFreezeMs >= 50 ? 'MOD 50-200'
    : 'FAST<50ms '
  const ws = row.wsFrames > 0 ? ` | WS=${row.wsKB}KB/${row.wsFrames}f` : ''
  const http = row.slowestHttp !== null ? ` | HTTP=${row.httpCount}(max ${row.slowestHttp.slice(0, 42)})` : ''
  return `  [${tier}] ${row.name.padEnd(32)} fb=${String(row.feedbackMs).padStart(6)}ms  ready=${String(row.readyMs).padStart(6)}ms  settled=${String(row.settledMs).padStart(6)}ms  freeze=${String(row.maxFreezeMs).padStart(4)}ms  TBT=${String(row.tbtMs).padStart(4)}ms${ws}${http}`
}
