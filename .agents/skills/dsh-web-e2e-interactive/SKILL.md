---
name: dsh-web-e2e-interactive
description: 'Use when verifying Web UI changes, investigating user-perceived frontend latency or freezes, adding new interactive controls or fork plugins, or running full-surface offline Web E2E regression benchmarks via pnpm run test:bench:e2e-interactive.'
---

# Web Interactive 4-Layer E2E Benchmark

Use `benchmarks/web-interaction-e2e/` to measure real user-perceived latency and verify interactive correctness across the built Web application and mounted fork plugins (`fork-plugins/dsh-context`) with zero external network traffic and zero mutation of user session data.

## When to run

- After modifying client UI components, layout, routing, state stores, session views, composer controls, or `fork-plugins/dsh-context`.
- When investigating reported Web sluggishness, UI freezes, slow panel/tab switches, or background RPC bursts.
- Before pushing or cutting a fork release that touches `packages/client/`, `packages/api/`, `apps/web/`, or `fork-plugins/`.

## Commands

Ensure built artifacts exist first (`pnpm run build:artifacts`, plus `pnpm --dir fork-plugins/dsh-context run build` when editing `dsh-context`):

```sh
# Default fast gate (~19s, 46 interactive steps, reviewed regression budgets enforced)
pnpm run test:bench:e2e-interactive

# Heavy stress profile + 4x Chromium CPU throttling (diagnostic laptop/scale simulation)
DSH_E2E_PROFILE=heavy DSH_E2E_CPU_THROTTLE=4 pnpm run test:bench:e2e-interactive

# Read-only local corpus profiling (clones into ephemeral tmpdir; never writes to source)
DSH_E2E_CORPUS_DIR=/path/to/sessions pnpm run test:bench:e2e-interactive
```

Raw per-step metrics and the automatic interactive surface coverage audit are written to `benchmarks/.dsh-report/web-interaction-e2e.json`, and headline endpoints feed `benchmarks/.dsh-report/report.html`.

## Reading the four-layer metrics

Never judge responsiveness by first-paint feedback (`fb`) alone; read all four layers reported per step by [layered-probe.ts](../../../benchmarks/web-interaction-e2e/layered-probe.ts):

| Layer | Field | What it proves | Common trap if ignored |
| --- | --- | --- | --- |
| 1. Feedback | `fb` (`feedbackMs`) | First visual acknowledgement + `rAF` paint | Can show `20 ms` while the panel is still a skeleton or empty header |
| 2. Ready | `ready` (`readyMs`) | Real data, non-zero numeric values, and cleared loading states + `rAF` paint | Reflects when the user actually sees usable content |
| 3. Settled | `settled` (`settledMs`) | Last DOM mutation, LongTask, or CDP HTTP/WebSocket frame before a 60 ms quiet window | Exposes multi-second trailing HTTP waterfalls or polling storms |
| 4. Blocking | `freeze` (`maxFreezeMs`), `TBT` (`tbtMs`) | Worst single main-thread freeze (`max(LongTask, LoAF)`) and Total Blocking Time | Exposes input jank and dropped frames hidden by average timings |

Inspect the trailing `WS=` and `HTTP=` columns when `ready` or `settled` exceeds `200 ms`; they identify the exact slowest Host route or WebSocket burst responsible.

## Adding new interactive coverage

When adding a new Web control, panel, tab, dialog, or numeric display, extend [web-interaction-e2e.bench.ts](../../../benchmarks/web-interaction-e2e/web-interaction-e2e.bench.ts) in the same change:

- **Check the surface audit first.** Every run prints `Interactive surface audit: touched/discovered` per region (`composer`, `dock`, `header`, `main`, `modal`, `rightbar`, `sidebar`) and writes `surfaceAudit.byRegion[].uncoveredSample` to `benchmarks/.dsh-report/web-interaction-e2e.json`. Use it to confirm new controls are actually reached.
- **Write strict, non-optimistic `readyExpr` predicates.** Wait for real loaded cards, rows, or non-zero numeric text and verify loading attributes (`[aria-busy="true"]`, `[data-plugin-loading]`, `.lc-deferred-skeleton`) are absent. Never satisfy `readyExpr` with static headers or toolbar chrome.
- **Pass arguments explicitly via `arg`.** `feedbackExpr` and `readyExpr` are serialized into the browser via `toString()`; never close over Node variables inside them, or the browser probe will fail with `ReferenceError`.
- **Keep the default fast profile near 20 seconds.** Add dense stress data (extra turns, nested subagents, heavy tables) under `corpusScaleFor('heavy')` in [synthetic-corpus.ts](../../../benchmarks/web-interaction-e2e/synthetic-corpus.ts) while keeping the default `fast` profile compact enough for routine local and CI runs.

## Hard isolation invariants

- **Never mutate user session data.** `launchWebScaffold` must keep `persistenceRoot`, `workspaceCwd`, and `harnessHome` inside `os.tmpdir()`. External corpus profiling must always go through `cloneReadOnlyCorpus()`.
- **Zero external network egress.** Keep both `installHostLoopbackGuard()` and `installBrowserLoopbackGuard()` active from [network-guard.ts](../../../benchmarks/web-interaction-e2e/network-guard.ts). Never whitelist an LLM completion endpoint or disable the guard to work around a failure; fix the caller or keep the request blocked.
- **Never override budgets through environment variables.** `DSH_E2E_PROFILE`, `DSH_E2E_CPU_THROTTLE`, and `DSH_E2E_CORPUS_DIR` select diagnostic workloads only; reviewed regression budgets in [web-interaction-e2e.bench.ts](../../../benchmarks/web-interaction-e2e/web-interaction-e2e.bench.ts) remain source constants enforced on the default `fast` gate.
