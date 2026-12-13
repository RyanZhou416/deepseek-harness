# Full-surface Web interactive E2E benchmark

English | [中文](README.zh.md)

The offline Chromium workflow in [web-interaction-e2e.bench.ts](web-interaction-e2e.bench.ts) exercises every major interactive Web control end-to-end against built Web artifacts and reports true four-layer user latency (`feedback`, `ready`, `settled`, and main-thread `maxFreeze` / `TBT`) together with CDP HTTP, WebSocket, and Host RSS telemetry.

## Run

With Web artifacts built (`pnpm run build:artifacts` and optional `fork-plugins/dsh-context` built), run `pnpm run test:bench:e2e-interactive`. Typical wall time is under 20 seconds across 46 interactive steps (see [dsh-web-e2e-interactive](../../.agents/skills/dsh-web-e2e-interactive/SKILL.md) for the agent workflow guide). The suite also participates in the serial phase of `pnpm run test:bench`.

For heavier stress profiling or slower-device simulation, pass `DSH_E2E_PROFILE=heavy` (200 turns, 24 subagents including depth-2 children, 20 extra peers) and/or `DSH_E2E_CPU_THROTTLE=4` (Chromium CDP CPU throttling). To profile a local session directory without touching it, pass `DSH_E2E_CORPUS_DIR=/path/to/sessions`: the runner clones the directory into an ephemeral `mkdtemp` persistence root and never writes to the source path.

## Isolation guarantees

Every run boots `launchWebScaffold` with ephemeral `persistenceRoot`, `workspaceCwd`, and `harnessHome` directories strictly inside `os.tmpdir()`, asserting those paths before seeding a deterministic 19-session synthetic corpus (a 64-turn main session with 10 linked subagents, a peer switch session, and 7 overflow sidebar sessions). Real user session data is never opened or mutated.

Hard loopback-only network guards wrap both Node Host egress (`fetch`, `http`, `https`, and `net.Socket.prototype.connect` in [network-guard.ts](network-guard.ts)) and Chromium browser routing (`context.route`). Every non-loopback target is synchronously aborted before any socket opens; the suite records blocked offline plugin update or icon probes and fails immediately on any unexpected external host.

## Four-layer measurements and coverage

[layered-probe.ts](layered-probe.ts) captures four complementary user-perceived timestamps per action: `feedbackMs` (first visual acknowledgement + `rAF` paint), `readyMs` (real content and non-zero numeric values rendered without loading skeletons + `rAF` paint), `settledMs` (last DOM mutation, LongTask, or CDP HTTP/WebSocket frame before a 60 ms quiet window), and `maxFreezeMs` / `tbtMs` (worst LongTask or LoAF freeze and Total Blocking Time).

The 46-step sweep covers cold load, sidebar overflow expansion and collapse/expand, Global Panels (Plugins waiting for loaded package cards, Automation tasks, Context Insights cold and warm), Account menu and Settings modal/tabs, real SPA sidebar session switches, transcript code-block copy and `Load earlier` history paging, composer typing, `/` slash menu, `@` reference menu, composer toolbar menus, Composer Dock numeric readouts and popovers (turns/steps, tokens/cache hit %, and `ContextMeter` %), Session tabs cold and warm (`Trajectory` + Detail Inspector + search filter, `Context` + lazy-scroll below-fold cards + event filter, `Fleet` + work filter, `Chat`), Subagents list expansion, Right Sidebar open/collapse, and live offline replay streaming with concurrent user draft typing. [surface-audit.ts](surface-audit.ts) passively inventories visible interactive controls across visited views and records per-region touched vs. uncovered control lists alongside raw JSON timings in `benchmarks/.dsh-report/web-interaction-e2e.json`.
