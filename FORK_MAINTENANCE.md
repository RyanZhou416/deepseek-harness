# RyanZhou416 Fork Maintenance Reference

## Summary

本文是 `RyanZhou416/deepseek-harness` 的 fork 维护真源，记录官方仓库之外仍需保留的源码行为、启动脚本、外置 DSH_HOME、插件补丁、会话数据红线、合并流程和验证入口。上游合并或插件升级不得只按文件覆盖；维护者必须逐项证明某个 fork 行为已由上游等价实现，才能删除对应代码、配置和测试。

本文描述本 fork 的已提交源码行为与仓库外运行层；真实 profile 的版本须以其 `package.json` 和安装目录核对。具体发布 SHA 以 `git rev-parse origin/main` 为准；尚未推送的分支不属于同事可取得的发布基线。

## Contents

- [Baseline](#baseline)
- [Safety rules](#safety-rules)
- [Source deltas](#source-deltas)
- [Runtime and plugins](#runtime-and-plugins)
- [Preservation matrix](#preservation-matrix)
- [Upstream merge procedure](#upstream-merge-procedure)
- [Plugin update procedure](#plugin-update-procedure)
- [Verification](#verification)
- [Known limitations](#known-limitations)

-----

## Baseline

### Git topology

| Subject | Current value | Meaning |
|---|---|---|
| Fork remote | `origin = https://github.com/RyanZhou416/deepseek-harness.git` | 唯一常规推送目标 |
| Official remote | `upstream = https://github.com/deepseek-ai/deepseek-harness.git` | 只用于 fetch 和合并官方 release tag |
| Published fork | `main` after local integration | `dsh-v0.3.0-rc.1` 官方结构、32 GiB Windows Host、长任务保护与 fork-maintained plugin 基线；精确 SHA 用 Git 查询 |
| Current official target | `dsh-v0.3.0-rc.1` on 2026-12-13 | 精确不可变 tag；不要改合并已越过该 tag 的 rolling `upstream/master` |
| AgentTeams subtree | `fork-plugins/dsh-agent-teams` | 上游 `v0.1.31` + 本 fork `0.1.31-dsh030rc1.1` 私有发布通道（0.3.0-rc.1 适配）与有界未读邮箱缓存 |
| Context subtree | `fork-plugins/dsh-context` | 上游 `v0.87.2` + 本 fork `0.87.2-dsh030rc1.1` 的宿主侧参照价、head 视图与有界冷 detail；详见 [Local Context package](#local-context-package) |
| Subscriptions subtree | `fork-plugins/dsh-plugin-subscriptions` | 上游 `v0.9.4` + 本 fork `0.9.4-dsh030rc1.1` RC.1/V4 私有适配与 pinned Claude Code 2.1.288 wire；凭据与 Session 格式不变 |
| Relay plugin | `fork-plugins/dsh-relay` | 本 fork 自有的 DshRelay 远程访问客户端（`0.1.0-dsh030rc1.1`）：设置页 + 凭据服务 + DSH Cookie 铸造 + frpc 隧道托管；不含部署值 |

当前维护的源码兼容基线是 `dsh-v0.3.0-rc.1`（上游 tag，集成分支 `integrate/upstream-dsh-v0.3.0-rc.1`，合入 `main` 后成为发布基线；上一基线 `dsh-v0.2.3-alpha.3`、`dsh-v0.2.3-alpha.2` 与 `dsh-v0.2.2-rc.1` 的承接见下文）。整合采用官方 `@deepseek-ai/dsh-session-store` 与 `@deepseek-ai/dsh-session-data` / `@deepseek-ai/dsh-session-data-persisted` 分层、`ProjectionSnapshot.meta`、`ctx.remote.models.catalog()`、Device Hub 浏览器登录账本（`BrowserAuth.authenticateBrowser`）、`SubagentProvider.continuable`、Node `^24.22.3 || >=26.13.1` 与 vendor `cordis 4.2.0` / `schemastery 3.20.0` / `cosmokit 1.10.0`，延续 React 19 客户端运行时、`@deepseek-ai/dsh-tool-registry-native` / `@deepseek-ai/dsh-tool-registry-ptc` 工具注册表与 `ToolStep`、`/client` UI 入口拆分、Session format V4、通用 `session.updateQueue`、引用拥有的 Client Session、Plugin Manager、Subagent activation limits、cursorless Assistant frame、Web Terminal、SSH、MCP resources、Browser/Computer Use、`packages/account/deepseek-account` 与 SQLite Segment persistence 后端，再按本文的行为与测试补回仍缺失部分；后续合并禁止整体恢复旧版文件。

当前基线的 `SESSION_FORMAT_VERSION` 仍为 `4`；只读 open 可以准备受支持的历史 generation，写 open 在验证后发布 v4 successor。第三方插件即使磁盘数据可读，也必须重新构建并在隔离 profile 验证逻辑 API；旧代文件不得原地改写。

### Local paths

| Purpose | Path |
|---|---|
| Source checkout | `C:\Project\deepseek-harness` |
| Real DSH_HOME | `C:\Project\deepseek-harness-data` |
| Web profile | `C:\Project\deepseek-harness-data\profiles\web` |
| Diagnostics | `C:\Project\deepseek-harness-data\diagnostics` |
| Isolated process workers | `C:\Project\deepseek-harness-data\process-workers` |
| Isolated validation home | `C:\Project\deepseek-harness-data\validation-home` and separately created validation copies |

### Working-tree protection

Continuable-subagent Queue edit/remove/steer 由 alpha.2 的通用 `session.updateQueue`、Session Remote、Queue Dock 与快照覆盖；fork 的旧 `subagents.updateQueuedByParent` 已删除。任何后续上游合并前仍必须检查 `git status --short --branch`；若出现新的在制修改，先提交到独立 `backup/wip-before-<tag>-<date>` 分支并推送 `origin`，禁止只依赖 stash。

-----

## Safety rules

1. `C:\Project\deepseek-harness-data\sessions`、`attachments`、`storages`、`.credentials.yaml`、`settings.yaml`、`.anonymous-user-id` 和 `plugins` 是用户数据，不是可重建缓存。禁止删除、重命名、原地迁移或用验证副本覆盖。
2. AgentTeams 状态位于各工作区的 `.agent-teams\<teamId>\team.json` 与 `inbox\*.jsonl`。它不在 DSH_HOME 内，但同样属于会话成果和恢复数据，任何代码 clean 都不得触碰。
3. 会话或插件格式升级必须先复制到隔离 DSH_HOME 验证。integration 版本第一次启动禁止直接指向真实 DSH_HOME。
4. Fork 改动不得新增或修改 Session event type、`SESSION_FORMAT_VERSION` 或源 generation 的 JSONL/Zstd 物理布局，除非用户明确批准迁移并已有可逆备份。窗口读取的 `<generation>.window-index.json` 是派生缓存，不是 Session 格式或源 generation 的一部分：必须可删除重建、只绑定源 size/mtime，且不能改变源文件。索引构建只按帧统计换行记录以记录偏移，不逐行解码事件；实际服务的窗口仍由播种严格解码器校验，格式错误或非 1:1 的 generation 必须回退到完整读取。进程内已解析索引 memo 必须同时以 generation path、sizeBytes、mtimeMs 与伴随文件自身身份为键，有界，随 backend 销毁，且不得成为额外的验证路径——缺失、过期或不一致的伴随文件仍走同一次读取/重建路径。当前 fork 没有 Session 格式或版本变化。
5. Host 内存压力不得触发静默自动重启。watchdog 可以优雅关闭并落盘，前端必须显示断线，恢复由用户手动启动。
6. 上游冲突采用“官方结构优先、fork 行为逐项重做”。Session、API、schema、包布局、生成文件和 lockfile 不得整树保留旧 fork 版本。
7. 外置 profile、preset、本地 tgz 和 DSH_HOME 不受 Git 保护；每次上游或插件更新前必须单独备份它们。
8. 测试默认使用 focused batches；单批性能或压力测试保持在 20 秒内，除非用户明确授权更长测试。完整构建可以按实际耗时运行。
9. 推送 fork 专属的源码、profile 或 plugin 改动前，先更新本文件的对应章节，记录该行为、合并保留规则和 focused 验证入口，使后续上游合并无法静默丢弃它。

-----

## Source deltas

### SimFlow relay

The [SimFlow relay](fork-plugins/dsh-plugin-simflow-relay/README.md) accepts authenticated loopback requests and wakes the Session identified by the caller. It is a plain-JavaScript fork plugin, version `0.1.0-dsh030rc1.1`, whose `@deepseek-ai/dsh-*` peers are pinned to the `0.3.0-rc.1` cohort with Cordis `^4.2.0` and schemastery `^3.20.0`. Preserve the local token check, archived-session refusal and mail-ID deduplication.

**Preservation rule.** Both routes must keep `auth: 'anonymous'`: a registered Web route defaults to `auth: 'required'`, and SimFlow's request carries only `x-simflow-token`, so the default makes the Host refuse every delivery with 401/503 before the handler runs. The loopback check plus the constant-time token comparison are the whole gate; do not replace them with a browser-session check or add a Host credential to the SimFlow request. **Focused verification.** `node --import ./test/register.mjs --test test/relay.test.mjs` in the plugin directory: `the carrier admits both routes anonymously` boots a real `WebServer` and fails with 503 when either route loses its `auth: 'anonymous'`. Packaging is covered by `scripts/fork-plugins-build.spec.ts`.

### Shutdown cancellation after inbox unload

Agent cancellation aborts its activity even if inbox clearing fails. Once the loop's owning fiber is inactive and the inbox registration is gone, cancellation skips only the unavailable durable clear and suppresses queued wakes; live missing-registration errors still fail loudly. The in-process child driver contains cancellation-listener failures, releases the child handle once, and reports the original failure through the result promise rather than as a process-level uncaught exception.

**Preservation rule.** Keep normal cancellation's durable inbox splices and `keepInbox` semantics. Do not blanket-default missing projections, swallow cancellation faults, raise memory limits, or modify Session formats. This patch contains shutdown exceptions; it does not redesign concurrent root teardown or guarantee that its final events reach a persistence provider whose listeners have already unloaded.

**Focused verification.** Run AgentLoop cancellation, inbox, resume, and shutdown-drain tests, the in-process-driver tests (including `shutdown-inbox.spec.ts`), and continuable-subagent tests. The cancellation regression must reject the original missing-inbox path, while live missing registrations still throw and activity abort still completes.

### Session reply visibility

Delayed Assistant settlements commit at their sequence position without retiring preparing tool rows until the owning Step or Turn closes. Finalized Chat and Trajectory messages ignore later transient mutations. The shipped Assistant renderer opts into per-occurrence recovery; plain-text fallback leaves other replies live and preserves default failure behavior for custom overrides. Live Assistant replies remain translatable: Markdown text leaves retain React-owned element parents when an extension replaces or reparents the inner text. Opted DOM `NotFoundError` recovery remounts a damaged occurrence once per generation after fallback commits. Keep this bounded and local, never patch browser DOM methods or disable translation site-wide. [The translation regression](apps/web/tests/streaming-translation.e2e.ts) covers external text-node replacement, completed-reply translation, automatic recovery, and duplicate-free content. Closed Turns keep their last available reply visible, including text beside tool calls or before tool-only Steps; process groups on either side remain expandable.

**Preservation rule.** Keep ordered insertion separate from attempt retirement, count transient entries when routing commitment, and never mutate previously published windows. Do not globally disable slot abdication, expose reasoning in fallback, weaken footer action eligibility, or change Session formats. Source validation must not rebuild served Web artifacts or restart the running DSH without user coordination.

**Focused verification.** Source Vitest suites under Session Controller, ui-conversation, ui-chat, ui-trajectory, ui-renderer, and ui-slots cover delayed commitment, immutable windows, tool preparation, isolated failures, and folding. [The recorded Turn-tail scenario](apps/web/tests/turn-tail-actions.e2e.ts) also asserts reply visibility and reachable tools after a later textless Step, including reload. Browser verification requires a coherent rebuilt artifact set and remains separate from source-only tests.

### Paged projection keys on the Client wire

`session-projections` 的 `wire.hintView` 声明一个分页键：视图是只追加、每项带字符串 `id` 的数组，`hintView` 返回最新的后缀。Session Controller 在每一种 Client 载荷上应用它——`session/list` 行 hints、`session/control` 的 baseline 与 `projection` 帧、follow 的 opening block 与 `projectionChanges` 帧，以及显式 `session.projections` 读取；`snapshot()`、checkpoint、`restore`/`hydrate` 与 Host 内部折叠（`listChildren`、AgentTeams）保持完整值。更早的条目由新的 `session.projectionPage({ sessionId, key, end?, limit })` 按完整数组下标切片返回（`limit` 1–500，`SESSION_PROJECTION_PAGE_MAX`），只接受 `pagedKey(key)` 为真的键，读取不激活 Session，Remote Access 与 LiveShare 读者权限与 `session/projections` 相同。

`subagentCatalog` 声明最新 `SUBAGENT_CATALOG_HINT_LIMIT`（32）条（`packages/subagent/subagent/src/catalog.ts`）。Client 的 `SessionManager.loadProjectionPage(sessionId, key, limit)`（`ClientSessions` 契约同名方法）按键单飞读取、丢弃过期 Host 代的结果，`ProjectionPages`（`client/sessions/projection-pages.ts`）把连续的旧页合并在推送窗口之下（窗口内重复的 `id` 以窗口为准），并在 `projectionsBySession[id].unread[key]` 公布尚未读取的更早条目数；新 Host 代或 Session 移除时清空。`ui-subagent` 激活一个层级时先读一页（200 条），之后在显示的行超过已知条目时继续读下一页；分页按钮、`aria-setsize`、会话面板的折叠计数与进度（“N 未加载”）都把未读条目计入。合成 137 行 + 12,524 条目录的基准：`session/list` 5.58 MB → 0.83 MB，大会话 follow 首帧 2.17 MB → 76 KB，目录变化时的每个实时帧从完整目录（约 2 MB）降到 32 条。

**Preservation rule.** 分页只作用于声明了 `wire.hintView` 的键，并作用于所有 Client 载荷；不要把它加进 `snapshot()`、`cache`、`restore/hydrate`、`viewCheckpoint` 或任何 Host 内部读取。分页键的视图必须保持只追加且带 `id`，否则 `projectionPage` 的下标与 Client 合并会错位。新增分页键时，它的 Client 消费方必须通过 `loadProjectionPage` 补读或能只用最新窗口工作（当前：Sidebar 运行中子智能体计数、Context 插件的目录顺序、`subagentAddress` 只看已知条目）。

**Focused verification.** `node_modules/.bin/vitest run packages/session/session-projection/tests packages/api/session-controller/tests/subagent-catalog.host.spec.ts packages/api/session-controller/tests/manager.client.spec.ts packages/subagent/subagent/tests/catalog.spec.ts packages/client/ui-subagent/tests packages/experimental/liveshare/tests/viewer-access-policy.spec.ts`（`bounds every Client payload to the newest entries and serves older ones by page`、`paged projection keys`、`reads older catalog pages until the shown rows are known`、`counts unread older subagents ...`）。
### 0.2.1-rc.2 合并后的结构承接

官方 0.2.1-rc.2 重组了若干承载本次 fork 行为的位置，`main` 上必须继续成立的事实如下：子代理创建统一走 `SubagentRuntime.startActivation(spec)`，被放弃的 `start`/`startContinuable` 不再存在；强制子模型策略在激活启动器前解析（`prepareModel` + `config.modelOverride`），AgentTeams 成员通过 host-only `startAgentTeamsMember` 符号绕过该策略；人工修订由消息 Definition 直接产出（键为 `revision:<replacesUserMessage>`，携带 `editedRange`），连续编辑把被取代区间取并集，历史行由此隐藏；Turn 流程成员按 Turn/Step 加 occurrence 判定，受保护回复之后的流程行仍让外层控制可用；工具行结果文本按需压平，折叠路径只调用 `hasResultText`；Client 模型目录在同代重载间保留、卸载清理，并承上官方的 `reasoningFor` 元数据；Client Session Manager 保留条目缓存、回退标题与控制基线规则，同时承上官方的 `migration-required` 投影状态与 subagent 地址解析。

**Preservation rule.** 新结构下按上述位置补回行为，禁止整体恢复 RC.1 文件、恢复已删除的 `startContinuable` 或 `TURN_PROCESS_INDEPENDENT_KINDS` 之外的旧判定，也禁止把 `subagent/child-preset` 之外的新 waterfall 当作既有能力。AgentTeams 成员豁免只经 host-only 符号，不进入工具参数，也不向子孙继承。`editedRange` 只影响 Chat 可见性，不改动 Session 日志、成本历史或格式版本。

**Focused verification.** `pnpm run build` 需保持九个门禁全绿；`tsc -p tsconfig.host.json` 与 `tsc -b tsconfig.client.json` 均为 0；`packages/subagent`（892 passed / 1 skipped）、`packages/api/session-controller/tests/manager.client.spec.ts`（111）、`packages/client/ui-chat/tests` 与 `packages/client/ui-tool/tests` 覆盖激活策略、目录身份、修订折叠与折叠路径惰性；`verify-export-jsdoc` 与 `verify-client-ui-i18n` 覆盖文档与本地化契约。
### Client startup graph updates

The client module entry manager waits for graph updates queued during initial activation before Web boot audits entry readiness. Keep the existing serial queue and drain it until no newer queued operation replaces the observed promise; do not announce startup completion while an activation-triggered provider or consumer is still pending. This fix is independent of the withdrawn Session Browser plugin.

**Focused verification.** `pnpm exec vitest run packages/client/modules/tests packages/client/web/tests/boot-client.client.spec.ts` covers the loader lifecycle and the graph-update-during-activation regression. The regression must fail against the original startup implementation and pass with the queue drain.

### Optional native AetherShell tools

The fork-owned [AetherShell bundle](fork-plugins/dsh-plugin-aether-shell/README.md) adds operation discovery, positional JSON calls, structured pipelines, expression evaluation, owner-scoped native interpreter sessions and background jobs alongside the existing shell tools. It runs real host processes and shares the host filesystem; the DSH sandbox limits file writes and deletes rather than creating a virtual machine. It remains outside the official workspace and changes no Session format or agent loop. Large successful query results can be retained as bounded, agent-owned memory snapshots and paged without re-running the operation; the bundle's maintenance reference owns their limits and lifetime. Conditional `output.presentationMeta` may return undefined to omit per-result metadata while preserving explicit JSON null, so unchanged inline results need no empty metadata record. Focused tool/schema tests and the AetherShell recorded-session scenarios cover the shared output projection.

**Preservation rule.** Keep every interpreter invocation on the DSH subprocess and file-sandbox path with the calling Session's policy; never register a second `ctx.shell` or turn an access refusal into a retry through another shell. Preserve legacy input-literal validation and require a versioned capability probe before `typed-v1` forwards interpolation strings, arbitrary record keys or explicit null input. Probe and request share the deadline and file policy, never fall back after a failed probe, and retain exact-number checks. Preserve complete-result limits, native-response error handling, discovery pagination and unload cancellation. Persistent handles own separate native processes, check policy before new requests, and await close on cancellation or policy change without replaying prior effects. Raw background jobs use the generic owner-fenced registry and retain raw output independently of the call that started them. Query calls can register that same registry before execution and hand off their original id when foreground waiting expires; their separate hard deadline and explicit cancellation still stop the run. Query results are finalized once as bounded canonical JSON, with no replay and no partial protocol stdout. The bundle's maintenance reference and upgrade guide own timeout migration and fallback behavior. Keep seven model-facing tools: six independent execution/discovery/retrieval tools and one `aether_session` action selector, without the five retired names. Validate action-specific arguments before lookup or effects; preserve session results, ownership and cleanup while compacting model-facing descriptions; preserve on-demand discovery, data/source and process/state distinctions, policy limits, denial finality and same-job collection. Do not replace those declarations with a duplicate system-prompt tutorial. The external interpreter is not redistributed. [Plugin maintenance](fork-plugins/dsh-plugin-aether-shell/FORK_MAINTENANCE.md) owns the detailed compatibility, prompt-budget and cleanup rules.

**0.3.0-rc.1 baseline.** The bundle re-pins to Host `0.3.0-rc.1` as `0.1.0-dsh030rc1.1`: exact `engines.dsh`, every `@deepseek-ai/dsh-*` peer and dev dependency equal to the staged cohort (adding `@deepseek-ai/dsh-session-data-persisted` for the `sessionData` projection dependency and migrating tests from removed `Session.create` to `MemorySessionDataService` + `createUnpublishedSession`), and cordis `4.2.0` / schemastery `3.20.0` from `vendor/`. (Previous `0.2.3-alpha.3` baseline was `0.1.0-dsh023a3.1` with `@deepseek-ai/dsh-tool-registry-native`.) The source retains the `0.2.3-alpha.2` Session workspace behavior: `@deepseek-ai/dsh-working-directory` owns a Session's committed directory and supplies the value the file policy reads as its `workspace-write` boundary, so every interpreter process resolves an omitted or relative `cwd` from `ctx.get('workingDirectory')?.get(session)` and falls back to the Session header only when that service is absent. Process control stays inside the Host termination guard: the plugin terminates only handles it spawned through `ctx.subprocess`, never by image name, and never a foreign or Host pid.

**Focused verification.** From the plugin directory run `pwsh -NoProfile -File scripts/run-local.ps1 typecheck`, `pwsh -NoProfile -File scripts/run-local.ps1 test` and `pwsh -NoProfile -File scripts/run-local.ps1 build`. The [recorded native-tools scenario](snapshots/session/aether-shell-native/snapshot.yml), [typed-data scenario](snapshots/session/aether-shell-typed-data/snapshot.yml) and [unified session scenario](snapshots/session/aether-shell-session/snapshot.yml) replay through the shipped headless profile; real-binary and Windows ACL tests verify the external interpreter and refused write effects separately from their protocol fixtures. `tests/workdir.spec.ts` and the committed-directory case in `tests/background.spec.ts` pin the Session workspace rule.

### Unattended mode switch

Host 侧包 `@deepseek-ai/dsh-unattended-mode` 提供 `ctx.unattendedMode`，作为“当前无人可回答”的实时开关；base bundle 默认以 `enabled: false` 挂载它。`enabled()` 读取当前值，`subscribe(listener)` 只在 `loader/volatile-update` 后值确实变化时通知并返回 disposer。`dsh-tool-ask-user` 的 legacy 与 `timed` 两种工具定义都在 `execute` 开头可选读取该服务：开关打开时不调用 `ctx.userQuestions`，直接以 `UserQuestionError` 的稳定 code `USER_AWAY` 返回模型可见错误，提示用户不在、要求模型读取工作区根 `AGENTS.md`（不存在则 `AGENT.md`）获取长期指引后自行决定并继续。Web 端由 `packages/client/ui-settings-general` 在「设置 → 通用」注册开关行（profile 条目 id `unattended-mode`，order 15.5）；该行只在 Host 提供同名设置条目时出现，读取 `configForms.get` 快照并以显示的 revision 调用 `mutate` 写入 `enabled`，快照非 ready 或只读时禁用。工具 schema 保持可见以稳定工具目录；只有提问工具读取该开关，审批、plan-mode、computer use 等其他 `ctx.userQuestions` 调用方不变。该功能不新增 Session 事件，也不改 `SESSION_FORMAT_VERSION` 或持久化格式。

**Preservation rule.** 合并上游时必须保留 base bundle 的 `unattended-mode` 行及其默认关闭、`Config.enabled` 的 volatile 声明、`enabled()`/`subscribe()` 契约，以及两种工具定义开头的检查、`USER_AWAY` code 与模型可见文本、Web「通用」页开关行只在该条目送达时注册且按 revision 写入；服务缺席时工具行为必须与上游完全一致，`tool-ask-user` 对 `@deepseek-ai/dsh-unattended-mode` 的依赖保持 optional peer。不得以隐藏工具 schema 或过滤工具列表代替执行期拒绝。

**Focused verification.** `node_modules/.bin/vitest run packages/interaction/unattended-mode/tests packages/interaction/tool-ask-user/tests`，其中 `tool-ask-user/tests/loader-composition.spec.ts` 经真实 Loader 组合验证该行配置到达工具；`packages/client/ui-settings-general/tests`（含开关行的出现/写入/失败/禁用用例）、`verify-client-ui-i18n`、`verify-config-catalog`、`verify-locale-metadata`、`verify-package-readme-model-experience`、`verify-product-use`、`verify-cordis-config`、`test:docs` 与 `build:check`。
### Stable prompt boundary for the subscription wire

`@deepseek-ai/dsh-system-prompt` gained an opt-in `stable` flag on section registrations and
`renderPromptSections`, and `GenerateOptions` gained `systemSections`, the rendered prompt
kept as its assembled sections. The fork's Claude subscription plugin groups the sections the
way the genuine client's prompt is shaped — shared text ahead of session-specific text — and
emits the client's cache layout: an unmarked identity block, a `scope: "global"` marker on the
shared side and a plain marker on the session side. The grouping lives in the plugin; the loop
renders and logs the prompt unchanged.

0.2.3-alpha.2 起 system-prompt 的注册与替换由上游 admission 拥有：`SystemPromptProjection` 已从
`packages/core/agent-loop/src/runtime-context.ts` 移到
`packages/core/system-prompt/src/admission.ts`，以 `PromptAssembly.systemUpdates()` 追加一条
`The following replaces the earlier instructions from <section>.` 系统消息；agent-loop 只保留 fork 的
`renderPromptSections` → `GenerateOptions.systemSections` 稳定切分。`llm-pi-ai` 的
`leadingSystemText` 改为从上游 `systemText` 的拼接派生，必须与 transport 实际发送的 system 文本
保持逐字节一致。

**Preservation rule.** Keep the addition additive. `renderPrompt`'s bytes, `system`,
`messages`, and every existing session event must stay exactly as upstream has them; a
provider must receive a byte-identical request whenever `systemStable` is absent, which is
every request that does not start with a stable section. Renaming or restructuring `system`
would change what every other provider sends. Do not restore the fork's retired
`SystemPromptProjection` class or fold the supersession message into a rewritten first system
node; upstream's admission owns registration, replacement and retirement.

**Focused verification.** `npx vitest run packages/core/system-prompt/tests/system-prompt.spec.ts`
covers the prefix invariant and the empty-stable case; the subscription plugin's own suite
covers the layout it derives from the split.

### Split backoff ceiling from accepted provider wait

`BackoffConfig` and `ResolvedRetryBackoff` in `@deepseek-ai/dsh-llm` gained an optional
`providerWaitMaxMs`, and `@deepseek-ai/dsh-llm-retry` bounds a provider-disclosed `Retry-After`
by it rather than by `maxDelayMs`. `maxDelayMs` bounds only the route's own exponential
backoff, and `providerWaitMaxMs` resolves to `maxDelayMs` when a policy omits it, so every
policy that omits the field behaves exactly as it does upstream. The subscription plugin sets
both: its Claude route backs off inside the client's 32-second ceiling while still sitting out
a provider-disclosed reset for the configured hours, and one field could not express both.

**Preservation rule.** Keep the addition optional and default-equal. A policy that omits
`providerWaitMaxMs` must resolve, retry, and serialize its policy key exactly as upstream does,
so no other provider's behavior, session events, or retry numbering change. Retain the
separation through merges: collapsing the two ceilings restores either a local backoff that can
grow into hours or a rate-limit wait that fails a turn the genuine client would sit out.

**Focused verification.** `npx vitest run packages/llm/llm/tests/retry-policy.spec.ts
packages/llm/llm-retry/tests` covers resolution, validation, policy-key serialization, and the
waited disclosed reset. The subscription plugin's `test/rate-limit.spec.ts` covers both
ceilings per route.

### Tool-search block round-trip (subscriptions)

The Claude subscription route can request Anthropic's tool-search tool when a tool declares
`deferLoading`, and the response then carries `server_tool_use` (assistant) and
`tool_search_tool_result` (user) blocks. A request that drops them is missing blocks the API
expects, so the plugin's Anthropic translator captures both while streaming, records them on
the assistant message's replay envelope as `response.serverBlocks` entries of
`{ index, block }`, and splices each block back verbatim ahead of the visible harness block at
its recorded index when the next request is built. `@tormentalabs/claude-code-wire-compat` —
the fork-maintained wire library in `fork-plugins/claude-code-wire-compat` — accepts both block types in its message
whitelist and enforces the same pairing invariant it applies to `tool_use`/`tool_result`: a
result whose call id has no `server_tool_use` in the same request is invalid input. The
envelope keeps `kind: 'claude'` and `version: 1`, and a message whose envelope carries no
`serverBlocks` produces output identical to one built before this feature.

**Preservation rule.** Keep the library's block whitelist and the plugin's capture and replay
in step: the plugin's request building reaches these blocks only when the installed library
knows them, so an upstream merge that rewrites either side must keep both. Envelope entries are
optional and index-based; do not renumber or reorder the existing per-index entries, and do not
emplace a placeholder block in the visible message to hold a position — the message builder
drops an empty text block.

**Focused verification.** `npx vitest run test/validation/content-blocks.test.ts` in the wire
library covers the verbatim round trip, preserved extra keys, and the unpaired-rejection
invariant. The plugin's `test/translate.spec.ts` covers streaming capture with insertion
positions, the chained stream-to-rebuild replay, and the no-capture case.

### Shared-account pool failure classification

共享账号池（`cc_pool_*`）把稳定错误放回 Anthropic 风格 error envelope；`llm-pi-ai` 在请求级 fetch 捕获失败响应的 HTTP status 与 `Retry-After`，解析 envelope 后发出 `POOL_CAPACITY`、`POOL_RATE_LIMITED`、`POOL_SESSION_BUSY`、`POOL_NO_ACCOUNT`、`POOL_REQUEST_CLOSED`、`POOL_TRANSIENT` 或 `POOL_ERROR`，而不是把池拒绝误分类为 Claude `RATE_LIMIT`。`POOL_SESSION_BUSY` 与不可重试的池失败带 `retryDisposition: 'forbid'`；`POOL_REQUEST_CLOSED` 不禁止重发，因为每次有意尝试都携带新的 `x-client-request-id`，重发是新的 ledger 条目而不是 replay——池的 `terminal` 标记只拒绝同一 request id 的 replay，不否决目录中 `retry_same` 且池仍标 `retryable: true` 的动作；`retryable: false` 无论 `terminal` 是否出现都禁止该动作，且该标记对其余已知与无法识别的失败保持权威。池 origin 只是分类依据，账号选择、冷却和 session 绑仍由池负责。池的就绪拒绝不带 `cc_pool_*` code 与 `origin`：响应体顶层给出 `pool_request_id`、`error.retryable` 为 `false`，详情说明租约的出口路径尚未验证（`capability_not_ready`）。由于池现在把 `pool_request_id` 也写进原生 provider 错误 body，仅凭该 id 不再识别 readiness 拒绝，只有详情文本（`capability_not_ready` 或未验证 egress）才把它归为 readiness 拒绝；但池自述的 `retryable: false` 只在原生 `5xx` 上撤回重试：带 `pool_request_id` 或 `origin: pool` 的 5xx body 归为不可重试的 `POOL_ERROR`（`retryDisposition: 'forbid'`），不再交给文本分类按 5xx 重试；原生 400/413 context-overflow body 即使带这些标记也保留文本分类，以便 agent loop 触发 compaction。没有池标记的 body 保持原分类与措辞。分类器在没有捕获响应且消息没有状态前缀时读取 `error.status`。重发会重复池已经记账的 ledger id（池以 409 回应），因此真正的 readiness 拒绝不能变回可重试的文本分类。失败行显示池返回的 `error.message`，先压成单行、限制为 1,024 个字符并拒绝标记、实体与凭据样式文本（池自己的 `[redacted]` 占位符除外：`api_key=[redacted]`、`?token=[redacted]` 照常显示）；缺失或不安全时使用带失败码的通用回退。默认 pi-ai `retryPolicy` 只在部署没有显式 `retryableCodes` 时追加池可重试码；显式列表必须逐字使用。生成目录 `pool-error-catalog.generated.ts` 只提供机器语义（canonical code 与 client action），绑定上游 catalog SHA（当前 1.1.0），不能手工编辑；不得把 `messageKey` 或 `clientGuidance` 恢复为显示文案。该行为不改变 Session 格式，也不改变 Claude-native 错误的原有分类。

0.2.3-alpha.2 起 `RetryPolicySchema` 的 `retryableCodes` 用 `.extra('default', undefined)` 保持“省略即缺席”，而不是删掉 `.default`：`resolveRetryPolicy` 仍在运行时物化默认列表，pi-ai 才能只为未配置的列表追加池可重试码（`packages/llm/llm/src/retry-policy.ts`、`packages/llm/llm-pi-ai/src/config.ts`）。合并后须重新生成 `docs/config-catalog*`、`gen-config-catalog` 与相关 API catalog，确认该字段仍显示为可选。

**Preservation rule.** 保留 fetch 捕获的协议范围（`anthropic-messages`、`openai-completions`、`openai-responses`）；Google 拒绝自定义 fetch，必须继续走文本分类。不得把 `POOL_SESSION_BUSY` 加进默认可重试码，不得让 `claude` origin 走池分类，也不得把显式 `retryableCodes` 与默认列表合并。保留 `POOL_REQUEST_CLOSED` 的可重试映射与 cc-pool 路由的显式列表项；它的前提是每次有意尝试使用新的 ledger id，若恢复重复 id 就必须同时把它移出可重试码。保留 `terminal` 只终结同一 id replay 的语义：不得让它重新覆盖 `retry_same` 且 `retryable: true` 的 `POOL_REQUEST_CLOSED`，也不得让 `retryable: false` 变成可重试。readiness 识别（归为 readiness 拒绝）必须要求池自己的 `capability_not_ready`/未验证 egress 详情；但池自述的 `retryable: false`（带 `pool_request_id` 或 `origin: pool`）只对原生 5xx 直接禁止重试，不得让它退回文本分类重试；400/413 context-overflow 必须保留文本分类以便 compaction；没有池标记的 body 保持原分类。保留 `error.status` 兜底：没有捕获响应且消息没有状态前缀时读取 `error.status`。更新 catalog 时必须同时更新上游 `swift/contracts/error-catalog.json`、生成文件、SHA 断言和分类测试。

**Focused verification.** `pnpm exec vitest run packages/llm/llm-pi-ai/tests packages/llm/llm/tests packages/llm/llm-retry/tests` 覆盖 envelope、fetch 捕获、默认/显式重试策略、适配器分类与 retry executor；`pnpm run verify-config-catalog` 校验配置目录与 JSDoc 同步。

### DeepSeek account credential parking

`packages/account/deepseek-account/src/index.ts` 把被拒绝的 DeepSeek 授权**停放**而不是删除：Platform 的 HTTP 401、响应体顶层 `40003`（invalid authorization）与推理侧的 `rejectToken` 都给存储记录加 `invalid` 标记（payload 版本 2，`invalid.reason` 为 `needs-reauth` 或 `issuer-mismatch`，`invalid.at` 为 ISO 时间），保留 token 字节与原 payload 中本提供方不解释的字段；停放经 `credentials.modifyRecord` 合并为一次写入，已被作废 generation 的迟到响应不能停放其替代记录，`deepseek-account/session-expired` 只在 `needs-reauth` 转换时发一次。停放的 grant 永不再用于 Platform 或推理请求（`resolveToken`/`resolveRequestCredential`/`getPlatformSession`/详情/通知一律拒绝），`AccountView.status` 报告 `needs-reauth` 并携带 `credentialIssue`；只有显式 `signOut()` 删除记录（foreign issuer 的 grant 在登出时本地删除、不向远端撤销），其他 HTTP 失败保留 active。v1 记录没有标记即视为 active，已有安装无需迁移。

**Preservation rule.** 不得把被拒授权改回删除或 `signed-out`；必须保留停放记录的不可复用、payload v2 字段、版本 1 兼容、合并写入与单次通知，以及“仅登出删除”。上游删除的 `packages/credentials/deepseek-account` 与 `packages/credentials/deepseek-account-platform` 已并入 `packages/account/deepseek-account`，不要把旧包或旧路径加回来；API key 合法性的唯一定义现在是 `packages/credentials/credentials/src/api-key.ts` 的 `normalizeApiKey`/`ApiKeyCheck`，各 provider 必须复用它，不得恢复本地正则或另立合法 key 定义（诊断措辞仍由各自消费者组织）。

**Focused verification.** `pnpm exec vitest run packages/account/deepseek-account/tests`（`account.spec.ts`、`origins.spec.ts`、`notifications.spec.ts`）覆盖 401/`40003`/`rejectToken` 停放、payload v2、单次 `session-expired`、foreign issuer 与仅登出删除；`packages/llm/llm-deepseek-account/tests` 覆盖该路由的拒绝与重认证行为。

### Compaction request identity on the pool route

共享账号池按 `x-client-request-id` 记账，但压缩摘要是一次绕过 agent loop 的一次性 `ctx.llm.stream()` 调用，此前不携带任何 attempt 身份。`llm-pi-ai` 从会话 id、purpose、路由、模型与被压缩消息派生该 id（`logicalRequestId`），`attemptNonce` 缺席时返回值本身（`attemptRequestId`），因此同一会话位置的两次独立压缩事务会产生同一 id。一次被中止的压缩后（会话日志中 `compaction/end` 记录 `This operation was aborted`，surface 未被替换），后续每轮压力压缩重新选出同一范围与消息，池把重发视为中止尝试的 replay 并拒绝（`previous attempt outcome is unknown; it is not replayed automatically`），逐轮阻塞该会话。现在 `compactSurfaceRegion` 把本事务持久 `compaction/start` 的 `compactionId` 作为 `GenerateOptions.attemptNonce` 交给摘要请求，因此每个独立压缩事务获得新的提供方请求身份，而同一事务内的重试（如 `compaction/summary-error` 恢复）保持该身份。用户重启或重发不会产生新 id：会话 id、purpose、路由与压缩消息不变时派生结果不变。

0.2.3-alpha.2 起 `summarizeWithLlm` 的签名为 `(ctx, config, input, agent, target, signal, attemptNonce)`：上游把会话路由参数插到第 5 位，`attemptNonce` 必须继续传第 7 位；`BasicCompactionEngine.summarize(input, agent, signal, attemptNonce)` 的受保护第四参数不变。上游同时新增 `answeredRoute` 投影，摘要路由从最近一条 assistant 消息派生，`summarize` 因此依赖 `sessionProjections`。

**Preservation rule.** 保留每次摘要调用的 attempt 身份来自 `compaction/start` 的 `compactionId`；不得改用随机值，否则同一事务的自动重试不再确定。不得让普通对话路由参与该派生，也不得因此放宽池的重复 ledger 守卫。`compactRegion`、`compactNow`、压力与溢出恢复都经 `compactSurfaceRegion`，新增入口必须同样传递该身份；覆盖 `BasicCompactionEngine.summarize()` 的子类若自行发起模型调用，必须把收到的第四个参数作为 `GenerateOptions.attemptNonce` 转发，并保持 `summarizeWithLlm` 第 7 位的参数位置。

**Focused verification.** `pnpm exec vitest run packages/compaction/compaction-basic/tests` 覆盖每个事务的 `attemptNonce` 等于其 `compactionId`、同一事务重试保持不变、以及默认摘要器把身份写入 `GenerateOptions`；`packages/llm/llm-pi-ai/tests/adapter.spec.ts` 的 "keeps one ledger id within an attempt and sends a new one for every deliberate retry" 覆盖同一 `attemptNonce` 稳定、不同 `attemptNonce` 产生不同 `x-client-request-id`。

### Claude proxy-only egress

`DSH_CLAUDE_PROXY_URL` 为 `dsh-http-proxy` 的 Claude 域名提供不允许 `NO_PROXY` 绕过的专用代理路由，非法配置拒绝启动，代理连接失败不回退直连。域名范围和保护边界以[包说明](packages/util/http-proxy/README.md#protected-claude-destinations)为准；这是显式代理保护，不检查 TUN 或最终公网出口。该变量只允许启动环境和 DSH_HOME 的 `.env` 提供，项目 `.env` 不能改写它。保留 `policy.spec.ts`、`claude-egress.spec.ts` 和 app-boot 的来源校验测试。运行中 Host 的配置尚未启用该源码功能；须停机后构建并在本机配置代理地址，不能仅凭 TUN 网卡存在就放行。

### Web fetch without destination restrictions

**已由上游实现（`dsh-v0.2.2-rc.1`）。** 上游 `fix(web)!: let web_fetch reach non-public destinations`（PR #6354）与 `fix(web): make fake-IP ranges an opt-in fetch config` 已让[HTTP 抓取提供方](packages/web/web-fetch-http/src/provider.ts)不解析、分类或固定目标地址，也不再维护 Fake-IP 允许列表；请求经进程级 undici dispatcher 发出，因此已安装的代理策略生效。fork 在 `dsh-v0.2.1-rc.2` 上的进程 transport 与无目标限制补丁被上述上游提交等价覆盖，合并时取上游文件即可，不再单独补回。

**这是明确的网络访问权限扩大：** 模型可以读取 Host 可达的本机、私网、link-local 与云 metadata 服务，提供方不提供公网目标隔离。需要限制目标的部署须在工具执行策略或网络出口实施限制，或禁用抓取；完整行为见[包说明](packages/web/web-fetch-http/README.md)。

**Preservation rule.** 该行为由上游拥有：合并时不得单方面恢复公网地址校验、DNS64/NAT64 检查、地址固定或私有 dispatcher；若上游未来回退该项，重新评估后再按本 fork 的需求补回。保留进程级 dispatcher、HTTP(S) 协议和 URL 长度限制、内嵌凭据拒绝、仅同源重定向、超时、响应大小与内容类型限制。

**Focused verification.** 上游测试 `packages/web/web-fetch-http/tests` 与[Loader 测试](packages/web/tool-web/tests/loader-fetch.spec.ts)覆盖同一行为；`pnpm exec vitest run packages/web/web-fetch-http/tests packages/web/tool-web/tests` 仍可本地复核，`pnpm exec vitest run --config vitest.snapshot.config.ts -t web-fetch` 回放[抓取场景](snapshots/session/web-fetch/snapshot.yml)，[HTTP fixture](snapshots/session/web-fetch/web-fetch-fixture-server.mjs) 使用临时 loopback 端口而不替换 DNS。部署与产物验证前须停止 Host、清理本包旧 `lib/` 产物并重新构建，避免残留已删除模块的声明文件；不得在运行中替换 Host 产物。

**Agent Note 退役。** fork 记录该决定的 Agent Note（`2026-10-11-web-fetch-unrestricted-destinations`）已按归档流程冻结到 `.agents/notes/archived/architecture/`：行为、备选方案与后果由上游提交和[包说明](packages/web/web-fetch-http/README.md)承接，本节的 Preservation rule 承接合并规则。归档记录只作历史快照，不再作为当前行为依据，不得编辑或移动。

### Claude transport request lifetime

订阅插件的 Bun 子进程按请求跟踪 fetch 任务，控制帧读取不等待响应体结束；流中取消与其他请求可以继续派发。消费者提前结束 SSE 时，取消沿 reader、bridge 和子进程中止控制器传递，正常 EOF 不重复取消。保留每请求独立收尾、输入关闭时的中止与任务等待，以及取消清理失败不覆盖原始错误的规则；具体实现与回归归属见[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-transport-request-lifetime)。

**Focused verification.** 保留插件的 `transport-child.spec.ts`、`transport-bridge.spec.ts`、`sse-lifecycle.spec.ts` 及[无密钥会话回放](snapshots/session/subscription-transport-lifecycle/snapshot.yml)。本项不改请求字段、重试、响应字节上限或凭据格式。制品升级必须经过打包验证与停机安装，不得在运行中替换 Host 或插件制品。

### Claude response fidelity

订阅 Claude 适配器将流式 `model_context_window_exceeded` 映射为已有的 `max-tokens`：保留部分文本，组装时去掉工具调用及对应回放项，不把生成中达到上限误报为正常完成或输入被拒。用量从起始与后续事件按字段更新，数字零可覆盖、缺席／null 保留、不重复累计 output、不混合输入与缓存计数。保留[插件回归与职责约定](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-response-limits-and-final-usage)及[无密钥记录会话](snapshots/session/claude-response-fidelity/snapshot.yml)；不修改 DSH 整体重试、工具执行或凭据协议。源码改动未自动进入已安装制品，部署仍需独立打包和停机确认。

### Claude unread backlog, replay and identity refresh

未读上限由插件配置 `claudeTransportMaxQueuedBytes` 控制，只计算尚未消费的响应字节，溢出时取消对应上游流。生成上限后的新 replay 会按保留块重算服务器工具位置；不支持的结束原因及仅服务器工具块的普通完成使用不自动重试的 `UNSUPPORTED_RESPONSE`，上限／拒绝保持各自结果。身份补全保留 profile 刷新后的凭据，通过条件写入和回读避免旧令牌覆盖并发轮换；具体规则与回归见[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-replay-and-identity-refresh)和[无密钥记录会话](snapshots/session/claude-stream-boundaries/snapshot.yml)。保留旧记录的读取兼容性，不引入 CC 自动续请求或核心循环改动；安装制品升级仍需停机确认。

### Subscription OAuth callback correlation

订阅插件的本机 OAuth 回调在处理成功或提供方错误之前均校验本次登录的 `state`。保留缺失或不匹配状态返回 HTTP 400、登录继续等待的行为，不能让无关错误回调结束当前登录；匹配状态的授权错误仍正常结束该次登录。具体规则与随机本机端口回归由[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#oauth-callback-correlation)拥有，不改手动授权码输入规则或凭据格式。

### Claude startup and credential ownership

子进程入口按规范文件路径识别，保留带空格与 URL 转义字符路径、导入不自动运行的回归。共享启动 Promise 只覆盖进行中的启动，死亡子进程不阻塞后续独立请求重建，传输层不重放旧请求、不回退 Node。请求全程固定账号，401 重发前取消旧响应体，刷新后返回持久存储的获胜会话而非被拒绝写入的 grant。保留[插件合同与聚焦回归](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-startup-rejected-responses-and-token-commits)和[恢复场景](snapshots/session/claude-request-recovery/snapshot.yml)。本地导入仍要求完整 OAuth 会话，不新增裸令牌支持；设备 ID 的账号／本机 OS 绑定策略不等于 CC 的配置根随机策略，迁移与缓存重建约定见下项；对比范围限于客户端责任，不以离线通过声称所有客户端分支已等价。

凭据刷新失败（`AUTH`/`INVALID_CREDENTIAL`）的模型可见消息只追加安全事实：HTTP status、provider OAuth `error` code、存在时的 `retry-after` 秒数；不写入响应正文、token 或自由文本。`invalid_grant`/明确的 403 才能说明账号或授权被拒绝，泛化 `AUTH` 不能据此认定封号。保留 `token-refresh-commit.spec.ts` 对这些事实与脱敏的断言。

usage 缓存失败记录同样只增加安全的 `status`/`code`（固定 OAuth code 才保留），并在订阅卡片显示 `刷新失败：<分类>（HTTP <status> <code>）`；不持久化 provider 消息、响应正文或 token。显式 usage Refresh 在 `plugins/subscriptions/usage-refresh.enabled` 存在时另写 `plugins/subscriptions/usage-refresh.log`（JSONL：phase、耗时、缓存状态、分类、HTTP status、固定 OAuth code），不写 token、正文或 provider 消息；删除该开关文件即停止，无需重启，无该行即表示点击未到达 Host 或未完成。保留 `pool-usage.spec.ts` 的脱敏/回环断言、`subscription-usage-badge.spec.ts` 的展示断言与 `usage-refresh-log.spec.ts` 的脱敏/追加断言。

**Preservation rule.** Claude 凭据所有权由 `credentialOwnershipMode` 的解析结果决定，其规则与能力只由 `src/auth/claude-credential-ownership.ts` 拥有：只读导入每次使用都按当前外部来源 winner 核对身份与来源自己声明的 scope，失败即停止，不回落本地缓存令牌、不花费共享 grant、不写外部存储、不删除已存授权；`legacy-writeback` 可能花费同一共享 grant，且仅在 `syncClaudeCodeCredentials` 启用时写回外部来源，其状态必须继续标注 `external-coordination-unproven`，不得称为安全的 single writer；只有 `independent-oauth` 拥有主动续期定时器，只读账号不进入任何会触发 grant 的 sweep；mode 不得豁免一方 OAuth 的组织政策资格；列表与状态读取不触外部来源、不发请求。模式 owner、导入与转换规则、聚焦测试名字与合成来源验证范围见[插件维护说明该节](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-credential-ownership-modes)。

### Claude account and OS device identity

设备 ID 由稳定账号 UUID 与本机 OS 标识的哈希确定性派生，不再只按账号生成。Messages 前按条件迁移旧值或另一机器的缓存值，不改变令牌、scope 或账号 UUID；登录交换与本地导入不依赖机器标识可读性。保留原始设备标识不落盘／不日志／不发请求、不可读时明确失败、同机器缓存丢失可重建、跨机器与账号分离的合同。OS 重装和克隆仍可能改变或复制系统标识；详见[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-account-and-device-binding)及[无密钥绑定回放](snapshots/session/claude-device-binding/snapshot.yml)。运行中的安装与已有真实账号不会因源码修改而变动。

### Claude client pins and transport defaults

Claude Messages 的 `retry-after-ms` 优先于 `retry-after`，429 的账号重置时间仍优先，明确拒绝仍不重试；其他提供方解析规则不变。保留[毫秒等待回归](fork-plugins/dsh-plugin-subscriptions/test/claude-retry-hint.spec.ts)。

账号／wire-session 首次请求固定 ATIS（含空值），后续 bootstrap 仅影响新跨度；身份清理先撤销在途读取权限，迟到响应不能恢复旧值。Bun 子进程必须带 `--no-env-file`，防止工作目录环境文件绕过继承白名单；保留证书／主机名校验、显式 CA 环境和不兼容运行件的明确失败。具体合同、进程内缓存边界及离线验证见[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-client-pins-and-transport-environment)和[客户端 pin 回放](snapshots/session/claude-client-pins/snapshot.yml)。不把未支持的 CC 轮次字段、子代理缓存淘汰或 mTLS／代理分支自动加到默认请求。

### Claude hard stop and account maintenance (subscriptions)

订阅插件用一份有序分类决定 Claude 拒绝（失败状态或 `200` 内的 `error` 事件）：拒绝码白名单之外的代码一律 `retryDisposition: 'forbid'`，已交付输出后任何代码都硬停止；403 不刷新凭据，一次 401 重发之后的重发已耗尽，已发出的 Messages 请求失败属交付不明确。维护只绑定真实请求过的账号，释放仅发生在会话销毁、用户停止、登出或账号移除时；托管策略按资格获取，无法校验或无法执行的一律拒绝。Host 必须声明 `ctx.llm.failureRecoveryVersion === 1`，否则 Claude 路由不注册并报告 `CLAUDE_HOST_INCOMPATIBLE`。

**Preservation rule.** 保留硬停止、保守拒绝与 Host 前置检查，不得给未列出的码默认许可，也不得在 Host 未声明契约时降级注册。

**Focused verification.** 保留[插件维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-failure-classification-and-hard-stop)与[账号维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-account-maintenance-for-live-sessions)列出的聚焦验证；已经完成的源码、制品与安装检查及其限制由实现状态页统一记录，不把历史重叠批次合并成全套通过。独立 `policy_limits` 文档（自有缓存／校验器／单飞、两个执行点同键同映射、未知键计数后在操作执行中忽略、通知仅展示且由用户主动打开链接）与可抽取的 core／engine／account-client 合同见[策略限制维护说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#claude-policy-limits-independent-document)与[可抽取组件说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#extractable-claude-components-core-engine-account-client)、[已知控制义务分类说明](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#known-control-obligations-and-unsupported-capability-warning)；未完成项与上限以[实现状态说明](fork-plugins/dsh-plugin-subscriptions/docs/claude-implementation-status.md)为准。2026-10-17 的启动 manifest 与 257 个安装文件核对确认 `.33` 已加载；当前安装与验证范围以[实现状态说明](fork-plugins/dsh-plugin-subscriptions/docs/claude-implementation-status.md)为准，发布源码和制品不等于执行部署。

### Subscription pool scheduling

The subscription plugin separates ordinary 429 session backoff from account cooldown. An explicit 429 reset beyond the route's `providerWaitMaxMs`, or a classified spent allowance, cools down the account. A spent allowance may yield to a sibling only before the first stream chunk and when the adapter did not prohibit resending. If no sibling can take the request, keep the provider's refusal. The [subscription plugin maintenance notes](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md#subscription-pool-scheduling) own the defaults and classification. These rules do not govern the Mac Pool `cc-pool` route.

**Preservation rule.** Keep account-level rate limiting and one in-flight request per Session. Do not rematch an ordinary 429, a failure after output, or a failure that forbids resending. Do not restore proactive switching through `pool.switchMargin`.

**Focused verification.** Compile `tsconfig.test.json` from the subscription plugin and run its `pool.spec`, `pool-health.spec`, `pool-failure-table.spec`, and `claude-reliability-stream.spec` together under the plugin's isolated test home. They cover the disclosed-wait bound, account cooldown, pre- and post-chunk outcomes, and retention of the original refusal.

ChatGPT 源码提供默认关闭的 `autoResetCredits` 开关，入口为订阅账号管理。当前账号额度耗尽且其可用卡在所有已登录 ChatGPT 账号中最早到期时才自动用卡，不要求其他账号也耗尽。保留全账号最新卡列表比较、使用前最新额度复核、手动/自动串行与落盘防重复记录；开关不能被模型编辑器的旧副本覆盖。验证入口为 `codex-auto-reset.spec.ts`、设置/RPC 与池测试、`account-manager-browser.mjs` 和上述无密钥会话回放。`0.9.4-dsh017rc1.14` 包含该功能，默认关闭，禁止在 Host 运行时替换安装目录；具体规则以[插件 README](fork-plugins/dsh-plugin-subscriptions/README.md)为准。

订阅网络重试修复保留原始提供方策略穿过 `AccountPreferencesAdapter`，使十次重试、指数退避与抖动到达 Host。账号池中仍可请求的成员发生网络故障时，必须保留该成员的错误，不得把其他成员的额度或认证冷却附在它上面，造成超出等待上限而终止。保留账号尝试顺序的双向回归、策略透传测试，以及 `subscription-network-retry` 无密钥会话回放。该修复随 `0.9.4-dsh017rc1.14` 制品发布；安装须在 Host 停止后进行。

### Subscription metadata caches (no polling)

订阅插件的目录与用量元数据是按账号的持久缓存：`models.json`（布局版本 2，按服务商账号一条，失败冷却作为快照旁的提示）与 `usage-cache.json`（规范化窗口、观测时间、计划与读取冷却，不保存 token）。`cache.modelMaxAgeMs`（24 小时）、`cache.usageMaxAgeMs`（5 分钟）与 `cache.retryDelayMs`（60 秒）只作为新鲜度与冷却阈值，不驱动任何定时器。服务商查询只发生在明确事件上：登录只刷新该账号自己的目录，不读取用量；打开 **管理** 仅在条目陈旧时重新校验；**编辑模型列表 → 刷新** 强制刷新该服务商全部账号；展开用量胶囊会对当前服务商做一次按需用量读取；用量 **刷新** 按钮强制读取一个账号；消耗重置卡会重新读取该账号；即将使用的账号在发请求前确保自己的目录；池中即将服务的候选账号确保自己的目录与用量读数。池排序只读已缓存条目，不扫描同级账号；失败冷却落盘并在重启后继续生效，`force` 不绕过仍在生效的冷却；凭据存储记录过的账号改名会在模型路由、速度、用量与 providerSettings 读取之前，按存储自己的别名记录对账一次，且不发起任何服务商查询。浏览器端在回合结束、窗口获得焦点、连接代际重建、切换模型与账号名单变化时只做本地读取；仅存的定时器是登录进度轮询（含设备码授权）、凭据锁续租、用量面板倒计时与可选的 Claude Code Keychain 同步。已知限制：可能表示模型下线的 HTTP 403/404 不触发自动目录重读，因为当前没有可信任的机器可读代码把它与权限或端点拒绝区分开，只能靠手动刷新或按陈旧度重读。

**Preservation rule.** 不要在插件里恢复任何周期性目录或用量轮询，也不要让能力、选择器或池排序读取发起上游请求；保持冷却落盘且 `force` 不能绕过，保持缓存按服务商账号分键，并保留旧布局的丢弃而不是猜测归属。

**Focused verification.** `fork-plugins/dsh-plugin-subscriptions` 的 `test/cache-policy.spec.ts`、`test/catalog-store.spec.ts`、`test/usage-cache.spec.ts`、`test/account-rename.spec.ts`、`test/subscription-client-runtime.spec.ts`，加上 `test/catalog-resolution-cost.spec.ts` 的冷却跨重启与 `force` 不绕过用例、`test/pool-usage.spec.ts` 的“空闲时钟不触达接口”与“强制刷新不能穿透冷却”用例。

### Model-specific request images

`dsh-llm.prepareRequestImages` shares retained-occurrence counting and per-attachment preparation across pi-ai and subscription routes. Preserve immutable normalized attachments, count repeated user/tool images separately, exclude logged offloads, and derive each request from its current model route. Anthropic Messages and the Claude subscription adapter apply the 20/21-image dimension boundary; Claude also checks model image-count limits and exact JSON request bytes before dispatch. Compatible variants remain cached; changing models does not enlarge a previous preview or revive offloaded history. Focused checks: `llm/tests/request-images.spec.ts`, pi-ai context/routing tests, and `fork-plugins/dsh-plugin-subscriptions/test/image-policy.spec.ts`. Deployment requires rebuilding the matching Harness and re-staging the subscription link after the Host stops; source edits do not update the installed `.build/fork-plugins/subscriptions` copy.

0.2.3-alpha.2 起 DeepSeek Messages 走上游的 `uniqueRequestImageRefs` 与 `requestImageBudgetFailure`（`packages/llm/llm-deepseek/src/images.ts`），共享的 `prepareRequestImages` 只保留给 pi-ai 与订阅路由。pi-ai 的图片预算改由上游 `resolveImageRequestBudget` 解析：内部字段为 `maxImageBytes`，对外配置为 `requestImageMaxDimension` 与 `requestImageBudgetCount`；20/21 张的 Anthropic 长边上限只在部署没有显式设置 `requestImageMaxDimension` 时生效，显式配置优先（`packages/llm/llm-pi-ai/src/adapter.ts`）。

0.2.2-rc.1 之后上限与 offload 粒度由上游配置拥有：pi-ai profile 的 `maxRequestImages`（默认 `50`）和 `imageOffloadCountQuantum` 取代 fork 早先硬编码的 `100`/`600`；fork 不再自带数量上限或 offload 步长，只保留由请求级出现次数驱动的 `>20` → 2000px 长边以及按 `imageOffloadCountQuantum` 量化的 `IMAGE_OFFLOAD_REQUIRED` 计数（要求再 offload 多少张最旧出现）。**Preservation rule.** 合并上游时不得重新引入任何硬编码的出现次数上限或 offload 步长常量；dimension 边界与量化计数必须继续读取上游配置字段，且部署显式设置的 `requestImageMaxDimension` 必须优先于 fork 的次数驱动上限。若上游再次改动这些字段的默认值，按新默认值复核 fork 的 20/21 边界证据与 `image-policy.spec.ts`。

### Pinned Claude Code wire (subscriptions)

订阅插件的 Claude 聊天请求全部经 `@tormentalabs/claude-code-wire-compat`(fork 固定版本 `0.7.2-dsh16`,GPL-3.0-or-later,源码位于 `fork-plugins/claude-code-wire-compat`,随 fork 维护且不再依赖 releases tgz)按 pinned `CLAUDE_CODE_2_1_288_PROFILE`(CLI 2.1.288 / SDK 0.128.0)构建:billing 指纹块与 identity system 块、beta 组合、`metadata.user_id` 关联三元组、cache breakpoint 与完整头部计划均由构建器拥有,不得再手写 `anthropic-beta`/`x-app`/缓存标记。保留 `cacheControl` 四开关并带 `ttl: '1h'`(真实客户端出厂值),thinking 的 `display: 'summarized'`、effort 与 `output_config` 同发;构建器按 pinned 目录校验两者。不发 `accept` 头(真实客户端不发)。

身份:`sessionId` 取 harness 会话 id(缺失时在 `stream()` 最前以固定 `CLAUDE_REQUEST_RECORD_CONTEXT_REQUIRED` 拒绝,不再铸造随机 UUID),`deviceId`/`accountUuid` 存于 `ClaudeSession`(登录时铸造/发现,刷新保留,旧会话首用懒回填;回填失败以 `INVALID_REQUEST` 明确失败,不发送伪造三元组);`deviceId` 保持 64 位十六进制格式，由账号键与本机 OS 标识的哈希确定性派生；这是 DSH 的设备绑定策略，不冒称 CC 的随机配置根策略。上一请求 id 从持久化的 session 日志中选取,而不是来自进程内表:由 retained assistant 消息的 trusted metadata 指明同一账号引用、wire 会话与 span epoch,其响应 `request-id` 才进入下一请求 billing 块的 `cc_prev_req`;池在同一会话内切换账号绝不会把另一账号的 request-id 链进来,缺失或空的 request-id 向前寻找合格记录，选中的非空 id 若非法则省略而不回溯。`cc_prompt_id` 由(会话, 轮次)确定性派生(`claudePromptId`):同一会话同一轮次必得同一 id、请求字节也相同,另一会话或下一轮则不同 —— 它是**模型可见**的值,DSH 的"模型可见⟺已记录"要求它可重建,随机 UUID 无法重建。该轮的工具续步复用同一 id;probe/标题辅助请求的抑制未建模。桌面呈现是交互式的:构建器输入不声明 `invocation`,identity 行因此是交互 CLI 行,与 `claude-desktop` entrypoint、UA 与 billing segment 一致;runtime 对钉为 `node`/`v22.19.0`,Bun child 原样透传,不得用宿主运行时改写。billing 块还携带 `cc_turn_origin=human` 与同一 `promptTurn` 锚点的 `cc_prompt_index`/`cc_turn_index`(工具续步重复该对,下一提示两者各加一;无 user prompt 时省略)。响应 `request-id` 头另记入该助手消息的回放信封(`response.requestId`),与 `cc_prev_req` 链路互为可核对的两侧。每个账号段的 wire 会话 id 都是私有 span 文档中的持久事实;harness 会话 id 是选取键,从不出现在 wire 上;切回原账号时由日志与 span 文档重新选出原 id 与原链。构建器 `INPUT_TOO_LARGE` 经 `oversizeWireError` 映射回已记录的图片 offload 错误,精确 32 MB 检查保留在 `assertClaudeRequestBytes`;其余构建器拒绝码经 `mapClaudeWireError` 映射为带 wire 码与解释的 `INVALID_REQUEST`(`INVALID_EFFORT`/`INVALID_THINKING`/`UNSUPPORTED_CAPABILITY`/`CRYPTO_UNAVAILABLE`/`INVALID_IDENTITY`/`INVALID_UNICODE`,其余走默认),不得以通用 transport 失败示人。中途 system 消息在支持的模型上以 system 角色消息携带 `clear_at` 随历史就位;仅当模型不支持 system 角色消息时才回退为 user 角色 `<system-reminder>`,DSH 侧 `systemPromptUpdate: 'in-history'` 分辨率不变。usage 使用协议配置的 transport user-agent，models/bootstrap 和 Files 使用 plain `claude-code/2.1.288`；不运行本地 `claude --version` 探测。装配请求时补齐缺失的 `tool_result`:请求内没有任何结果应答的 `tool_use` 才按真实客户端原位合成 `is_error: true` 的 `[Tool result missing due to internal error]`(结果已在请求别处出现则不合成,只改装配请求、不改历史,与 `tool-pairing.ts` 对其它 wire 的全局配对一致);Files API 上传缓存按(规范账号, 内容 sha256)分键并限 256 条,登录/登出随该账号缓存一起清除,池切换绝不复用其它账号的 file id;Claude/Codex/Grok 的 code 与 refresh 授予请求一律 `redirect: 'error'`,不得跟随重定向把 code 或 refresh token 重放到另一来源。聚焦验证:`test/claude-wire.spec.ts`、更新后的 `test/translate.spec.ts` 与 `test/models.spec.ts`(全部注入 fetch、零凭据),授予重定向与上传缓存另见 `test/codex.spec.ts`、`test/grok.spec.ts`。已随 `0.9.4-dsh021rc2.1` 构建;部署走 profile link:停 Host 后运行 `build.cmd`(或直接 `pnpm exec tsx scripts/fork-plugins-build.ts`),脚本把源码 staging 到 `.build/fork-plugins/subscriptions` 并以 `link:` 安装,不触碰 `DSH_HOME\plugins\subscriptions` 凭据目录,随后重启 Host。回滚:停 Host,把源码检出切回上一个提交,重新运行同一 staging 命令并重启;不重装旧 tgz,也不再使用 `fork-plugins/deploy-subscriptions-web.ps1` 的 tarball 路径。

### Prepared-request recording before the Claude POST

订阅插件的 Claude Messages 路由在构建完请求字节之后、`onSend()` 与 `fetchFn` 之前，把这次尝试的准备记录写入该请求所属 session 的日志，并等待其到达持久存储；记录失败、被拒绝或超时一律以 `retryDisposition: 'forbid'` 拒绝该次 Messages 发送（Messages 0 字节；此前 Files 准备可能已经发生）。**服务成功返回只保证**该次 system 文本已进入日志并 flush 成功，单条 prepared 记录的存在不代表已达持久屏障。无 `GenerateOptions.sessionId` 时在 `stream()` 最前以固定 `CLAUDE_REQUEST_RECORD_CONTEXT_REQUIRED` 拒绝。Host 必须提供 `@deepseek-ai/dsh-llm-request-record`；缺失时只把 `'claude'` 推入 `refusedRoutes` 并报告既有 `CLAUDE_HOST_INCOMPATIBLE`，其他 provider 不受影响。该事件 required-on-read、不设 `ignorable`，因此 reader 必须先于 writer 部署；Session 格式版本仍为 4，不因该事件 bump。事件 schema、服务契约与部署顺序由新包 [README](packages/llm/llm-request-record/README.md) 拥有；真实请求由用户亲自验证，安全停用须保留新日志与已轮换凭据。

### Goal disabled by default

所有内置 base-backed profile 关闭 Goal 服务、自动续跑、模型工具与命令；Web 预设和目标栏也关闭。`goal-disabled` 准入插件阻止已排队的 Goal 轮次和收尾通知进入新模型请求，混合输入保留普通消息，旧 Goal 日志不改写。Goal 实现和历史格式仍保留，专用测试以显式 opt-in 组合继续覆盖它。

不得清空既有 Goal、会话或缓存来完成禁用。保留 `goal-round-driver/tests/disabled.spec.ts`、`apps/web/tests/goal-disabled.e2e.ts`、Web 预设组合测试和 `goal-disabled` 记录会话；合并上游时不得只关闭模型工具而恢复自动驱动。

0.2.2-rc.1 合并里上游在 `apps/cli/tests/profiles/headless/goal-snapshot.patch.yml`、Web 预设组合与 CLI 组合中断言处插入了新的 `apply_patch`（tool-fs）与 sandbox-policy 行，fork 的 `goal-disabled` 行被夹在冲突块里重新应用：合并后必须逐一核对每份快照／CLI 组合仍带 `goal-disabled` 准入插件与其禁用的 goal 服务行，插入位置在 tool-fs `applyPatch` 与 sandbox-policy 之后，而不是只在 Web 预设里保留。**Preservation rule.** 上游再次改写这些组合时，先取上游结构，再把 `goal-disabled` 行补回同一位置；不得因为上游新增工具行就丢掉准入插件。

### Portable Web profile kit

新同事的全新 `DSH_HOME` 必须由仓库内模板补齐，而不是依赖维护者机器上的 `profiles/web/cordis.patch.yml`。`fork-runtime/web/portable-profile.patch.yml` 是模板，`fork-runtime/web/memory-watchdog.cjs`、`goal-disabled.cjs` 与 `portable-memory-limits.patch.yml` 是模板所需的本地文件。`scripts/fork-profile-seed.ts` 把模板写入新建或仍为空 patch 的 web profile，并在缺失时复制支持文件；已有非空用户 patch 与已有文件一律保留。`build.cmd` 与 `run.cmd` 在未设置 `DSH_HOME` 时统一使用仓库同级 `..\deepseek-harness-data`，使构建与启动指向同一个 profile。

模板包含插件开关（`dsh-context`、`llm-subscriptions`、`aether-shell`、`goal`/`goal-round-driver`/`command-goal`/`ui-goal` 禁用、模型 provider、locale、permission preset 等）；`DSH_HOME` 派生路径用 `!!js process.env.DSH_HOME`，AetherShell 路径可用 `AETHER_SHELL_EXE` 覆盖。API key 只保留环境变量名，不写入模板。订阅与 fork 插件包仍由 `build.cmd` 的 `fork-plugins-build.ts` 安装；模板不是 bundle 依赖清单的替代。禁用 Goal 时同时复制本地 `goal-disabled.cjs`，拦截恢复会话中排队的旧 Goal 轮次。模板的 `llm-pi-ai` 行只保留 `anthropic` provider：`cc-pool` 由 `fork-plugins-build.ts` 链接进 profile 的 `@deepseek-ai/dsh-llm-cc-pool` bundle 插入，模板不得再声明 `providers.cc-pool`，否则同一端点会有两条路由。

**Preservation rule.** 只对新建或空 profile 应用模板；不得覆盖已有用户的 `cordis.patch.yml` 或支持文件。模板里的 preset `plugins` 列表必须与 `packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml` 保持同步，否则 `tool-goal` 的禁用会漂移。保持 `build.cmd`、`run.cmd` 的默认 `DSH_HOME` 一致；显式环境变量优先。

**Focused verification.** `pnpm exec vitest run scripts/fork-profile-seed.spec.ts scripts/fork-plugins-build.spec.ts scripts/fork-windows-launchers.spec.ts` 覆盖空 patch、保留用户 patch、force、支持文件复制和 launcher 的 profile 路径。模板本身必须能通过 `entryListSchema` 解析。

### Latest user-message revision

Chat edits the latest ordinary text-only user message in its existing idle Session with no pending input. `session.editLastMessage` admits a durable queued revision; `agent/prepare-input` excludes the obsolete suffix before context assembly, and `agent/message-surface` finalizes the normally processed input at request admission. Preserve the Session identity and current model, strict exclusion of the old user prompt and response from derived history, retry identity across request preparation, and hidden superseded Chat rows after reload. Original log events and spent-token totals remain; filesystem effects are not rolled back. Focused verification lives in `packages/api/session-controller/tests/edit-last-message.host.spec.ts`, Chat conversation-node tests, and the Web message-actions scenario.

0.2.3-alpha.2 起 system 指令的取代改由上游 system-prompt admission 处理：编辑后的请求追加一条 `The following replaces the earlier instructions from <section>.` 系统消息（`packages/core/system-prompt/src/admission.ts`），而不是 fork 旧 `SystemPromptProjection` 在 series start 改写首个系统节点。旧的在历史 system 文本因此留在编辑后的请求中并被取代，而不是被删除；用户旧 prompt 与响应仍从派生的历史中严格排除。`packages/api/session-controller/tests/edit-last-message.host.spec.ts` 断言该取代通知，`Session` 日志、spent-token 与格式版本不变。

**Preservation rule.** 旧 user prompt 与响应必须继续从派生历史中排除，Session identity/current model、请求准备期的重试身份与重载后的 Chat 隐藏行保持不变；system 指令只能走上游的追加取代语义，不得恢复改写首个系统节点或把旧 system 文本删出日志。

2026-10-18 合并后，`session.editLastMessage` 与其 Chat 入口（`LastMessageEditor`、`MessageItem` 的 `canEdit`）都在，但 `ChatView` 计算并下传 `editableMessageSeq` 的接线以及 `ChatFlow`/`ChatNodeSeat` 的透传在结构重组时丢失，导致编辑按钮永不出现。修复补齐三处：`ChatView` 按「运行中、已移除、subagent、pendingSubmissions、inbox 非空」判定后取最后一条 user 节点 seq；`ChatFlow` 与 `ChatNodeSeat` 原样透传到 `ChatNodeOwnerProps`。**Preservation rule.** 上游再次改写 Chat 视图结构时，逐处核对 `editableMessageSeq` 的产生与透传，不能只保留契约字段。**Focused verification.** `pnpm exec vitest run packages/client/ui-chat/tests/last-message-editor.client.spec.tsx packages/client/ui-chat/tests/chat-view.client.spec.tsx`（180 项通过）、客户端 typecheck 5/5；重建 `packages/client/ui-chat/lib/client.js` 后页面模块 rev 变化即生效，无需重启 Host。

### Long-session Host allocation

#### Incremental token accounting

官方 `packages/llm/token-meter/src/index.ts` 保存精确 consumed offset，并只通过 indexed Session 读取未消费记录。它已经消除每次 event 的整日志 materialization，因此不得恢复 fork 原有 direct-event fast path 与整日志 fallback。

#### Persistence write-behind ownership

`packages/session/session-persistence-jsonl/src/storage.ts` 的 live route 复用 `Session.append()` 已 detached/deep-frozen 的 event；公开 `SessionHandle.append()` 仍在异步排队前复制 borrowed input。写批次通过交换 backing array 在 O(1) 转移，失败时把原批次放回队首并保持顺序。

上游替代必须同时保证 immutable ownership、O(1) batch detach 和失败重放顺序；单纯缓存 Session snapshot 不等价。

#### JSONL/Zstd metadata cache

`packages/session/session-persistence-jsonl/src/index.ts` 以精确 selected-generation revision 缓存验证后的 header，并让并发 `list()` caller 共享一次 discovery。单个 caller abort 只取消自己的等待；revision 变化会重新验证，删除路径会清理 cache，返回值保持 detached。

0.2.3-alpha.2 起该 cache 带上游的 `ListedHeader`（不可读 header 也缓存为 `undefined`，仍由精确 stat revision 失效）并放在 fork 的排除键共享扫描中；历史 corpus revision 仍由 fork 单独遍历 `historicalCorpusRevision()`，不使用上游的 same-stat `corpusDigest(revisions)`，因为共享扫描会跳过被排除目录，历史 revision 不能随排除集变化。

该优化不改变 JSONL/Zstd 文件格式。上游替代必须能识别 append、replace、delete，并且不能让一个 caller 的取消终止所有并发 caller；不得为省一次遍历把 `historicalCorpusRevision` 换成依赖同一排除集扫描的 `corpusDigest`。窗口读取的代际索引是另一种派生缓存，见 [Stored history window reads](#stored-history-window-reads)。

#### Decoded cold-log retention

`packages/session/session-persistence-jsonl/src/index.ts` 的 revision-keyed `coldLogMemo` 最多保留两份已解码日志，默认 `coldLogMemoRetentionMs=10000`；命中会重置空闲计时，过期、写入失效、LRU 淘汰和插件卸载都会释放引用及 timer。`0` 禁用 completed-result memo，当前格式的单个 read handle 因而可能重复解码。read-only 历史迁移仍复用 in-flight preparation，紧接着的 observe-to-resume 交接仍可共享一次解码；超过空闲窗口后重新解码。

上游替代必须同时保持 revision 校验、交接期复用、空闲时间与条目数上限、失效和卸载清理；仅限制条目数会让两份数百 MiB 的历史无限期驻留。此项只改变内存留存，不改变 Session 文件或 migration 发布规则。

#### Current-generation decode sharing

`packages/session/session-persistence-jsonl/src/index.ts` 在当前代际缓存未命中时，按 Session id、物理路径和 stat 修订合并同时进行的 `open`/`read` 解码。各调用者独立取消等待；最后一个等待者离开才取消底层读取，文件修订变化会启动独立解码。完成后仍由既有短时 memo 负责 observe-to-resume 交接，不延长已完成日志的保留时间。

上游替代必须保留同修订单次读取、跨修订隔离、独立取消与最后等待者取消；该共享只降低并发完整解码的峰值，不等于分页读取，也不释放运行中 Agent 的完整 Session 历史。聚焦验证为 `pnpm exec vitest run packages/session/session-persistence-jsonl/tests/jsonl.spec.ts -t 'current-generation decode|current-generation reader'`。

#### Session-owned fork prefix sharing

`packages/core/session/src/index.ts` 用模块私有 `WeakSet` 标记 Session 已经拥有并深度冻结的 event 标识。普通调用方 seed 仍执行无损 JSON 快照与深度冻结；来自 live Session 的 fork 前缀则在独立的父级与子级日志数组中共享这些不可变 event 对象，后续 append 只增长各自数组。生产 `shared-frozen` restore 的已冻结 event 也进入该可信集合，`detached` restore 不会被推断为可共享。

0.2.3-alpha.2 把 seed 校验拆到 `packages/core/session/src/validation.ts`：fork 的共享路径改为对每个 seed 调用 `validateSeedEvent(source, index, 'shared-frozen')` 与 `replaySurfaceEvent(...)`，不再有内联构造循环，`checkSessionLog` 也不再参与该路径。共享判定必须继续走 `'shared-frozen'` 的可信标记。

上游替代必须保留外部 seed 的引用隔离、共享 event 的深度不可变性、父子数组独立增长和 restore aliasing 语义。只用 `Object.isFrozen()` 接受任意外部 shallow-frozen event 不等价，也不得把 `'shared-frozen'` 当成普通 `detached` 路径处理。44,600-event 本地 corpus 中，父 Session 约 339 MiB；两个 fork 从原来的约 488/638 MiB 降至约 341/341 MiB。聚焦验证为 `pnpm exec vitest run packages/core/session/tests/fork.spec.ts packages/core/session/tests/session.spec.ts`。

#### Cold Session observation retention

`packages/session-query/session-query/src/observation.ts` 与 `packages/session-query/session-query-sqlite/src/index.ts` 在既有五条目 LRU 上增加 `preparedSessionCacheMaxArtifactBytes=4194304`：first-party persistence 报告的物理文件超过门槛时照常读取，但最后一个观察租约释放后不再缓存完整 prepared Session。Session 转为 live 时立即撤掉同 id 的冷缓存引用；已经发出的观察租约仍持有自己的精确 cut。未报告文件大小的 provider 仍由条目数限制。

上游替代必须保留完整读取、revision/实例匹配、活跃租约独立性、live 切换失效和大文件不长期缓存；物理文件门槛不等于解码后 heap 上限。

#### Resume projection checkpoint seeding

`packages/core/agent-loop` 的 `resume` 在 `sessions.prepare()` 之后调用可选的 `ctx.sessionProjectionCache.hydratePrepared(session, seed)`，与 session-query 冷观察的预置方式相同；包对 `dsh-session-projection-cache` 是可选 peer。旧路径中 resume 不读取检查点，`ReactLoopAgent` 构造时首次 `stateOf()` 会在事件循环上把全部投影单元从 seq 0 同步折叠整份日志，token meter 与 `dsh-context` 占其大部分。缓存行身份不符、版本不符或超出日志末尾时只有对应单元从头折叠，代价与旧路径相同。

`session-switch.stress.ts`（6 万事件目标、16 个 root 持续流式、fork 插件）中，经侧栏切换到已驱逐长 Session 时 Host 事件循环最长阻塞由 6.4–7.1 s 降为 0.30–0.54 s，页面显示耗时不变；修复前剖面 54% 在 resume 构造的全量折叠，修复后剩余主要为日志解码。真实最大 Session 的压缩日志约为该测试目标的 8 倍。回归为 `resume.spec.ts` 的 `seeds projection cells from the projection cache instead of folding the stored log`，旧实现失败。合并上游时保留 resume 的检查点预置；上游若把预置移入投影注册表或 Session 准备阶段，须覆盖 resume 与冷观察两条路径。

#### Cold-read event-loop slices

`packages/session/session-persistence-jsonl/src/index.ts` 的 `ZSTD_DECODE_YIELD_INTERVAL_MS` 由上游 500 改为 50：冷读取在 Zstandard 帧边界让出事件循环的间隔。解码之后，`decodeStoredLog()` 不再一次同步运行 `validateStoredEvents()` 与 `freezeStoredEvents()`，而由 `adoptStoredEventsCooperatively()` 先对整份日志运行 `assertStoredEventTypes()`，再逐条 `adoptStoredEvent()` 并深冻结，按同一间隔让出并在让出后检查取消。`packages/session/session-persistence` 为此把 `validateStoredEvents()` 拆成这两个导出函数，原函数行为不变；类型检查先覆盖整份日志，所以较新版本写入的日志仍按 unsupported 而非 corruption 拒绝。旧格式一次性迁移路径与 `MIGRATION_DECODE_YIELD_INTERVAL_MS` 保持上游行为。

真实最大三份 Session（6.3–8.7 万事件、69–75 MiB zstd）单独解码各需 1.06–1.41 s、单帧最长 8–13 ms，解码后的采纳与冻结另需 154–218 ms；500 ms 间隔下其他 Session 的流式输出与输入回显会连续停顿两到三次约 0.5 s，随后再停顿约 0.2 s。改后解码与采纳切片均不超过约 50 ms，类型检查 2–4 ms。同一 `session-switch.stress.ts`（fork 插件）中，冷切换的 Host 事件循环最长阻塞由 382–492 ms 降为仅改间隔时的 138–204 ms，再降为 110–158 ms，解码总 CPU 时间与页面显示耗时不变。剩余阻塞主要来自核心 `sessions.prepare()`（真实 Session 64–116 ms）、投影检查点预置与首帧构建。回归为 `jsonl.spec.ts` 的 `adopts a cold log in event-loop slices` 与 `stops cold-log adoption when its last reader cancels`，以及 `storage-contract.spec.ts` 的 `refuses a later unknown event type ahead of an earlier damaged record`；去掉采纳让出时前两者失败。合并上游时保留 50 ms 切片与类型检查先于逐条采纳的顺序，除非上游给出覆盖长 Session 冷读取的同等或更短切片。

#### SQLite live search and bounded pages

`packages/session-query/session-query/src/documents.ts` 与 `packages/session-query/session-query-sqlite/src/index.ts` 用 live Session object identity、event count 和 canonical surface replacement generation 区分 append-only suffix 与 replacement。安全 append 只索引新增 documents；replacement 或 lifecycle 变化执行完整 fold。

Session search 和 event search 使用 exact-generation/request/cursor key 的 item-weighted LRU；两个 cache 均受现有 `maxLimit` 限制，并向 caller 返回 detached copy。上游替代必须同时保持 suffix reconciliation、replacement rejection 和 bounded ownership-safe result cache。

### Runtime residency bounds

#### Projection-cache budget and live-event reads

`session-projection-cache` 的 domain 以按需读取（`storageDomain.open(spec, { lazyReads, maxResidentBytes })`）打开：启动只读键索引（per-record 目录的 `readdir` 加 `global.json`），不再把 2 GB 级语料全量 `JSON.parse` 并逐条 zod 校验。列表提示、`cachedSnapshot`、`cachedPredecessorTitle`、`hydratePrepared`、`coldSnapshot` 仍同步服务——需要哪一条就读哪一条（storage-json per-record unit 的 `recordReader.read`，`readFileSync` + 同一 schema 校验），`KvTable.get` 的同步契约不变；`entries()` 只返回常驻记录，`keys()`/`size` 覆盖全部已知键。载入记录进入有界常驻集（`maxRetainedBytes` 默认 256 MiB，LRU，超预算即释放，介质保留每个值）。fork 的落盘收缩保留为启动后的增量后台任务：`compactionStartDelayMs`（默认 10 s）后启动，经 `KvTable.scan()` 用 `recordReader.readAsync`（`fs.promises`）无驻留地流式读取整份语料，每 `compactionBatchSize`（默认 16）条让出事件循环；按 checkpoint 最高 seq 保留最新的完整记录直到预算，其余记录改写为只含身份与 `title`、`sessionListMetadata` 两行的轻量记录，两行皆无时删除。过程期间被缓存写入的记录在 `put()` 入队前登记到 `writtenDuringCompaction` 并整轮跳过，因此新检查点绝不会被更旧切点覆盖；维护写入失败或域关闭结束本轮，下次启动重试。轻量记录刻意不完整：`cachedSnapshot` 只服务其提示行，父 Session follow 仍从有界窗口打开并省略投影块，直到统计或 Context 界面的显式请求取得精确切点；保留记录的完整块与 `readWindow` 门槛不变。`fork-plugins/dsh-context` 的 timeline row sweep 随之改为遍历 `keys()` 后用 `get()` 按需读，并每 50 ms 让出事件循环。缓存始终是提示而非事实来源，丢弃折叠行只增加冷重放的 tail，不改变身份或值。`session-query` 的 live 原始 event 读取只取 `snapshotEvents(start,end)` 的有界窗口并快照该窗口，不再为读一条事件深拷贝完整日志；`read` 工具的 UI `meta.lines` 另有 `readMaxMetaBytes`（默认 8 KiB），超预算只省略可选 meta，模型文本不变。`RuntimeContextProjection` 用倒序 `eventAt` 扫描，不再物化完整事件数组。

**Preservation rule.** 保留按需同步读（打开只枚举键索引，记录在需要时读取并在文件边界逐条 zod 校验，`cachedSnapshot` 等同步面不得改成 Promise）、`maxRetainedBytes` 对常驻集与介质两侧的约束、完整记录保留每一行、超预算记录只保留 `title` 与 `sessionListMetadata` 列表提示行（不得再保留其他折叠状态），以及 live raw-event 的有界读取。落盘收缩必须是启动后的增量后台任务（异步读取、按 `compactionBatchSize` 让出事件循环、跳过并发写入的记录），不得改回打开时全量装载或启动时全量同步扫描；这些优化只能让缓存/展示提示退化，不能改变 durable 值、Session 格式或模型内容。上游合并若替换 projection cache 或 session-query 读取路径，必须重新证明启动不读整份语料、历史记录不会无界驻留、单事件读取不会深拷贝完整日志、且列表行即使从未打开仍能显示标题与最近活动。

**Focused verification.** `node_modules/.bin/vitest run packages/storage/storage-domain packages/storage/storage-json packages/session/session-projection-cache`（触及 `src` 文件 100% 覆盖率；含「打开不读记录」「收缩不阻塞读」「并发写不被覆盖」的负向用例）。合成语料 39,057 条 / 2.25 GB 上，打开从 30.4 s 降到 32 ms，打开后 RSS 从 4.06 GB 降到 107 MB，首个 137 行列表的提示读取约 170 ms，2,000 次冷读约 2.1 s（约 1 ms/条）。`fork-plugins/dsh-context` 的时间线 sweep 改为 `keys()`+`get()` 按需读、50 ms 切片，并在整轮完成后写入版本标记，见插件 `FORK_MAINTENANCE.md` 的 “Timeline row sweep”。

#### Idle Web Agent eviction

`packages/api/session-controller/src/agent.ts`、`index.ts`、`history.ts` 和 `commands.ts` 让 Session Controller 持有其 create/resume/fork 的 `AgentHandle`。默认 `idleSessionRetentionMs=60000`（1 分钟，可显式覆盖）；只有 durable、idle、无 pending inbox、无 live child、无 running/stopping job 的 owned Agent 才进入计时。history follower 仅在开场帧交付期间暂时阻止计时，不再使已打开的空闲 Session 永久驻留。

到期路径先 `sessions.flush()`，再验证 persistence snapshot，最后只 dispose Controller 自己持有的 handle；Session list row 与磁盘日志保留，下次操作 cold resume。无 persistence 时不淘汰，配置 `0` 可禁用。它是 residency 回收，不是 Agent 并发限制。

上游替代必须保持 opening-only follower pin、child/inbox/job exclusions、flush、持久化证明、list row 保留和 cold resume；简单 LRU 或无证明的 timer dispose 不等价。

#### History follow opening ownership

`packages/api/session-controller/src/history.ts` 的 follow 首帧先对非 live 普通父 Session 尝试 `sessionQuery.readWindow` 的尾部窗口：窗口提供所需页面、header、cursor，以及可用的完整 projection checkpoint。检查点完整（所有 `wireKeys()` 存在且 `asOfSeq <= window.cursor`）时随帧附加该块；检查点缺失或不完整时仍从窗口打开并省略投影块，客户端保持非精确 readiness，直到统计或 Context 界面的显式请求触发一次精确 `session/projections` 读取。窗口不可用、subagent 地址、小于 2 MiB 的已存储来源、seeded 或历史代际、malformed/无法覆盖的窗口、live 与 gap-repair 路径仍回退完整历史观察。尾部窗口路径不物化完整历史，也不产生 prepared promotion；窗口打开不保留 promotion，后续 prompt/resume 走普通冷 Session 恢复路径。完整观察仍只在 generator 长期等待事件前持有，prepared Session 的独立 promotion 租约只保留到首帧交付并转交后台激活，取消或同步激活失败会释放该租约。首帧交付后 follower 放开 Agent residency pin，仍监听 `session/event`、`session/created` 与可选的 Assistant frame，因此空闲 Agent 淘汰及之后冷恢复不会截断历史流。`page` 的 `throughSeq === -1` 空尾页也先走一次单事件窗口校验；`beforeSeq` 旧页在索引可用时走窗口，否则回退完整读取。

0.2.3-alpha.2 的 Client 旧页消费归上游的 deferred 分页状态机（`OlderHistoryRequest`、`prepareOlder`、`consumeOlder`、`bufferOlder`，`packages/api/session-controller/src/client/sessions/session.ts`）：`loadOlder(options.deferConsumption)` 只准备一页，`consumeOlder()` 才提交，pending 期间的 `prepend` 改走 `bufferOlder`。fork 的 opening projections（`requestExactProjections`、缺席与精确块、`projectionAvailability`、只从 `exact` cut 播种）与该状态机并存，两者不得互相替代或共用消费状态。

上游替代必须验证首帧 cut、帧 ordinal、后续事件连续性、开场取消和 promotion 失败的单次释放；把 `using` 观察留在 async generator 的长期循环中会重新持有整份历史。窗口路径必须保留检查点的附加条件（所有 `wireKeys()` 存在且 `asOfSeq <= window.cursor`）、检查点缺失/不完整时的块省略与客户端非精确 readiness、由显式统计/Context 请求触发的 single-flight 精确读取、窗口/完整读取回退（subagent、小于 2 MiB、seeded/历史、malformed/无法覆盖窗口、live、gap-repair），以及 interrupted final turn 的 balance；不得用残缺 projection block 或空块清空客户端值，也不得让窗口打开保留 prepared promotion。客户端旧页消费保留上游的 deferred prepare/consume/buffer 语义，fork 只保留 opening 投影与显式精确读取。

#### Reference-owned Client Sessions

Alpha.2 的 `packages/api/session-controller/src/client/sessions/service.ts` 通过带 source 标签的 `retain()` 管理 Client Session generation。工作区 `mainView` reference 拥有当前选中会话；最后一个 reference 释放时，Controller 会先撤回 binding 与 Agent-scoped Context，再异步释放 Session 与 detailed-history stream。目录元数据和 per-Session projection store 位于 instance 之外，替代 generation 可以安全复用这些投影值。

同 id generation 替换、opening cancellation 与延迟 teardown 均有 identity guard；旧 cleanup 无法撤回新 binding。该官方模型同时释放 off-stage window、scoped feature state 和 Host follower，因此 fork 不再恢复 `suspendHistory()` 或保留无 Consumer 的 Session instance。

#### Terminal jobs retention

`packages/jobs/jobs-local` 新增可选 `terminalJobRetentionMs` 与 `maxRetainedTerminalJobsPerOwner`。包默认省略两项以保持上游行为；shipped base profile 配置为一小时 TTL 和每个 exact owner 100 条 terminal target。

Count pruning 只删除模型已通过 `job_output` 读取的最旧 completed/killed/failed records；仅等待状态或列出任务不算读取，unreported 记录保留到 TTL 或 teardown，running/stopping 永不参与。`src/retention.ts` 用 exact-owner bucket、只含 id/时间的轻量最小堆、一个 `unref()` 到期 timer 和一个合并的延期裁剪 timer，避免每次全表 scan/sort；刚结算的 id 不在其结算信号内被数量裁剪，空索引会清理 timer。

共享的到期与延期裁剪 timer 必须在不携带 Agent initiator 的异步上下文中创建和续建。`LocalJobRegistry` 在初始化时通过 `agents.withoutInitiator()` 捕获调度上下文，避免首个结算任务的已销毁 Agent 随共享 timer 长期驻留，也避免 teardown 期间再次开启 initiator scope。保留 `jobs.spec.ts` 对实际 Node Timeout 上下文、owner 删除后的续建、零目标延期裁剪的回归；2026-09-27 事故快照和隔离复现均确认旧路径可在 owner 条目删除后继续持有其 Session。

官方 `maxConcurrentJobsPerOwner=10` 管理 live jobs，`maxActiveSubagents=8` 管理 continuable child activation；两者都独立于 terminal Job 留存。上游替代必须有 terminal TTL/count、unreported protection、active exclusion 和有界维护算法。

#### Skill watcher initiator isolation

`packages/skill/skill-filesystem` 的 `SkillWatchManager` 在构造时通过 `agents.withoutInitiator()` 捕获不带 Agent initiator 的异步上下文（没有 `agents` 服务时使用构造时快照），并在该上下文中创建 chokidar 根监听和 `watchFile` 祖先轮询，重建监听同样经过这两处。Node 原生监听句柄持有创建时的 AsyncContextFrame；旧路径让首个触发技能发现的 Agent 连同整份 Session 日志随共享监听器驻留，每个被监听的根最多钉住一个已销毁 Agent。

隔离 Web 复现（shipped 组合、4 个 root、2 轮、1,500 事件种子）中，修复前两次各残留 1 个 Agent 及其 Session，持有链为 Global handles → AsyncContextFrame → ReactLoopAgent；修复后两次均为 0。加入冷恢复子 Agent 的 `send_message`、`session_send_message` 与 `workflow` 后，在隔离监听器的条件下 140 个 Agent 全部回收，没有发现其他留存路径。真实实例 2026-09-30 至 10-01 的 37 小时记录中，已销毁仍存活 Agent 从 7 个增至 48 个，其事件从 11.7 万条增至 152 万条，JS 堆从约 4 GiB 增至 14 GiB；这些留存与本修复的对应程度须用修复后 `memory-ownership.ndjson` 的 `agentsDisposedRetainedOver60s` 复核。回归为 `skill-filesystem-watcher.spec.ts` 的 `opens shared watchers outside the Agent whose discovery requested them`。合并上游时保留监听器创建与重建的中性上下文，以及包对 `@deepseek-ai/dsh-agent` 的 peer/dev 依赖。

#### Agent initiator weak reference

`packages/core/agent` 的 `AgentRegistry.initiators` 在 `AsyncLocalStorage` 中保存 `WeakRef<Agent>`，`currentInitiator()` 读取时解引用；live Agent 仍由注册表强持有，所以运行期间的归属不变，只有已被注册表移除且无其他引用的 Agent 才会读成 `undefined`。Node 24 的每个原生句柄（socket、Timeout、FSEvent）都持有创建时的 AsyncContextFrame，此 ALS 是该 frame 到 Agent 的唯一强边；按句柄逐一改用中性上下文（如上面的 jobs 与 skill watcher）无法覆盖依赖内部创建的句柄。

2026-10-03 只读检查运行约 24 小时的实例：149 个指向本机代理端口的 Undici CONNECT 隧道 socket 停在 CLOSE_WAIT 且从未销毁，其出现时段与长期留存 Agent 从 3 个升至 14 个相符；Undici 的进程级 `fastNowTimeout` 也会续用首个请求的上下文。隧道未关闭的根因尚未定位，本补丁只切断 Agent 留存，不回收 socket 本身。隔离 lifetime 压测加 `DSH_LIFETIME_LEAK_HANDLES=1`（每次模型调用开一个永不关闭的 timer，4 root × 2 轮、3 子 Agent）中，旧实现残留 24 个 Agent 与 24 个 Session，持有链为 Timeout → AsyncContextFrame → ReactLoopAgent；弱引用后为 0。回归为 `agent-initiator.spec.ts` 的 `lets an Agent be collected while a handle opened under it stays active`，旧实现失败。合并上游时保留 ALS 中的弱引用和注册表对 live Agent 的强持有；上游若改为在 ALS 中保存其他持有 Agent 的对象，也须保持弱引用。

#### Read window line detachment

`packages/fs/tool-fs/src/read-render.ts` 的 `buildWindow` 用 `structuredClone` 复制每条保留的窗口行。V8 子串与父串共享存储，旧路径中 `read` 结果的 `meta.lines` 随 live Session 事件常驻，返回的少量行会钉住整份解码后的文件文本；`snapshotJsonValue` 不复制字符串，因此结果快照不会切断这条引用。模型可见文本、展示元数据和会话日志不变。

运行 28.6 小时的真实实例（37 个 live Session、141 万事件、堆 9.2 GiB）退出前的存活分配采样中，`fs-local` `readWholeText` 解码的文本仍存活约 968 MiB，占堆 10.3%。回归为 `read-render.spec.ts` 的 `keeps returned lines without retaining the decoded file they came from`；旧实现在 20 份约 4 MB 文本各取 20 行后留存约 77 MiB 并失败。合并上游时保留窗口行与输入 chunk 的存储分离；复制方式须逐字保留孤立代理项，`Buffer` UTF-8 往返不等价。

### Per-record storage load concurrency

`packages/storage/storage-json/src/per-record-unit.ts` 的 `loadTableRecords` 以 `RECORD_LOAD_CONCURRENCY`（64）为上限读取记录文档。上游的并发加载对整张表无界 `Promise.all`；真实 `session_projcache` 约 1 万条记录时，Windows 进程在约 8192 个描述符处 EMFILE，同期启动的 `connection` 打开 `.credentials.yaml.lock` 失败，Web 启动中止。Windows 上 `wx` 创建在描述符分配失败前已落盘，会留下 0 字节孤儿锁；`withFileLock` 不回收孤儿锁，确认无 DSH 进程后由操作者删除。被 EMFILE 打断的记录按 per-record 契约读作缺失，只退化为从日志重折叠。回归为 `per-record-load-concurrency.spec.ts`；旧实现同时打开全部 300 个文档并失败。合并上游时保留有界读取，除非上游已以等价方式限制并发。

### Client rendering and connection state

#### Projection update work

`ui-subagent` 的关闭目录触发器只订阅所属 root 的目录与直接子项运行状态；完整树的订阅、映射和展开状态由打开时才挂载的菜单持有（`packages/client/ui-subagent/src/client/SubagentHeaderLineage.tsx` 与 `SubagentCatalog.tsx`）。保留关闭态数量、名称、运行状态的即时更新，以及悬停、固定展开、键盘、焦点恢复、逐级加载和导航。合并上游时不能把完整 `projectionsBySession`、`byId` 和 status Map 的订阅重新放回关闭态组件；相关状态变化与无关状态不触发重渲染都有真实 store 回归。

0.2.3-alpha.2 起 Session status 移到 `packages/client/ui-session-status`（`src/client/status.ts` 的 `UiSessionStatus`，`src/client/index.ts` 注入 `uiSession.sessionStatus` 并发布 `useSessionStatus` root hook）；`ui-session` 不再暴露 `sessionStatus`/`useSessionStatus`。`SessionStatusSnapshot` 与 `SessionStatus` 从 `@deepseek-ai/dsh-client-ui-session-status/client` 导入；fork 的 `projectionAvailability`/`requestExactProjections` slot props 仍由 `ui-session` 提供（上游只提供 Session 对象方法）。

`SessionManager` 与 `ClientSessions` 复用未变的投影包装对象、目录行、成员数组和映射。旧序号、相同序号以及未改变任何数据的 baseline 不再触发全局目录刷新；首次出现的空 baseline 仍发布新成员。单个 Session 的键级投影仍在微任务内发布并立即可读；全局目录的投影刷新按[目录按帧合并](#catalog-frame-coalescing)发布。连接代际、冷缓存优先级和引用生命周期保持原语义，没有丢弃 Host 控制帧。后续增加可观察字段时，必须同时更新包装与等值比较。

`session-projection-cache` 的实时写入接管注册表已经深拷贝的 checkpoint，只继续执行无损 JSON 校验；冷恢复的状态可能与返回视图共享引用，因此仍执行分离复制。检查点仍在日志 flush 前截取，并在日志持久化后才写入缓存；创建、轮次结束、销毁以及 count/interval 写入时机不变。合并时保留这两条所有权路径的区分，以及等待 flush 期间修改实时状态、冷读取返回后修改输入、非法 JSON、写入失败和退出清理回归。若上游取消注册表 checkpoint 的深拷贝保证，实时缓存路径必须同步恢复复制。

2026-09-28 的合成对照中，256 个 Session、24 个更新源、96 次有效更新和 96 次重放，通知由 192 次降为 96 次，目录行与投影包装的引用变化均由 49,152 次降为 96 次，成员数组变化由 192 次降为 0；这些是确定性传播计数，不是浏览器帧率。真实构建产物的 checkpoint 诊断使用 18 个 Session、8 个投影、每投影 256 个嵌套条目，每组运行三个新 Node 进程：CPU 中位数由 421 ms 降到 265 ms，重新引入原实现为 375 ms；wall 中位数分别为 322、283、385 ms。所有样本写出的 18 份缓存文件内容摘要和总字节数完全相同。诊断包含真实 JSON 存储，但排除准备、验证和清理；GC 后内存为端点读数，不代表瞬时峰值。传播计数由 [sessions-service.client.spec.ts](packages/api/session-controller/tests/sessions-service.client.spec.ts) 的 `limits catalog invalidation to sessions with accepted control updates` 用例调用 [projection-update-work.perf.client.ts](packages/api/session-controller/tests/projection-update-work.perf.client.ts)；持久化诊断入口为 [checkpoint-write.perf.ts](packages/session/session-projection-cache/tests/checkpoint-write.perf.ts)。

#### Status and catalog derivation

`packages/client/ui-session-status/src/client/status.ts` 的 `UiSessionStatus` 在一次 list cut 内集中协调 running、成员与完成未读状态（`pendingInteractions` 由 `ui-session` 注入，完成/失败未读读 Host reading records），最多同步发布一次；`src/client/index.ts` 的 `reconcileStatus()` 在 list cut 内只更新 map、结束时发布一次。独立 Remote status 事件仍立即发布。没有状态变化的 projection-only 更新跳过状态 Map 重建。保留首次 baseline 前 idle 事件、未知子代理 running、主视图完成确认、人工交互优先级及卸载清理；fork 早先基于 `ui-session` controller 的「32 个 Session 同批变化 → 1 次状态通知」与「projection-only 刷新跳过状态」断言随 controller 消失，必须在 `ui-session-status/tests` 里按 `reconcileStatus` 重新编写，不能把未覆盖的删除当作已保留。上述是工作次数，不是整页耗时。

Session Manager 的行缓存同时核对当前 summary、投影值、有效 blank、展示标题兜底与 depth；Host 成员、顺序和 parent link 未变时复用 lineage 结果。Client 主目录行用 manager entry 弱键与当前 retainedBy 复用，子目录标签覆盖和保留子项仍随后处理，不能直接复用 previousById 中已覆盖的行。缓存只保留当前输入，删除行时修剪，WeakMap 不独立保活旧 entry；公共不可变映射仍是线性构造。

聚焦回归位于 `packages/client/ui-session-status/tests`（`reconcileStatus` 的单次发布、Remote status 立即发布、Host reading records、`projectionAvailability` 快照字段）与 `session-controller/tests/manager.client.spec.ts`、`sessions-service.client.spec.ts`；`ui-session/tests/ui-session.client.spec.ts` 不再覆盖 status。256 个合成 Session、24 个更新源、96 次有效更新的对照中，lineage 遍历从 96 次降为 0 次，未命名会话的工作区标题派生从 24,576 次降为 96 次；保留原有有效更新通知和引用变化计数。父节点到达/移除/补全、子目录标签撤销、retain/release 后无关更新、旧快照不变及重连低序号/空标题均有行为验证。

#### Bounded catalog and sidebar work

静态 Client library 保留 `process.env.NODE_ENV` 表达式，由最终 Web shell 决定开发或生产分支；不能让中间 tsdown 构建提前固化为开发模式。生产 `set()` 跳过额外 deep freeze，开发构建仍执行检查；Immer 的 `update()` 语义不变。`scripts/client-bundle-purity.spec.ts` 用真实两段构建固定两种行为，旧 preset 会在该负对照失败。

Workspace 手动排序使用按 id 索引的双向节点和显式后序栈放置新 fork，放置阶段为 O(N)，前置的 recency 排序仍为 O(N log N)。保留 saved 相对顺序、pin/archive 分区、父子与兄弟顺序、缺失或成环 parent 和深链；完整 Ungrouped 顺序使用线性检查。当前 main Session 按 `byId` identity 计算一次并传给目录、flat/search 和行高亮；不能把 `mainView` 引用与 panel 高亮合并，也不能删除非当前显示模式仍需维护的 `activeSessionOrders`。回归位于 `ui-workspace/tests/tree.client.spec.ts` 和 `workspace-browser.client.spec.tsx`。构建产物的 1k/4k 合成对照中，三个新 Node 进程的 wall 中位数分别由 1.229/17.392 ms 降到 0.793/3.060 ms，顺序摘要相同；这是排序组件测量，不是整页帧率。

Session Controller 的 `listProjectionExcludeKeys` 默认 `[]`，保持上游和未知插件的完整提示值；fork 的 `perf.patch.yml`、`portable-profile.patch.yml` 与 `fork-runtime/web/cordis.patch.yml` 只排除已确认目录消费面不读取的详情键（键表与证据见 [Windows Web startup path and startup cost](#windows-web-startup-path-and-startup-cost)）。0.2.2-rc.1 之后选择面改为「先取 `sessionProjections.summaryKeys()`，再从这个集合里去掉 `listProjectionExcludeKeys`」：live Session 用 `snapshot(session, keys)`，cold Session 用 `cachedSnapshot(header, keys, excluded)`（checkpoint cache 在 state 校验与 wire view 前应用排除），水位仅计实际服务的行；因此 `contextPressure`/`contextBreakdown` 这类上游已标 `wire.summary: false` 的键不再需要、也不能通过该配置重新加入。完整 follow、显式 projection、restore/hydrate 与持久行不受影响。`sessionListMetadata` 由 `sessionQuery.getListMetadata(session)` 直接读取（`ApiSessionList` 不再注册该投影），仍是 blank/recency 计算的必需输入，配置加载时禁止排除；`title` 被排除时跳过 predecessor-title 回退，不得回退到 predecessor 标题。合并上游时重查 Context Overview、schedule、subagent discovery、usage 和第三方提示消费者；详情键若新增目录消费者，需要同步改其按需读取。`fork-runtime/setup-profile.mjs` 只管理 controller 的该字段，保留其它配置与 `!!js` 原文；对无法安全定点更新的 flow/alias/重复配置报错并保持文件不动。

`sessionStats` 与 `contextPressure` 用弱状态键保留仅含标量的公开视图，私有计时/表面记账变化仍完整折叠；值不变时复用 raw view，避免无效全局帧。WeakMap value 不得反向持有 state、Session、Agent 或事件。未读取 cell 的首次已知值仍发布，随后仅私有变化才静默；registry 的双槽比较、日志水位及持久格式不变。`subagentTiming` 对同一记录时间的普通活跃事件复用状态，descriptor/turn 边界仍完整处理。fork 的 `sessionStats` 另保存最近可测量轮次的 `lastTurnSpeedTurn/lastTurnSpeedDecodeMs/lastTurnSpeedDecodeTokens`（`stateVersion: 2`，旧 checkpoint 重新折叠）；它们必须在分页/压缩后仍能直接给出“本轮输出速度”，并在新一轮流式输出尚无消息时保留上一轮，客户端只在无投影时回退窗口节点。

control carrier 已开始恢复且仍等待 baseline 时，新的 Host generation ready 复用该 opening；若 baseline 已先到或旧流仍健康，则继续 restart，确保清水位后有新 baseline。保留 delayed initial ready、两种 baseline/ready 顺序、terminal failure 和 dispose 回归；旧代码在 pending-recovery 负对照中开三条流，候选仅开两条。

#### Catalog frame coalescing

`SessionManager.handleControlFrame()` 与每个投影存储的任意键回调通过 `Notifier.markFrameDirty()` 标记全局目录：同一动画帧内的实时控制帧只重建一次 manager 列表快照，也只运行一次 `ClientSessions.projectList()`。每条 WebSocket 消息都是独立任务，原微任务批处理在高并发下等于每收到一帧就遍历一次完整目录；150 个运行 Agent 的合成浏览器剖面中，`Notifier.publish` 约每秒 1,700 次，占主线程约 46%。

键级投影面（包括决定输入框提交状态的 `inbox`）、`recordMutation()` 的结构性列表变化以及无 `requestAnimationFrame` 的环境仍按微任务发布；结构性变化会同时发布已累积的投影。后台标签页暂停动画帧时，目录中的投影显示延后到下一次结构性变化或回到前台。合并上游时保留按帧目录与微任务键级通道的区分，不得把 `inbox` 或输入框相关通道改为按帧。回归为 `sessions-service.client.spec.ts` 的 `publishes consecutive live control frames as one catalog rebuild per animation frame`：旧实现对 8 个连续控制帧发布 8 次，候选只发布 1 次。

#### Tool detail lazy materialization

`packages/client/ui-tool` 沿用官方 `ToolRow` 输入延迟格式化接口，并让通用结果通过 `outputNode` 保持原始 block 引用，折叠时只检查是否有输出、错误时只取首行；展开后才压平整个输出。`toolRowModel.output` 的按需 getter 缓存专门工具行明确读取的文本；专门 card model 仍按需复制大型数组。

RC.1 已延迟 generic Tool input formatting；fork 只补回仍缺失的 output flatten 与大型 card array lazy materialization。聚焦验证为 `packages/client/ui-tool/tests/tool-row.client.spec.tsx`。

#### Connection recovery under load

Loopback 页面与声明 `ownsHost` 的载体不按浏览器外网 `offline` 状态中断连接或暂停重试；远程页面仍保留原离线抑制策略。真正的载体失败、手动重连和销毁继续走原 Connection 生命周期。重试告警保留本次失败及其 cause；WebSocket 关闭错误附带关闭码、原因和 clean 标志，恢复后的下一次重试不复用旧错误。

Session control reader 遇到终止性协议或业务错误后仍报告失败，并且不在当前健康 generation 内无限重试；新的 Connection generation 创建新 reader。恢复期间的列表标题使用仅供展示的旧字符串，既有投影值与序号仍清空。当前 control baseline（包括缺 title）、成功显式投影读取或成功完整列表会结束对应兜底；连续重连、列表失败、删除与销毁有独立回归，不能把旧显示重新写成权威投影。

Gateway 每个 socket 只保留一枚待确认 Ping。未完成写入时，`bufferedAmount` 的实际下降重置连续停滞计数；写入完成后才开始等待 Pong。连续两个检查周期既无写入进展、或已发送 Ping 连续两个周期无 Pong，仍终止该 socket；Pong、关闭或旧写回调不能影响后续 probe。终止前保留 I/O poll 机会。合并上游时保留慢速排空与完全停滞的区分，不得通过无限等待或单纯加长超时替代。

0.2.3-alpha.2 起 WebSocket 升级准入由上游 `webServer.registerUpgrade({ auth: 'required' })` 与 webserver 传给路由的 admitted peer 拥有，连接插件管理 peer 生命周期；fork 的 `admitConnection`/`releases` 簿记已删除。gateway 的有界出站队列（`streamOutboxBytes`，默认 1 MiB）由上游拥有，fork 只保留 `websocketCompressionThreshold`（默认 1024，`fork-runtime/web/perf.patch.yml` 覆盖为 0）与 `PING_CONTROL_FRAME_BYTES = 2` 的 carrier 写进展判定。

单个大 write 的部分 TCP 传输不一定让 `bufferedAmount` 下降，仍可能达到有界停滞期限；不能把该修复描述为覆盖所有慢网络。Host 仅在心跳终止时记录 phase、reason 与 bufferedBytes，Client 的关闭码和原因由对应重试告警保留。

聚焦验证为 `packages/client/connection/tests/client-apply.client.spec.ts`、`connection.client.spec.ts`、`packages/api/gateway/tests/stream-server.host.spec.ts`、`gateway.client.spec.ts`、`packages/api/session-controller/tests/manager.client.spec.ts`、`client-apply.client.spec.ts` 和 `apps/web/tests/connection-recovery.e2e.ts`。浏览器验证使用测试私有 Host、已录制的合成 Session、受控列表/基线屏障和页面内网络事件，不操作用户网络或运行实例。

#### Global backend-disconnect overlay

`packages/client/ui-settings-general/src/client/ConnectionOverlay.tsx` 复用官方 `ctx.connection.state`、`reconnect()` 和 `ConnectionIndicator`，在 `shell.overlay` 顶部居中显示 disconnected/connecting/recovered。Sidebar 收起时仍可见，健康初始状态不渲染，恢复绿态保留两秒。

该组件只控制 WebSocket reconnect，不启动 Host。上游只有提供全局、sidebar-independent、actionable 状态且不引入 silent Host restart 时，才能替代它。

### Declared model-menu row slot

`packages/client/ui-conversation/src/client/contract/slots.ts` declares `conversation.input.model.row`, an additive list child of the single-owner `conversation.input.model` seat, publishing `ModelMenuRowOwnerProps` (`activeRow`, `openRow`, `back`, `closeMenu`) to every occupant; `packages/client/ui-model-selection` declares that child in the seat registration's `children` and renders it through `renderSlot('conversation.input.model.row', rowOwner)` after the seat's own model and effort cells in the root pane. A row's activating cell carries `data-model-menu-row="<its row key>"`; activating it hides the seat's own cells, keeps the row mounted, and shows that row's pane in the same card, which the seat treats as one of its own panes for `↑`/`↓`, `Escape`, `Tab`, and `Shift+Tab` and leaves by returning the keyboard to the marked cell. A row set with no contributor leaves the two cells unchanged. The subscriptions plugin's one Speed control is a row registered into that child, so the model, its reasoning level and its speed are chosen in one menu; a plugin cannot add a row to another plugin's menu without a declared slot, and the plugin registers no composer control into `conversation.input.right` (its row semantics are [the plugin's record](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md)).

**Preservation rule.** An upstream import of `ui-conversation`'s contract or `ui-model-selection` must keep all four parts — the slot declaration with its owner face, the `children` entry on the seat registration, the `renderSlot` call with the owner props in the root pane, and the `data-model-menu-row` marker on a row's activating cell — and `conversation.input.model` must stay single-owner. Each part fails differently when dropped: without the declaration the child names no slot, without the `children` entry contributors have no seat to register into, without the render call the registered rows never reach the menu, and without the marker the keyboard has no cell to land on when a contributed pane is left. Folding the rows into the seat's own registration, or rendering them from a drilled pane, breaks the same contract.

**Focused verification.** `npx vitest run packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts` covers the seat's `children` declaration; `npx vitest run packages/client/ui-model-selection/tests/model-select.client.spec.tsx` covers the contributed row's place in the root pane and its drill-in pane navigation; `npx pnpm run gen-client-catalog --check` fails when the committed slot catalog is stale against the contract, and fails closed on a `children` entry that no `SlotMap` merge types.

### Model catalog refresh coalescing

`packages/client/ui-model-selection/src/client/catalog.ts` keeps the last complete catalog of the current Host generation published across a same-generation reload, so the composer model menu and the `/model` popup answer from it instead of waiting out a provider discovery the reload already started. Reloads never overlap: an invalidation arriving during one registers a single trailing reload that serves the newest generation, only the current generation publishes, and `resetGeneration()` still clears the superseded value first so no response from the previous Host reaches a reader. The retained catalog is published as `refreshing`, which keeps `ModelDirectory.syncInputs` waiting for its replacement instead of pairing it with a newer projection. An explicit `ModelDirectory.load()` loops until the published route names the live projection: a selection change therefore still waits for the catalog, a failed replacement is retried, and a read that cannot catch up rejects rather than handing the subscriptions Speed control's durable tier target the route the session left — only an unchanged route answers at once. The loop re-checks the directory's own lifecycle after every suspension (the shared catalog outlives the per-session directory), so a read whose session scope goes while it waits fails instead of re-checking a route a disposed directory can never publish. `ModelDirectoryResolver`'s constructor effect owns the catalog's teardown: `dispose()` bumps the generation, drops the queued trailing reload, rejects later reads, and starts nothing afterwards, so a read settling after the fiber goes publishes nothing and launches no follow-up.

**Preservation rule.** Keep the retained value readable during a same-generation reload, the one-current-plus-one-trailing bound, newest-invalidation-wins, the reset clearing with its abandoned old-generation response, the explicit read's catch-up loop (lifecycle check after every suspension, retry on failure, reject rather than serve the replaced route), the catalog disposal owned by the resolver's effect, and the error/retry posture (a failed reload keeps the retained value and publishes `error`; the next explicit read starts a new one). Restoring an unconditional reload per forwarded `llm/adapters-updated` or `settings/document-updated` event reintroduces concurrent full-catalog rebuilds on every such event; returning a stale route from an explicit read reintroduces durable writes to the model the session just left; dropping the lifecycle check turns a disposed session's pending read into a loop that never suspends.

**Focused verification.** `npx vitest run packages/client/ui-model-selection` covers the catalog, the seat and the popup behavior; the deferred cases in `tests/catalog.client.spec.ts` and `tests/browser-plugin.client.spec.ts` fail on the pre-change implementation (a warm reader blocks on the held reload, three invalidations issue four reads instead of two, an explicit read hands back the replaced route, a failed replacement is never retried, a disposal still starts a follow-up read, and a session scope disposed during a pending read re-enters without suspending). These are deterministic work counts, not browser timings.

### Isolated integrated validation

`DSH_PERF_CAPTURE=1` 为合成 Web 续接场景保存同时段的 Node/浏览器 CPU profile、Chrome timeline 和源码映射（`tmp/runtime-profiles/`）。测量脚本预先定位控件并只检查尾部消息，避免全页可访问性查询污染剖面；普通无剖面基准与剖面归因结果分开。未来替换诊断时保留两侧录制、源码定位和对测试观察开销的检查，不能以单个 API 响应耗时代替卡顿归因。

保留 `apps/web/stress-tests/subagent-reconnect.stress.ts` 的八个真实 continuable child + paced stream + WebSocket 重连组合断言：完整持久化输出、每个孩子恰好一次 start/end、最终释放、父会话标题及未发送草稿保留。该场景报告真实键盘输入与恢复耗时，但不以测试 Host RSS 宣称产品内存稳定；独立临时目录和随机端口不接触用户数据。长历史手动诊断 `apps/web/tests/complex-history.perf.ts` 使用当前 V4 system head、当前五行侧栏预览和 Trajectory 逻辑行数，工具轮次按 Windows `pwsh` / POSIX `bash` 调用并验证真实输出，禁止用旧界面文案或跳过工具错误代替负载。

`apps/web/stress-tests/workload.ts` 是多 Agent 压测共享的合成模型，其工具比例按真实部署的只读聚合计数校准；`agent-lifetime.stress.ts` 检查已销毁 Agent/Session 能否回收，`multi-agent-typing.stress.ts` 在数十至上百个运行 Agent 下检查输入框丢字、插入位置和只读窗口，`session-switch.stress.ts` 测量空闲与数十个运行 Agent 下经侧栏切换到冷、热长 Session 的显示耗时和 Host 事件循环阻塞。lifetime 的卸载等待窗口覆盖 `jobs` 长任务，因为有运行中后台任务的 Agent 按设计不卸载；switch 按真实日志约每帧两个事件写入种子，并先让目标经历一次驱逐以生成投影检查点。三者都使用测试私有 DSH_HOME 和随机端口，以 `pnpm exec vitest run --config vitest.web-stress.config.ts <file>` 运行，`DSH_STRESS_*` 与 `DSH_LIFETIME_*` 旋钮以各文件头为准，其中 `DSH_LIFETIME_LEAK_HANDLES=1` 模拟比请求活得更久的传输句柄。lifetime 发现残留时在 `tmp/agent-lifetime/` 写出堆快照，并用 `fork-runtime/diagnostics/retainers.mjs` 输出最短强引用链；typing 的 `stall` 与 `reconnect` 模式在页面内包装 WebSocket，以模拟 Host 卡顿后的积压与断线，并让积压帧逐条作为独立任务派发。Playwright 的 WebSocket 路由与测试 Host 同进程，会拖慢 Host 并制造假超时，因此不得用它替代页面内注入。`launchWebScaffold()` 只在 replay 对比时记录 `session/created`，以免 scaffold 本身成为留存者。快照可能包含路径，留在本机，禁止提交。

### 0.2.1-rc.2 落地记录

2026-10-18：主检出 `C:\Project\deepseek-harness` 从集成分支 tip 快进到 0.2.1-rc.2，随后 `build.cmd` 重建并以 `run.cmd` 重启 Host；当前 Host 为 0.2.1-rc.2，Web GUI 在 3080。回滚锚点记录在 profile 清单备份 `C:\Project\dsh-validation\landing\profile-backup` 中。

四个插件与 workspace 的 `@deepseek-ai/dsh-llm-cc-pool` 在这一代改为 **profile `link:`** —— `@nanmicoder/dsh-agent-teams`、`dsh-context`、`dsh-plugin-subscriptions` 与 `@ryanzhou416/dsh-plugin-aether-shell` 都由 `build.cmd` 从源码构建到被忽略的 `.build/fork-plugins/<id>`（AgentTeams 与 Context 的工作副本在 `.build/fork-plugins/work/<id>/`），再由脚本 link 进 profile；`llm-cc-pool` 从根构建产物复制到 `.build/fork-plugins/llm-cc-pool` 并作为 provider bundle 链接。打包成 tgz 再装进 profile 这条路走不通：subscriptions 依赖本地 `file:../claude-code-wire-compat` 源码包，另有 6 个 `@oven/bun-*` 可选依赖会在安装时拉取大包。staged 构建把 wire 与 undici 内联并删除可选依赖，因此 profile 只看到本地包。link 方式已由隔离 profile 冒烟与真实 profile 启动共同验证。

**Preservation rule.** 这一代的 profile 不装 fork 插件的 tgz；升级时重新运行 `build.cmd`（或手动运行 `scripts/fork-plugins-build.ts`）重新 staging 与 link，`link:` 只指向 `.build/fork-plugins/<id>`，不要回退到 `fork-plugins/releases/` 下的旧制品（那是 0.1.7 一代，会被 0.2.1 的兼容性检查拒绝）。插件源码改动在 Host 重启后生效，不需要重新打包。

旧的 0.1.7 一代插件 tgz 与 sha256 已移到 `fork-plugins/releases/archive/`（含说明 `README.txt`），只作历史；它们不会被任何 profile 安装，也不得用 `pnpm add` 回装。`@tormentalabs/claude-code-wire-compat` 的源码已迁入 `fork-plugins/claude-code-wire-compat`：subscriptions 通过本地 `file:` 依赖引用它，`scripts/fork-plugins-build.ts` 在打 bundle 前用仓库 TypeScript 现建其 `dist/` 并内联，不再读取 `releases/` 里的 tgz。兼容包当前源码为 `0.7.2-dsh16`；`tormentalabs-claude-code-wire-compat-0.7.2-dsh15.tgz` 仍留在 `fork-plugins/releases/` 仅作上一代构建的历史证据，不是任何构建输入。

**Focused verification.** 落地后确认：`node --import tsx/esm apps/cli/src/bin.ts --version` 输出 `0.2.1-rc.2`；`restart-*.log` 结尾 `RESTART OK` 且 `no plugin compatibility warnings`；带 token 的 `GET /` 返回 200；页面模块表含 `dsh-agent-teams`、`dsh-context` 与 `subscriptions` 条目，`aether-shell` 为纯 Host 插件因此无客户端条目。隔离冒烟可用独立 `DSH_HOME` 与随机端口复现（本次 3083）。

### 0.2.2-rc.1 落地记录

2026-11-07：集成分支 `merge/dsh-v0.2.2-rc.1` 把上游 `dsh-v0.2.2-rc.1` 合入 fork。本节只登记这次合并改变的结构性前提；具体行为约束仍由上面的分节拥有，本节不重复。

**Projection registry。** 上游把注册改成 `await sessionProjections.register(...)` 返回 `ProjectionHandle`；released 单元（`refs === 0`）保留在注册表里供 checkpoint 重建，因此 fork 的 `wireKeys()` 必须跳过 `refs === 0` 的单元，否则一次完整 `snapshot` cut 会带上已卸载 key。读取面接收 `ProjectionKeySelection`（keys 数组或 `ReadonlySet`）；`stateOf` 与 `cachedSnapshot` 已标 `@deprecated`，只能用于展示兜底，不得用于任何行为决策（包括是否开窗口、是否 promotion、是否省略块）。history 路径随之移到 `packages/api/session-controller/src/history/controller.ts` 与 `src/web/controller.ts`。`stat`/`list` 的快照自带 `location`；`listHeaders` 故意不带 revision 与 location，索引 headers 的调用方不能为一次历史 revision 付全语料代价。

**userInput 投影归 `core/agent`。** 服务方法 `ctx.agents.userInputOf(session)` 由 `AgentRegistry` 注册 `userInput` 投影提供；fork 早先独立的 model-selection-projection 包退役，模型选择改由 `core/agent` 的 `AgentModel` 拥有（`lastUsed` + `pending` 两态），`setModel` 只把“请求的 selection”写入 `pending`，真正生效以记入日志的请求为准。inbox 读取走 retained reader；取消时用 `isRegistered`（注册已回卷即等价于该单元不在 `wireKeys` 中）决定是执行 durable clear 还是只停驱动。

**Workspace 手动排序。** 上游 0.2.2-rc.1 的会话 fork 变更让普通 fork 不再记录 `parentSession`，fork 早先“把新 fork 排在源会话之前”的放置逻辑随上游移除；保留的手工顺序只有 saved/pin/archive 三类（saved 内相对顺序不变、pin 分区在前、archive 灰显原位），父子与兄弟顺序、缺失或成环 parent 与深链仍由树派生。**Preservation rule.** 合并上游时不要把 `parentSession` 记录或 fork 前置放置加回来；手工顺序的语义以 `packages/client/ui-workspace/src/client/tree.ts` 与 `ui-workspace/tests/tree.client.spec.ts` 为准。

**Profile 模板。** 上游让 `tool-subagent-control` 一并注册 `list_agents`，不再导出 `/list-agents` 子路径；模板中单独的 `tool-subagent-list-agents` 行已删除，留着会使所在预设失效、新会话无法创建。进程子代理行的 `dshHome: !!js ...` 表达式含 ` : `，必须整体加引号，否则 YAML 把它读成映射，`subagent-dsh-sdk` 拒绝该配置。种子脚本只在新建 profile 时复制模板，已有 profile 升级前须在 Host 停止后对 `profiles\web\cordis.patch.yml` 做同样两处修改。**Focused verification.** 以隔离 `DSH_HOME` 运行 `fork-plugins-build` 并启动 Web，日志无 `did not activate`，新建会话无 `agent-preset/invalid`。

**Fork 插件 cohort。** 三个源码构建插件随这次合并重定到 0.2.2-rc.1：subscriptions 0.9.4-dsh022rc1.1、AetherShell 0.1.0-dsh022rc1.1、AgentTeams 0.1.24-dsh022rc1.1（dsh-context 见其分节）。插件 devDependencies 的 Cordis 与 schemastery 必须和本检出 vendor 的版本一致（以 `vendor/cordis/package.json` 与 `vendor/schemastery/package.json` 为准；0.2.2-rc.1 时为 4.1.0 / 3.19.0，0.2.3-alpha.2 起为 4.2.0-alpha.1 / 3.20.0-alpha.1）：插件经 tsconfig paths 读取本检出的宿主类型，两份 Cordis 会产生两套 Context，声明合并互不相认。subscriptions 在插件内声明自己发出的 LlmRequestPurposeMap 键（compaction、session-title），并以 engines.dsh 声明兼容；其 pnpm-workspace.yaml 允许 esbuild 构建脚本。0.2.2 把模型工具批次交给独立执行器插件，插件自建的测试组合必须挂载 @deepseek-ai/dsh-tool-executor-native 并用批量 	ools.execute({ calls })。0.2.2 起模型选择由 Agent 持有：AgentTeams 成员路由只能经创建参数或 Agent.model.select() 改变，备用路由在下一步生效，不再在同一步重试；没有 Agent.model 的旧宿主分支保留原行为。**Preservation rule.** 不得为通过类型检查给插件单独加 Cordis 路径映射，不得恢复 Agent/request 改路由。**Focused verification.** 各插件目录的 typecheck、build 与测试（subscriptions 1944 项、AetherShell 424 项通过 10 项按解释器门控跳过、AgentTeams pnpm verify）；scripts/fork-plugins-build.spec.ts 确认 staged manifest 的 peer 等于 apps/cli 版本。

**UI 词典。** 上游在 0.2.2 新增了 `de`/`es`/`fr`/`ja`/`pt`/`ru` 等同级语言包；fork 新增的客户端键必须补齐到每一种随包语言，不能只补 `en`/`zh`。本次合并后 `pnpm run verify-client-ui-i18n` 通过（1290 个源码文件使用 locale-owned copy）。

**Focused verification.** 本轮整合跑过：`verify-translation-pairing`（1203 对全部一致）、`verify-config-catalog`、`verify-module-graph`、`verify-doc-graphs`、`verify-tool-catalog`、`verify-cordis-api`、`verify-cordis-inspect-catalog`、`verify-client-catalog`、`verify-persistence-catalog`、`verify-persistence-formats`、`verify-persistence-changes`（66 roots / 21 records）、`verify-cordis-config`（370 个配置）、`verify-no-unknown-casts`、`verify-client-ui-i18n`、`verify-archived-agent-notes`（2781 个冻结产物）。完整构建与测试属于下一阶段。

### 0.2.3-alpha.2 落地记录

2026-11-26：集成分支 `merge/dsh-v0.2.3-alpha.2` 把上游 `dsh-v0.2.3-alpha.2` 合入 fork `main`。本节只登记这次合并改变的结构性前提；具体行为约束仍由上面的分节拥有，本节不重复。

**Core registry 不再记录运行时归属。** `packages/core/agent` 移除了 `AgentRegistry.isOwnedBy` 与 `roots()`；`packages/api/session-controller/src/agent.ts` 的 `isSubagentChildOf` 改为读取子 Session header 的 `origin: 'subagent'` 与 `parentSession`，`hasApiSessionSubagentOwner` 同样只看 header。任何按注册表父子关系判定的代码必须改读 header，`roots()` 的调用点改用 `agents.list()` 过滤 `header.origin !== 'subagent'`。

**LLM 失败码与 API key。** `packages/llm/llm/src/index.ts` 的 `LlmError` 构造器只接受 `BuiltinLlmFailureCode`；provider 自定义失败码必须经 `LlmError.fromFailure(failure)` 重新抛出，不能再用任意字符串构造。API key 合法性的唯一定义移到 `packages/credentials/credentials/src/api-key.ts`（`normalizeApiKey`、`ApiKeyCheck`、`ApiKeyRejection`），各 provider 不再自带校验正则；诊断措辞仍由各自消费者组织。

**session-query 的入口分层。** `packages/session-query/session-query/src/types.ts`（`/types` 入口）只携带 client-safe 类型；宿主侧的 `SessionWindowRead` 定义在 `src/index.ts`，不得为了让 `/types` 导出而引入 `@deepseek-ai/dsh-session-persistence` 等宿主持久化类型。

**DeepSeek 账户包迁移。** 上游删除 `packages/credentials/deepseek-account` 与 `packages/credentials/deepseek-account-platform`，合并为 `packages/account/deepseek-account`；fork 的凭据停放行为迁到该包 `src/index.ts`，规则见 [DeepSeek account credential parking](#deepseek-account-credential-parking)。

**Subagent 激活参数扁平化。** `SubagentActivationSpec` 现为扁平结构（`provider`/`parent`/`prompt`/`agentOptions`/`maxDepth`/`outputSchema`/`delivery` 都在顶层），fork 的强制子代理模型重做在 `packages/subagent/subagent/src/index.ts` 的 `launchActivation(spec, applyOverride)`；`start`/`startContinuable` 已移除。上游删除了 `src/internal.ts`，fork 重建它以保留 AgentTeams 依赖的宿主适配器（`deliverSubagentPrompt`、`HostPromptDeliverer`、`queueHostSubagentPrompt`、`steerHostSubagentPrompt`、`startAgentTeamsMember`、`startHostAgentTeamsMember`）；AgentTeams 插件（`0.1.31-dsh023a2.1`）在宿主的树管理器上提交扁平 spec，并优先走 `startAgentTeamsMember` 入口，使全局子代理模型覆盖不改写成员路由；官方 npm 版 0.2.3-alpha.2 宿主没有这两个适配器，插件在其上挂载即明确失败。

**SessionPersistence 列表排除。** 新的 SQLite Segment 后端 `packages/session/session-persistence-sqlite/src/sqlite.ts` 必须实现 `SessionPersistenceListOptions.excludeSessionIds`（在解码存储 header 前排除）与 `excludeSubagentSessions`，并把被排除的 id 仍算作 stored；这是每个 `SessionPersistence` 提供方的通用义务，由 `packages/session/session-persistence/tests/contract.ts` 的 `listHeaders` 用例守护。

**客户端 bundle 压缩。** `packages/client/tsdown.client.ts` 采用上游的 `minify: { compress: false, mangle: false, codegen: { legalComments: 'inline' } }`：浏览器 worker 镜像只把 `yield*` 当作整条语句下沉，开启压缩会隐藏该写法；fork 只保留 inline legal comments 与 `postBanner`。

**编辑最后一条消息。** 上游 system-prompt admission 以追加一条 `The following replaces the earlier instructions from <section>.` 系统消息取代旧指令（`packages/core/system-prompt/src/admission.ts`）；fork 原先改写首个系统节点的 `SystemPromptProjection` 做法退役，旧 system 文本留在编辑后的请求中并被取代，而不是被删除。

**Node 引擎下限。** 根 `package.json` 的 `engines.node` 随上游提高到 `^24.22.3 || >=26.13.1`（安全修复）；运行时不强制，只约束安装/构建环境。

**Web bundle 依赖。** `packages/bundle/web-app/package.json` 必须声明 `@deepseek-ai/dsh-tool-session-message`；preset 行与 manifest 依赖缺一都会让新建会话报 `agent-preset/invalid`（本次合并丢过一次，冒烟测试发现后补回）。

**持久化历史记录。** 按合并流程第 9 步，`verify-persistence-changes` 的 `2026-09-28-user-message-revisions` 已用 `--update` 按 same-version 对 `2026-11-19-cua-input-notices` 刷新，涉及 `event:agent/inbox/spliced`、`event:developer/message`、`event:llm/request-record`、`event:session/title-llm-request` 与 `event:user/message`；没有 Session 格式版本变化。

**官方 Team 包与文档派生物。** 上游删除 `packages/experimental/agent-team*`，Team 工具面移到 `packages/team/agent-team` 与 `packages/team/tool-agent-team`（四个 `team_task_*` 工具，无 `spawn_teammate`）；`docs/capability-seams*` 由 `scripts/gen-doc-graphs.ts` 混合生成，`scripts/verify-no-unknown-casts.ts` 现在基于上游的 `scripts/baseline-inventory.ts`。

**Fork 插件 cohort 已重定到 0.2.3-alpha.2。** subscriptions `0.9.4-dsh023a2.1`、AetherShell `0.1.0-dsh023a2.1`、AgentTeams `0.1.31-dsh023a2.1`、dsh-context `0.87.2-dsh023a2.1`、dsh-relay 与 SimFlow relay `0.1.0-dsh023a2.1`：`@deepseek-ai/dsh-*` peer 与 `engines.dsh` 为 `0.2.3-alpha.2`，Cordis/schemastery devDependencies 对齐 vendor 的 `4.2.0-alpha.1`/`3.20.0-alpha.1`（两套版本会产生两套 Context）。各插件的适配细节归其分节所有。`scripts/fork-plugins-build.ts` 以真实数据副本完成整组 staging，副本启动后全部插件激活。

**Focused verification.** 合并后的 phase 2 记录覆盖 `packages/session*`、`packages/session-query*`、`packages/workspace/workspace`、`packages/llm*`、`packages/subagent*`、`packages/account/deepseek-account` 与 `packages/api/session-controller` 的 focused 套件，`tsc -p tsconfig.host.json` 与 `tsc -p tsconfig.client.json` 均为 0 错误；行文中的分节各自保留更窄的入口。只改本文时运行 `node_modules/.bin/tsx scripts/verify-md-links.ts` 与 `node_modules/.bin/tsx scripts/verify-concrete-terms.ts`。

### Merge record: `dsh-v0.2.3-alpha.3` (2026-12-05)

2026-12-05：集成分支 `integrate/upstream-dsh-v0.2.3-alpha.3` 把上游 `dsh-v0.2.3-alpha.3` 合入 fork。本节只登记相对 `0.2.3-alpha.2` 变化的结构性前提。

**React 19 与 UI 子路径拆分。** 上游把前端运行时升级至 React `19.3.1`，同时把 `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-ui-slots` 的源码迁至 `src/client/`（裸包根成为 Host 侧空 `apply` 入口，浏览器模块表仍以裸包名为键，并通过 `stripClientSuffix` 同时兼容 `/client` 后缀）。workspace 客户端包、`dsh-relay` 与 `dsh-plugin-subscriptions` 改用 `/client` 导入并对齐 React 19；`dsh-agent-teams` 与 `dsh-context` 为兼容旧版宿主保留裸模块名导入，并将 `react`/`react-dom` peer 放宽以接纳 React 19。`dsh-plugin-subscriptions` 的 jsdom 渲染测试在清理 `window` 前先排空 React 19 的 `setImmediate` passive-effect 队列。

**工具注册表重命名与 `ToolStep`。** 上游将 `@deepseek-ai/dsh-tool-executor-native` 与 `@deepseek-ai/dsh-tool-executor-ptc` 重命名为 `@deepseek-ai/dsh-tool-registry-native` 与 `@deepseek-ai/dsh-tool-registry-ptc`，并通过 `@deepseek-ai/dsh-tools/pipeline` 的 `ToolStep.capture(tools, agent)` 为每个模型步骤固定声明与 PTC SDK 渲染。workspace 回归、`dsh-plugin-aether-shell`、`dsh-plugin-subscriptions` 同步改用新包名；`dsh-agent-teams` 的兼容测试优先解析 `tool-registry-*`（保留旧名回退），并在 `systemPrompt.assemble` 时可选传入 `ToolStep.capture`。

**Fork 插件 cohort 重定到 `0.2.3-alpha.3`。** subscriptions `0.9.4-dsh023a3.1`、AetherShell `0.1.0-dsh023a3.1`、AgentTeams `0.1.31-dsh023a3.1`、dsh-context `0.87.2-dsh023a3.1`、dsh-relay 与 SimFlow relay `0.1.0-dsh023a3.1` 全部对齐宿主 `0.2.3-alpha.3`、vendor Cordis `4.2.0-alpha.2`、schemastery `3.20.0-alpha.2` 与 React `19.3.1`。`docs/config-catalog*`、`docs/persistence-catalog*`、`docs/persistence-schema.json`、`docs/capability-seams*`、`docs/event-producer-consumer*`、`docs/module-graph*` 与 Client/Host API catalog 已按 `0.2.3-alpha.3` 重新生成，Session 格式版本保持 4 不变。

### Merge record: `dsh-v0.3.0-rc.1` (2026-12-13)

2026-12-13：集成分支 `integrate/upstream-dsh-v0.3.0-rc.1` 把上游 `dsh-v0.3.0-rc.1` 合入 fork。本节只登记相对 `0.2.3-alpha.3` 变化的结构性前提与验证结果。

**Session 存储与数据层拆分。** 上游把 `Session` 实现类与 `SessionStore` 从 `@deepseek-ai/dsh-session` 拆入 `@deepseek-ai/dsh-session-store`，并引入 `@deepseek-ai/dsh-session-data` / `@deepseek-ai/dsh-session-data-persisted` 承担读写数据句柄、校验与持久化刷新（`SessionProjectionRegistry` 与 `SessionStore` 现均注入 `sessionData`）。fork 的大会话窗口恢复增量（`firstResidentSeq`、`resumeState()`、`Session.resumeWindowFloor`、`ReadonlySessionData` 的 `windowResume` / `windowCheckpointRows` / `onMaterializePrefix` 与 `PersistedSessionDataService` 窗口打开路径）已迁移至新包边界，并同步更新 `docs/subsystems/session*.md` 与 `docs/subsystems/session-projection*.md` 的 4 处 `type-equiv` 声明块。

**宿主/客户端接口对齐。** 上游在 `ProjectionSnapshot` 增加必需字段 `meta`，将 `session.modelCatalog` 替换为 `ctx.remote.models.catalog()`，把浏览器登录接入 Device Hub（`BrowserAuth.authenticateBrowser` 取代 `isAuthenticated`），并用 `SubagentProvider.continuable?: true` 取代 `prepareContinuable`。workspace 全部 fork 增量与 5 个 fork 独有包（`dsh-tool-session-message`、`dsh-client-ui-settings-cc-pool`、`dsh-unattended-mode`、`dsh-llm-cc-pool`、`dsh-llm-request-record`）已同步对齐并升至 `0.3.0-rc.1`；`scripts/gen-cordis-catalog.ts` 登记了 fork 新增的 3 个投影选项类型（`CachedSnapshotAsyncOptions`、`ProjectionEventChangeOptions`、`CheckpointReuseEntry`）。

**Fork 插件 cohort 重定到 `0.3.0-rc.1`。** subscriptions `0.9.4-dsh030rc1.1`（1979/1979 通过）、AetherShell `0.1.0-dsh030rc1.1`（typecheck / build / 双 built smoke 全绿；428/430 通过，仅 2 项受本 fork 主动禁用的 Windows ACL `workspace-write` 策略限制）、AgentTeams `0.1.31-dsh030rc1.1`（隔离副本 `pnpm verify` 736 PASS + 420 `node:test` 全过，`doctor.mjs` 单身份通过）、dsh-context `0.87.2-dsh030rc1.1`（122/122 文件 3368 通过 / 0 失败，`oxlint` 0 错）、dsh-relay `0.1.0-dsh030rc1.1`（16/16 文件 93/93 通过）与 SimFlow relay `0.1.0-dsh030rc1.1`（12/12 通过）全部对齐宿主 `0.3.0-rc.1`、vendor Cordis `4.2.0`、schemastery `3.20.0` 与 cosmokit `1.10.0`。根 `scripts/fork-plugins-build.spec.ts` 37/37 通过。

**隔离 `DSH_HOME` 实机验收与文档门禁。** 在独立隔离目录（`C:\Project\dsh-validation\rc1-20261213`，端口 `3091`）通过 `scripts/fork-plugins-build.ts` 完成全部 7 个插件/包的源码 staging 与 `link:` 安装；实机双轮启动 Web Host（`--version` 输出 `0.3.0-rc.1`，启动日志 0 个 `did not activate` / 兼容告警 / 未捕获异常）。HTTP 安全与功能探测确认：AgentTeams `/plugins/dsh-agent-teams/state` 匿名 `401`、恶意 `Origin`/`Host` `403`、已认证 `200`；DshRelay `/api/relay.status` 匿名 `401`、已认证 POST `200`；SimFlow Relay `/api/simflow/relay/status` GET `405`、无 token POST `401`。Playwright 无头 Chromium 实机确认 5 个客户端插件 bundle（`dsh-context`、`dsh-agent-teams`、`dsh-plugin-subscriptions`、`dsh-relay`、`ui-settings-cc-pool`）全部 HTTP 200 加载、0 个 `pageerror`；成功打开复制来的 47.73 MB（32 子智能体）与 9.18 MB 真实 V4 长会话及「上下文洞察」面板；关闭 Host 后页面呈现断线提示且端口停止监听（无静默自动重启）；重启 Host 后恢复正常；真实 `C:\Project\deepseek-harness-data\sessions` 6 个源文件 SHA256 逐一核对 0 差异。`pnpm exec tsx scripts/persistence-changes.ts --check`（69 roots / 42 records）、`pnpm run test:docs`（22/22）、`pnpm run doc-sync`（44/44）与 `pnpm run build` 均已重新生成并通过，Session 格式版本保持 4 不变。

**零字节 Zstandard 帧索引修复与端到端性能/控件实测。** 真实 202.95 MB 会话（117,145 帧 / 290,996 事件）在第 32,265 帧包含一个合法 0 字节 Zstandard 帧，原 `window-index.ts` / `window.ts` / `frame-table.ts` 对 `plaintext.length === 0` 一律拒建索引并回退全量解码（`>30 s`、RSS 飙至 3.9 GB）。现已改为将合法 0 字节事件帧记为 `events: 0`（仍严格拒绝非 `0x0A` 结尾或索引声明行数与实际不符的帧），并同步迁移 `apps/web/stress-tests/workload.ts` 的 `Session.create` 至 `Session.fromData(new ArraySessionData(...))`。修复后 202.95 MB 真实会话在 Chromium 端到端「加载更早」从 `>30 s` / 3.9 GB RSS 降至首页 2,090 ms（Host 侧冷建索引 1,603 ms / 热页 27 ms / 深历史 20 ms）、次页 439 ms、RSS 821–829 MB；304 真实会话列表展开 57–298 ms（0 Long Tasks）、全控件（Sidebar / Settings 8 分页 / 会话 4 页签 / 32 子智能体 / Composer 全部弹窗 0 裁切）与发送按钮状态机（点击发送 → `Sending` 33 ms → `Stop` 95–152 ms → 排队 70 ms → 停止回落空闲 187 ms → 流式完成回落空闲 30 ms）均无回归、0 `pageerror`。

### Snapshot corpus ownership

仓库级回放语料（`snapshots/**`，`pnpm run test:snapshot`）只在它声明的平台（macOS/Linux）上充当门禁。Windows 上工具面本来就不同 —— `bash-sandbox` 按 `process.platform === 'win32'` 关闭、`sandbox-windows-acl` 只在 Windows 注册 —— 所以 request header、工具 schema 和整条 transcript 的逐字节比对必然漂移。禁止在 Windows 上把语料"修绿"：提交 Windows 形状的期望值会让 Linux CI 全部变红。

2026-10-18 在本机跑全量得到 137 失败 / 45 通过 / 16 跳过（198 用例）；抽查的 `request header` 与 `session 0` 差异全部是上面两类平台项。唯一与合并相关、且与平台无关的遗留是 fork 自录场景 `background-job-wait-wake`：它的会话文件仍是 `session.v2.jsonl`，而当前只保留 v3 基线与 v4 当前格式。打包后的快照文件不是持久化层能直接读取的原始 generation log，官方 `migrate:sessions-to-v4` 会报 `corrupt_log`；正规修复是用同一个场景重新录制，这需要 `DEEPSEEK_API_KEY`。

**Preservation rule.** 语料结论以 Linux 运行为准；Windows 差异按平台解释，不修改期望值、不去改 fixture 迁就 Windows。该场景在重新录制前保持现状。Headless 比较上下文须把本次工作目录及其 JSON 转义写法作为精确别名交给归一化器，以稳定运行时上下文中的目录文本；只替换已知目录，保留相似目录名和无关反斜杠文本。[适配器回归](snapshots/session/headless.snapshot.ts)覆盖 Windows、POSIX 和带引号的 POSIX 目录，聚焦命令为 `node node_modules/vitest/vitest.mjs run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t 'normalizes JSON-quoted runtime cwd|claude-policy-unknown-keys'`。

**Focused verification.** 需要真实结论时在 Linux 上跑 `pnpm run test:snapshot`；重新录制用 `pnpm run test:snapshot:record -t background-job-wait-wake`（会调用真实模型）。fork 自己的插件套件（agent-teams / context / subscriptions）与仓库 build、typecheck、文档门禁不受此影响，仍按各自小节验证。

### Subagent catalog ordering

The conversation-header subagent menu sorts each sibling level by creation time descending, keeping catalog order for equal timestamps (`packages/client/ui-subagent/src/client/SubagentCatalog.tsx`, whose `deriveCatalogs` sorts entries newest-first). Preserve the original projection arrays and stable row positions during activity updates; `ui-subagent/tests/conversation-ui.client.spec.tsx` covers the display order and ties without mutating catalog membership.

### Background-only delegation

Shipped base and Web preset delegation tools set `enableRunInForeground: false`. The tool omits the scheduling parameter and foreground output variant, defaults one-shot providers to background Jobs, and rejects explicit `run_in_background: false` before model validation or child creation. Continuable children retain their durable ids, messages and settlement notices. Preserve execution-time rejection, cancellation and Job collection; prompt-only guidance is insufficient. Workflow and Ralph keep their separate orchestration policies.

The package default remains `true` for custom compositions. The optional [process-worker overlay](fork-runtime/web/subagent-process-background.patch.yml) changes the existing `subagent_process` row to a background Job. Apply runtime configuration only after the running Host has stopped; source changes do not update an already loaded tool. These changes do not modify Session formats or stored data.

Focused verification: `packages/subagent/tool-subagent/tests/tool-subagent.spec.ts`, model-selection tests, and the keyless `subagent-background-only` recorded-session scenario.

### Forced ordinary Subagent models

通用设置的 **Subagent 模型覆盖** 行与插件页共用 `subagent.modelOverride`。模型和推理强度选择即时保存，仅修改该字段并携带当前修订；不提交插件页的未保存草稿。保留“不覆盖”、模型默认强度、切换模型清除旧强度、只读与旧 Host 隐藏、失效模型标识保留和失败时维持已接受值。验证入口为 `ui-settings-subagent` 的组件与注册测试，以及 `apps/web/tests/plugin-config.e2e.ts` 的 General Settings 场景。

`subagent.modelOverride` 默认为 `false`；设置页 **插件 → Subagent → 强制模型覆盖** 可选择 provider、model、reasoning effort，和深度/容量一起按同一 namespace revision 保存。`SubagentActivationSpec` 在 0.2.3-alpha.2 已扁平化（`provider`/`parent`/`prompt`/`agentOptions`/`maxDepth`/`outputSchema`/`delivery` 都在顶层），Host 的 `SubagentRuntime.startActivation(spec)` 在派发前经 `launchActivation(spec, applyOverride)` 覆盖调用者模型参数并验证最终路由；`start`/`startContinuable` 已不存在。省略 effort 时清除父级继承，采用模型默认值。开启时不支持 `agentOptions` 的普通后端明确拒绝，工作流、Ralph、普通工具与嵌套委派统一受约束，已有子代理/冷恢复保留持久化的模型。该设置不构成对 shell、任意 Host 代码或配置编辑的安全隔离。

AgentTeams 成员是用户指定的例外；核心 `startAgentTeamsMember` symbol（`Symbol.for('dsh.subagent.startAgentTeamsMember')`）与 `startHostAgentTeamsMember` 适配器位于 fork 重建的 `packages/subagent/subagent/src/internal.ts`，插件侧 `harness-compat.startMember` 优先调用该入口（0.2.3-alpha.2 的扁平 spec），成员因此不套用用户的全局子代理模型覆盖；没有该入口的宿主（0.2.2 及更早）继续走 `startActivation`。不得改成按标签前缀豁免、model-visible 跳过参数或仅前端默认值。保留 `startActivation` 调用路径上的插件生命周期/委派限制。合并上游时验证 `subagent/tests/{service,child-agent,continuation}.spec.ts`、`tool-subagent/tests/model-selection.spec.ts`、设置页 controller/component tests 与 `apps/web/tests/plugin-config.e2e.ts` 的 override 保存快照；同时保留 AgentTeams 内部适配器与对应私有包。

### AgentTeams 在 0.2.1 上的成员创建

官方 0.2.1 删除了 delegation 请求中的 `persona` 与 `toolFilter`（`tool-subagent` 会对这两个配置直接报错）。上游 v0.1.24 的 `harness-compat.startMember` 因此按主机分层：存在 `startActivation` 时改传 `delivery: 'parent'` 并在请求中丢弃这两个字段，同时吞掉 `activation.result` 的失败以保留结算兜底；只支持 `startContinuable` 的旧主机仍走原路径。fork 不在核心层回补这两个字段。0.2.3-alpha.2 起宿主 `startActivation` 接受扁平 `SubagentActivationSpec`；上游 v0.1.31 已按 `treeBoundary(runtime)` 判断代际：树管理器存在（0.2.2-rc.2+，含 0.2.3-alpha.2）时提交顶层 `provider`/`label`/`parent`/`prompt`/`agentOptions`/`signal`/`delivery`，否则保留嵌套 `request` 给 0.2.2 及更早。fork 只在树管理器之上补 `startAgentTeamsMember` 入口，不再自行合成两代 spec。

**Preservation rule.** 成员级 persona 与工具限制只在旧主机上生效；0.2.1 起成员工具集由所选 Agent Preset 的插件组合决定，不再有按成员的 deny 列表。不要为此在 `packages/subagent` 里加 fork 分支，也不要在预设之外重建动态 persona。树管理器的定向 teardown（只 join/dispose 所选创建分支）由上游拥有；不得改回宿主的树级 `drainDescendants`。

活动面板的取数契约也留在 fork：`/plugins/dsh-agent-teams/state` 无参数时保持全量且带完整详情与收件箱预览（面板行为不变）；`captainSessionId` 或成对的 `teamCaptainSessionId`+`teamId` 只返回所选团队；`detail=1` 再附带团队描述、成员执行提示词、任务描述等重字段，`archived=1` 走归档集合。非法分域参数返回 400，不回退成全量扫描。上游 v0.1.31 的客户端改用 `session=<captain>&summary=1`，因此路由同时接受这两个开关，并以 `writeJsonWithEtag` 对未变化轮询返回 `304`；`collectTeamsActivity`/`collectArchivedTeamsActivity` 统一收一个 options，`includeDetails` 保留为 `summary` 的 fork 别名。

**Focused verification.** 在 `fork-plugins/dsh-agent-teams` 运行 `pnpm typecheck`、`pnpm build` 与 `pnpm verify`（覆盖 fallback/member-failure TDD、issue regressions、quality gates、lifecycle、stress、compatibility、doctor、skill、harness contract、capabilities、release metadata）。`release-metadata.test.mjs` 需覆盖 `dsh022rc1` 私有通道与 `0.2.2-rc.1` 推荐宿主（同时保留 `0.2.1-rc.2` 旧目标），`doctor` 需报告依赖闭包内每个包只有一个身份。
### Subagent and AgentTeams responsiveness

#### Continuable child steer

官方 `SubagentRuntime.sendMessage(sender,target,...)` 统一 direct parent/child messaging 并支持 image；fork 未恢复旧公开 `.steer()` / `.followup()`。Team mailbox 只使用官方 symbol-keyed Host queue/steer adapter，以保留 Team message source。

#### External AgentTeams mailbox delivery

外置 AgentTeams v0.1.31 拥有 live member 的 next-step delivery、inactive member 的 Queue、稳定 message id、accept/ack、target-local serialization、crash recovery、cold replay 与退休成员拒绝；0.2.2-rc.2+ 的投递走宿主的 tree manager（`manager.deliverToMember`，保留 `authorize` 复核），旧主机继续走 `followup`/Host queue/steer 适配器。RC.1 的 Host 协调消息使用专属 `agent-teams-host` source；Fork 不修改官方 Team 包（0.2.3-alpha.2 起为 `packages/team/agent-team` 与 `packages/team/tool-agent-team`，四个 `team_task_*` 工具，无 `spawn_teammate`）。

Fork 仍让 inactive Captain 通过 Session Controller cold resume，并在 awaited `agent/created` 阶段按 durable mailbox 顺序重投；成功逐条 ack，失败释放当前记录和未处理后缀。未读 projection 使用 256-entry / 8 MiB LRU，磁盘 JSONL 格式不变。

Team 消息先写入 durable mailbox，再尝试 Host delivery；Host 接纳后记录才标记为已投递，失败记录保持可重试。消息进入正在执行不可中断工具的 Agent 收件箱后会等待该工具结算，不会抢占工具，也不代表消息丢失。成员遗漏 `attempt_id` 时返回包含当前 id 的可重试错误且不撤销 attempt；只有不匹配的 id 才按 stale attempt 拒绝。

#### Session-addressed Agent messages

Web bundle 的 `standard`、`ptc` 与 `cordis` preset 在 Agent 工具作用域内挂载 `@deepseek-ai/dsh-tool-session-message`；Host 全局工具层与 `minimal` preset 不挂载。其 `session` 的 `send` 动作把确切在线调用 Agent 的 Session id 记录为 `agent-message` relay 来源，再以 wakeup 方式写入目标 next-step 上下文。它不使用普通 next-turn 用户队列；空闲目标会被唤醒，运行中目标在后续 step 准入。在线目标不受工作区、lineage、origin 或自身目标限制；冷普通 Session 通过 Session Controller 恢复，冷 subagent 仍由其 parent 或 Team 生命周期负责。

同包的 `session` 的 `create` 动作仅允许在线普通 Agent 在用户要求单独对话时创建普通 Session，并在同次调用以 wake-enabled next-step 消息启动自包含任务。它复制调用方工作区、Agent preset 与已配置的权限 preset，采用 profile 默认模型；任务来源保留调用方 Session id，不冒充用户输入，也不自动向创建者回报。自定义权限、仅限当前 Session 的 Auto 权限与委派 subagent 在创建前拒绝；创建后投递失败会报告已创建 id，不谎称任务已接受。上游合并须保留这一创建／投递分离的真实状态及权限预设先于任务投递的顺序。

同包的 `session_query` 的 `find` 动作复用 `dsh-session-reference` 的 candidate 目录，按用户提供的非空标题／id／工作区子串查找独立 Session，再用 Session-query header 排除所有持久 `origin: subagent`（包括 AgentTeams teammate），同时保留普通用户 fork，且不激活冷候选项；重复标题必须交给用户选择，不能静默猜测。

发送工具没有 runtime 目标策略、频率限制、relay depth 或自身消息限制。工具描述把直接 parent/child 路由到 `send_message`、把 teammate 路由到 AgentTeams，并只允许使用用户提供、传入 Session 消息标识、`session` 创建返回、用户创建 reference 暴露，或 `session_query` 的 `find` 为用户点名目标返回的无歧义独立 id。接收消息框架只写入 `Message from another Session ("<id>").`，不替接收会话判断权限、是否回复或是否转发；接收会话自行判断。因此没有提示词级消息风暴控制，模型可能创建消息循环；接受只表示目标 durable inbox 已插入带来源上下文，不表示已读或已回复；空闲目标会被 next-step wakeup 启动，普通 next-turn 队列不参与。

同包的 `session_query` 的 `message_status` 动作用目标 Session id 与已接受 `messageId` 只读折叠目标完整日志，不唤醒目标。它区分 pending-context、claimed、model-context、processing-tool、completed、rejected、discarded 与 unknown，并从顶层工具事件和 PTC sub-dispatch 同时识别未结算 `terminal_send` 的 terminal blocking；状态是时间点观察，不自动推送给发送方。

同包的 `session` 对确切 Session id 执行 `archive`、`pin`、`unpin` 或 `rename`。`rename` 要求非空 `title`，通过 Session Controller 的 title 服务写入并返回实际存储的标题；archive 仍需对话内用户授权，运行中 Session 拒绝归档，pin/unpin 幂等。保持 action 枚举、可选 `title` 参数与输出 schema 同步；新增 rename 不能绕过 title 服务的规范化或 Session 解析。

2026-10-18 合并到 0.2.1-rc.2 时，上游整体替换了 `packages/bundle/web-app/presets/{standard,ptc,cordis}.patch.yml`，三个文件中的 `tool-session-message` 行随之消失，Web 启动的工具目录对比因此报「移除 session 的 create/find/message_status/send 工具」。修复是把 `- id: tool-session-message` 与 `name: '@deepseek-ai/dsh-tool-session-message'` 两行重新插回三个 preset 的 `tool-jobs` 之后；该包继续以 `workspace:*` 列在 web-app bundle 依赖中。**Preservation rule.** 上游以后再次改写这些 preset 文件时，必须逐行核对这三处插入，不能整文件接受上游版本。**Focused verification.** `dsh --profile web --dump-config` 输出三条 `tool-session-message`；`apps/web/tests/shipped-composition.e2e.ts` 的 `EXPECTED_TOOLS` 含 `session` 与 `session_query`（Windows 上仅 bash/pwsh 平台差异失败）；`pnpm exec tsx scripts/verify-cordis-config.ts` 报告 350 个配置通过。

#### Retired official Team scheduling patches

`forceRunInBackground` 与 `yieldWaitOnNextStep` 没有进入 0.1.6 移植。真实 profile 使用外置 AgentTeams，不挂载官方 Team 组合（`packages/team/*` 的 `team_task_*` 工具面）；保留两个仅由未启用 profile 消费的公共配置会扩大每次上游合并的冲突面。普通 jobs completion wake、Windows 控制台隔离和 AgentTeams 自己的 next-step delivery 独立保留。

#### Browser Queue Dock

Alpha.2 Queue Dock 通过通用 `session.updateQueue` 对 live Session 的精确 pending occurrence 执行 edit、remove 或 steer。Edit 保留 message identity/source，remove 持久取消 occurrence，steer 只在当前状态允许时把 occurrence 提升到 next-step；continuable child 使用同一 Session-addressed API。

Fork 不再维护独立 subagent Queue Remote 或错误码。后续上游合并必须保留 `session.updateQueue` 的 occurrence identity、通用 Session/continuable-child 寻址、发送中禁用状态、单条与批量 Steer，以及 durable `agent/inbox/spliced` 记录。

#### Composer settling visibility

打开中的空白会话在 history replay 期间以 `settling` phase 隐藏 composer 座位（`visibility: hidden`，避免 hero/docked 布局闪动）。上游该隐藏没有时间上限：慢或卡住的开场会让输入栏一直不可见，切换会话再回来才恢复（上游讨论 #1614 的第二处缺陷；同讨论的另外两处是崩溃面不可见与 undo 合并窗口，尚未移植）。本 fork 加上 3000ms 上限：超过后按 docked 姿态渲染，`openState` 落定后 phase 自动纠正。0.2.3-alpha.2 删除了 `session.subagent.parentAvailable`，fork 早先 `parentAvailabilityPending` 的 settling 分支随之退役，只保留 3000 ms 上限。**Preservation rule.** 上游再次改写 settling/phase 计算时保留这个上限，不要让 `visibility: hidden` 无界。**Focused verification.** `packages/client/ui-conversation/tests/skeleton.client.spec.tsx` 的 "the hide is capped" 用 fake timers 断言 3000ms 后 `data-phase` 从 `settling` 变为 `active`，`openState: 'open'` 后回到 `hero`；该包 790 项客户端测试通过。

#### Composer inject during client-module replacement

客户端模块热替换（重建 `lib/client.js` 后浏览器收到新模块）时，旧模块的 `conversation` service 会先于它的 slot 座位卸载而被撤销。`conversation.composer.bar` 的 inject 原先调用 `concreteConversation(ctx)` 并在服务缺失时抛错，`SlotErrorBoundary` 把该座位换成空的 crash face，输入栏消失（上游讨论 #5119）。修复：inject 先取 `ctx.get('conversation')`，缺失时返回与「无会话」相同的 inert bar；重载后的模块挂载全新 entry 并缓存真实 props，所以这只是一次渲染窗口。**Preservation rule.** 任何在 inject 里按 ctx 查找本插件服务的代码都必须容忍短暂缺失。**Focused verification.** `packages/client/ui-conversation/tests` 790 项通过；客户端 typecheck 5/5；重建 `lib/client.js` 后页面模块 rev 变化即复现该窗口，控制台不再出现 `slot entry crashed in 'conversation.composer.bar'`。

#### Visible slot crash face

`SlotErrorBoundary` 与 dry-cell 出口原先只渲染空的 `<div data-slot-error>`：任何 slot 渲染异常（包括 composer 的 inject 崩溃）都表现为静默消失、只能刷新恢复（上游讨论 #1614 的第一处缺陷）。本 fork 改为可见的 `role="alert"` 面板：显示运行时错误信息与一个重新加载按钮（`aria-label` 取 slot key），并保留 `data-slot-error` 供测试与诊断；不引入新的本地化文案，避免 `client/locale` 与 renderer 之间的项目引用环（locale 已引用 ui-renderer）。**Preservation rule.** 上游重写崩溃面时保留可见性、`role="alert"`、重新加载动作与 `data-slot-error`。**Focused verification.** `packages/client/ui-renderer/tests/scoped-slots.client.spec.tsx` 的 "renders a visible crash face" 用例。

#### Occurrence crash recovery

fork 独有的 occurrence 级崩溃恢复在 0.2.1 合并后只剩 `ui-slots` 的类型与测试，renderer 实现缺失：keyed occurrence 失败只替换自身并渲染 owner fallback，其他 occurrence 与注册项保持；`retryDomMutation` 允许每个 generation 在 fallback 提交后重挂一次富渲染（针对翻译扩展改动 DOM 产生的 `NotFoundError`），generation 由 Session 实例与 owner `resetKey` 组合，变化即重置预算。本次按 fork base 移植回 `OccurrenceRecoveryState`、`settleRecoveryFailure`、`OccurrenceCrashCatcher` 与 `OccurrenceSlot`，并把 `guarded` 的 occurrence 分支接回。**Preservation rule.** 上游再次重构 outlet dispatch 时保留 occurrence 分支与 generation 重置语义；fallback 自身失败必须冒泡到父边界，不得重新进入本恢复逻辑。**Focused verification.** `packages/client/ui-renderer/tests/scoped-slots.client.spec.tsx` 的 16 个 occurrence 用例；整个 renderer 套件 162 项通过。

#### Undo merge window

Lexical 的 history 在每个窗口内合并连续输入，而窗口从上一次按键重新计时，所以连续输入超过 1 秒的整段文字仍会被一次 undo 整段撤销（上游讨论 #1614 的第三处缺陷）。`input/editor/undo-boundary.ts` 在跨过 merge window 的那次编辑**之前**把上一状态压入同一个 undo 栈，使一次 undo 最多回退一个窗口，并且不产生无效果的空撤销项；自然停顿的边界仍由 Lexical 自己处理。**Preservation rule.** 重新接入历史时必须让 `registerHistory` 与 `installUndoBoundary` 共享同一个 `historyState`，否则边界压入的是另一套栈。**Focused verification.** `packages/client/ui-conversation/tests/editor-undo-boundary.client.spec.tsx`（连续输入一窗口、自然停顿不重复），以及 `packages/client/ui-conversation/tests` 792 项。


### Released V3 error-turn migration

`session-format-v3-to-v4` 只在 V3 step 已记录 `tool/call`、没有追加结果且同一 turn 随后以 `reason.kind: 'error'` 结束时，于 `step/end` 前插入 `TOOL_OUTCOME_UNKNOWN` 的 tool 角色错误结果，引用已记录的启动事件；它不执行工具，也不把已开始调用伪称为 `TOOL_NOT_STARTED`。正常完成轮次、后续新 step 和未关闭尾部继续拒绝，原始 V3 代际保持不变。上游合并须保留这一限定修复与原生 V4 的未结算调用拒绝规则。聚焦验证由 `packages/session/session-format-v3-to-v4/tests/error-turn-tools.spec.ts` 和 `packages/session/session-persistence-jsonl/tests/v3-error-tool-migration.spec.ts` 覆盖；一份 7,011 事件的真实 V3 日志经实际 JSONL 后端只读恢复为 7,012 个 V4 事件，源 SHA-256 未变，未发布后继文件。

### Stored history window reads

`SessionPersistence.readWindow` 是可选能力；JSONL 后端为当前代际提供尾部窗口和 `beforeSeq` 窗口。尾部窗口不依赖索引，只扫描 zstd 帧边界并解码尾部帧；`beforeSeq` 使用代际旁的 `<generation>.window-index.json`（按帧/行段记录 offset、firstRow、firstSeq、events，源 size/mtime 绑定，原子发布，缺失/过期/损坏时完整重建），只读取选中段。索引重建用一次同步多帧解码（`createZstdFrameDecoder`）遍历完整 generation，按帧统计换行分隔的记录数以记录偏移，不再逐行 JSON 解码或验证事件；实际服务的窗口仍由播种严格解码器校验所选行，格式错误或非 1:1 的 generation 回退完整读取。成功解析的索引由 backend 拥有的有界进程内 memo（最多 2 条，按 generation path + sizeBytes + mtimeMs 与 sidecar 文件自身身份失效，随 backend 销毁）复用，预热页不再重复解析约 7.3 MB sidecar。本机 32k 事件夹具的 `benchmarks/session-open/window` 实测：尾部约 240 ms、冷 `beforeSeq` 首次约 70 ms、预热约 10 ms（2/2 用例通过，只断言窗口结构与索引复用，不设墙钟预算，因此不是 CI 性能门禁）。v4 解码器支持 `{rowIndex, eventCount, partial}` 种子起点；窗口校验选中行，完整跨事件关系校验仍属于 open/write/resume。seeded、历史代际、无效边界、帧/行不连续或无法建立索引时返回 `undefined`，history 回退完整读取。该构建仍同步发生在读取进程内，没有后台或并行预建。history 在存储来源小于 2 MiB 时跳过窗口、直接完整读取（949 KB 日志的尾部窗口实测 80–98 ms，慢于完整读取 26 ms）；stat 缺失、无大小或失败时保留窗口路径。全部尾部、预热与抽样的旧页窗口都与完整读取切片逐事件相等，sidecar 与旧逐帧构建结果逐字节相同。

**Preservation rule.** 上游合并后必须保留 `readWindow` 的可选回退语义、代际索引的 size/mtime 绑定与原子重建、窗口只做选中行校验（不得冒充完整 replay）、seeded/历史/损坏日志的完整读取回退，以及小于 2 MiB 存储来源的完整读取旁路（`stat` 缺失、无大小或失败时保留窗口路径）。索引是派生缓存而不是事实来源：删除后只能触发重建，不能改写或删除源 generation。不要引入无界常驻缓存；允许的有界已解析索引 memo 必须按 generation 身份与 sidecar 文件身份失效，并随 backend 销毁。

**2026-11-07 在上游拆分后的控制器上重做。** 上游把 history 面拆成 `packages/api/session-controller/src/history/controller.ts`（page）与 `src/web/controller.ts`（follow opening），fork 的窗口选择与 opening 语义在这两处重做：page 与 follow 的首帧各自选择尾部窗口，检查点不完整时省略 projection block 而不是发送残缺块（客户端保持非精确 readiness，等待显式 `session/projections`），窗口路径不产生 prepared promotion，promotion 只由 opening 拥有并在首帧交付后转交后台；小于 2 MiB 的存储来源与窗口不可用、锚点不符、seeded/历史代际一律回退完整读取。**Preservation rule.** 上游再次拆分或合并这两个控制器时，必须逐条核对上述窗口选择、块省略、promotion 归属与旁路/回退，不能只保留其中一侧；聚焦验证为 `packages/api/session-controller/tests/*window*.host.spec.ts`、`session-history-paging.host.spec.ts` 与 `projection-store.client.spec.ts`。

**Focused verification.** `packages/session/session-persistence-jsonl/tests/window*.spec.ts`（含 `window-index-memo.spec.ts`）、`packages/session-query/session-query/tests/window*.spec.ts`、`packages/api/session-controller/tests/*window*.host.spec.ts` 与 `projection-store.client.spec.ts` 覆盖尾部/分页、计数索引构建、memo 命中/失效/销毁、损坏/过期回退、投影完整性、窗口优先首帧与省略块，以及完整读取回退。

**Performance follow-ups.** 预热索引页现在用一次同步 `createZstdFrameDecoder` 解码选中连续帧段，不再逐帧 await；`pageFromWindow` 的窗口结束于页面自身 cut，不再向上解码 cursor 与 cut 之间的整段历史。列表读取路径不再在只读扫描后重写 5.8 MB catalog，同排除集的并发 list 共享一次扫描，复用扫描时 stat，并缓存未变项目的 readdir；冷列表缺失标题时只对最新 16 个 ≤2 MiB 会话做有界 title 折叠，结果按 (id, sizeBytes) 记忆，超限或大日志保持未命名（完整读取回退）。客户端在 `session.list` 完成前就为持久化选中的会话启动 follow，列表到达后接管同一 opening，不重复请求。实测 warm loadOlder 从 38–44 ms 降到 16–20 ms，200-message 页 37.6→15–16 ms，冷列表 title backfill 16 行首次约 36–41 ms、重复接近 0。保留这些回退/上限语义；上游合并若替换相应读取路径，必须重新证明不会回退到逐帧 await、页面过读、catalog 读路径回写或无限 title 折叠。

### Glob search-root guidance

`packages/fs/tool-fs-search/src/glob.ts` 的系统提示和工具 schema 明确区分 `path` 搜索根与 `pattern` 结果过滤：已知目录时传入最窄的 `path`，超时后缩小目录再试，不能把 pattern 中的目录前缀当成遍历范围限制。该定制不修改 ripgrep argv、结果排序、权限或默认 30 秒预算。

上游替代必须保留这一区分与超时恢复指引；聚焦验证为 `packages/fs/tool-fs-search/tests/tools.spec.ts` 的 guidance/registration 测试，以及 recorded-session 的系统提示和 schema pins。

### Repo-integrated fork plugin build

`build.cmd` 在普通 `pnpm run build` 之后自动运行 [fork-plugins-build.ts](scripts/fork-plugins-build.ts)，把四个 fork 插件全部从源码构建，并以本地 `link:` 安装进所选 `DSH_HOME` 的 `profiles\web`。Subscriptions 与 AetherShell 由 staging 生成的 tsdown 配置直接产出；AgentTeams 与 Context 先复制到被忽略的 `.build/fork-plugins/work/<id>/` 隔离工作副本，在那里按各自的 `package.json` 运行 `build`，staging 只从该副本读取 `lib/`。仓库中提交的插件 `lib/` 不再是构建输入，干净 clone 无需预构建产物。同事克隆仓库后只需 `build.cmd` 再 `run.cmd`，不需要第二条安装命令、私有 registry 或人工交付的 tgz。构建会修改 web profile，**运行中的 Host 必须先停止**：脚本探测 `--host`/`--port` 指定的端点（默认 `127.0.0.1:3080`），该端点有响应时直接失败，只有显式 `--allow-running-host` 才会警告后继续。Host 处于任何其他端点（另一个 `--host`/`--port`，或 profile 覆盖了绑定地址）时必须把同一端点传给脚本，守卫不会去发现别的端点；端点无法验证（解析失败、超时等）时同样失败，不会把“没有响应”当作“没有 Host”。

脚本优先使用显式 `--dsh-home`，否则 `DSH_HOME`，再否则平台启动器默认 home（Windows 为 `<仓库父目录>\deepseek-harness-data`，macOS/Linux 为 `~/.dsh`；配置值开头的 `~` 会展开）；只操作 `profiles\web` 的包元数据与 pnpm 状态。构建只面向当前 profile 格式：没有 legacy `llm-pi-ai` `providers.cc-pool` 检测、没有旧格式转换、没有自动迁移或回退；旧 profile 由用户在任何构建之前手动运行一次性 [migrate-legacy-cc-pool-profile.ts](scripts/migrate-legacy-cc-pool-profile.ts)。该脚本先备份 profile、portable seed 文件与 `settings.yaml`，结构解析 YAML（容忍 `!!js`）并移除 block、quoted、flow-map、`insert` 包装等 legacy 声明；`settings.yaml` 中 `llm-pi-ai` 段落的同名声明同样被删除（重写会规范化 YAML 格式，原始文档在备份中），而且这一步先于“无 profile / 无 package.json”的跳过执行：即使 web profile 尚不存在，Home 里的旧声明也会带备份被清理，只是不会写 profile marker。脚本随后确保 `@deepseek-ai/dsh-llm-cc-pool` bundle/link，按需 seed，并写入 `profiles\web\.dsh-profile-migrations.json` marker；无法精确还原的布局在写入前失败。即使 profile patch 已干净，脚本仍扫描 home patch 与 `--patch` overlay，避免旧声明藏在其他组合层。运行中的 Host 在 `--host`/`--port` 端点（默认 `127.0.0.1:3080`）有响应时直接拒绝，只有显式 `--allow-running-host` 才警告后继续；Host 处于其他端点（另一个 `--host`/`--port`，或 profile 覆盖了绑定地址）时必须把端点传给脚本，端点无法验证时失败关闭。已带 marker 且无旧声明的 profile 直接跳过；手改过或上次被中断的干净 profile 仍会校验 bundle、seed 并补写 marker，因此中断可恢复。普通根构建是前置条件：干净 clone 的顺序为 `pnpm install` → `pnpm run build` → 迁移脚本 → `build.cmd`。**迁移成功后必须运行 `build.cmd`**，因为构建本身不补旧格式。所有维护中的 profile 都带 marker 后，该脚本及其 spec 可以删除，构建无需同步修改。

新的 staging 先写入临时同级目录再整体换入，失败时只删除临时目录，保留上一代可用 staging。全新的 profile 由 `dsh plugin add` 自动初始化，安装成功并补齐 bundle 条目后才应用 portable seed。staging 位于被忽略的 `.build/fork-plugins/`，安装命令为 `dsh plugin --profile web add <staged 绝对目录>`，profile 记录 `link:`；重建与重装由源码 key（源文件、版本、内联 wire 源码、平台 runtime 依赖版本与脚本版本）决定，未变化的第二次运行不重建。构建不读取或写入 Session、附件、凭据、projection cache 或 `.agent-teams` 数据。

隔离构建的依赖准备是显式的：复制源文件后在工作副本中执行 `pnpm install --frozen-lockfile --ignore-scripts`，先尝试 `--offline`（`--config.trust-lockfile=true` 跳过离线元数据检查），store 缺少包时再以 `--prefer-offline` 走网络；peer 自动安装设置取自插件 lockfile。依赖或构建失败会打印插件名、工作副本、命令、退出码与末尾错误，并提示删除工作副本重试，不会静默继续。工作副本带 `.fork-plugin-build.json` 与 `.fork-plugin-deps.json` 标记：同一源码 key 且声明输出齐全时直接复用；staging 目录被删除但工作副本仍在时无需重新编译。源码改动会重建整个插件（不做未配置或未验证的 tsc 增量），并且每次从干净副本运行插件自己的 `build`；AgentTeams 的 `clean-build.mjs` 因此只清理隔离副本，不会触碰主检出跟踪的 `lib/`。删除 `.build/fork-plugins/work/` 或 `.build/fork-plugins/<id>/` 后再次运行会从源码重建。

Subscriptions 的 staged 包从源码编译 `lib/index.js` 与 `lib/client.js`：node 半区把 `@tormentalabs/claude-code-wire-compat`（`fork-plugins/claude-code-wire-compat` 源码，staging 前用仓库 TypeScript 现建 `dist/`）和 `undici` 内联进 bundle，staged manifest 删除这两个运行时依赖、全部 dev 依赖以及仅类型使用的 `@deepseek-ai/dsh-llm-request-record` peer；`@deepseek-ai/*` peer 等于 `apps/cli` 的版本（当前 `0.2.2-rc.1`），`assertStagedManifest` 从该版本读取 cohort。公开的 optional provider 依赖（`@cursor/sdk`、`@oven/bun-*`）保留在 manifest 中；`link:` 安装不会安装被链接包的 optional 依赖，因此 Cursor 仍需 profile 或环境提供。pinned Bun transport 不依赖插件本地安装或构建：staging 用仓库根 TypeScript 编译器从 `src/transport/bun-child.ts`、`src/transport/frames.ts` 生成 `lib/bun-child.js`、`lib/frames.js`，并按插件 lockfile 固定当前平台 `@oven/bun-*` 的版本，把它装进 `.build/fork-plugins/build-deps/`，再把解引用后的真实目录复制到 staged 包；staged 包不链接回 build-deps，删除 build-deps 不影响已 `link:` 的 profile。transport 源改动会改变源码 key 并触发重建，不会发布旧的 child/frames 产物，脚本也不回退到 tgz。AetherShell 从源码编译 `lib/lifecycle.mjs`，保持 `@deepseek-ai/*` peer 外部且等于同一 cohort。Subscriptions 与 AetherShell 的 staged 包都不附带 `.d.ts`；类型来源仍是源码检出；bundle 使用仓库根工具的 tsdown，transport 使用同一仓库 TypeScript 编译器的 transpile-only emit（显式源文件、`--noCheck`），不依赖插件自带的 tsc 构建。AgentTeams 使用自己的 `tsc`/`tsdown` 生成 `lib/index.js`、`lib/client.js` 与 `lib/types/**`，Context 使用自己的 `tsdown` 生成 `lib/index.js`、`lib/client.js` 与 `lib/index.d.ts`；两者的构建工具与类型依赖都来自隔离副本的 plugin-local install。

**Preservation rule.** 保留端口拒绝、源码 key 幂等、`.build/` staging 与本地 `link:` 安装路径；不要改回 tgz 交付或 `pnpm update --latest`。不得把 legacy `providers.cc-pool` 知识重新加入 `build.cmd`、`fork-plugins-build.ts` 或任何构建辅助代码：构建不得检测、拒绝、备份或迁移旧 profile，旧格式只由 `scripts/migrate-legacy-cc-pool-profile.ts` 处理。该迁移脚本必须先用备份、再改写；结构解析 YAML，保持注释、`!!js`、无关行与非目标 `cc-pool` provider 不变；无法精确还原时在写入前失败；成功后写 marker 并提示运行 `build.cmd`。它必须在 profile patch 已干净时照样扫描 home patch 与 `--patch` overlay、先于“无 profile / 无 package.json”跳过处理并备份 `$DSH_HOME/settings.yaml`（没有 profile 可完成时不写 marker），并提供与 `fork-plugins-build.ts` 相同的 `--host`/`--port` 守卫（默认 `127.0.0.1:3080`，含 `--allow-running-host`；Host 用非默认端点启动时必须显式传入，端点无法验证时失败关闭）与启动器一致的默认 home（Windows 仓库父目录、macOS/Linux `~/.dsh`，并展开 `~`）；干净或手改过的 profile 必须能补写 marker 并重新校验 bundle/seed，使中断可恢复。普通根构建（`pnpm run build`）是脚本的前置条件，干净检出顺序为 install → 根构建 → 迁移 → `build.cmd`。所有 profile 迁移完成后可删除该脚本、其 spec 和 marker 支持，构建无需改动。全新 profile 的 seed 仍必须发生在成功安装之后。四个插件都不得把仓库 `lib/` 当作 staging 输入：AgentTeams 与 Context 必须在 `.build/fork-plugins/work/<id>/` 隔离副本中构建，staging 只复制该副本的声明产物；工作副本的删除与重建不得改写主检出或插件目录中被 Git 跟踪的 `lib/`。staged manifest 若再次出现 `file:`、`link:`、tgz、`@tormentalabs` 或 `undici` 运行时依赖，安装必须失败。Subscriptions 的兼容库必须从 `fork-plugins/claude-code-wire-compat` 源码构建：staging 在打 bundle 前用仓库 TypeScript 生成 `dist/`，源码 key 覆盖该包的 `src/`、`package.json` 与 `tsconfig.json`，不得改回读取 `releases/*.tgz` 或复制插件本地预构建产物。Subscriptions staging 必须同时带 `lib/bun-child.js`、`lib/frames.js` 和当前平台的 `@oven/bun-*`，否则 Claude Messages 的 pinned Bun transport 会在启动 bridge 时以 `TRANSPORT` 失败；child/frames 必须由 staging 从 `src/transport` 现建，不能改回复制插件本地 `lib/`，平台 runtime 只能从 `.build/fork-plugins/build-deps/` 中按 lockfile 固定的版本解引用复制，staged 包不得链接回 build-deps。插件本地依赖准备失败必须保留插件名、工作副本、命令与退出信息和修复提示，不能静默跳过或退回提交的预构建产物。

**Focused verification.** `pnpm exec vitest run scripts/fork-plugins-build.spec.ts scripts/fork-profile-seed.spec.ts scripts/migrate-legacy-cc-pool-profile.spec.ts` 覆盖 staged manifest、私有依赖拒绝、DSH peer cohort、profile 路径解析与参数，并断言四个插件都是源码构建、源码 hash 不含 `lib`、隔离 staging 只读取工作副本、未变化 staging 跳过、源码 key 变化触发重建、四个插件的 manifest/资产/输出齐全，以及依赖准备失败会给出可操作的诊断；构建侧的 install/seed 用例在 profile patch 仍含 legacy 文本时照样安装与 seed，证明构建不检测、不拒绝、不迁移旧 profile。迁移脚本用例在真实临时目录中覆盖 block、quoted block、flow-map、`insert` 包装和仅按 package name 识别的行；注释、无关行、非目标 `cc-pool` provider 与 `!!js` 表达式保持不变；只有 `cc-pool` 时保留空 `providers`；无法安全还原的布局与非法 YAML 在写入前失败；首次迁移写备份与 marker，第二次运行跳过且不新增备份，全新 profile 跳过且不创建目录，后续步骤失败时恢复原字节并删除本次新增文件；`settings.yaml` 的 legacy 声明被移除且原文档进入备份，无 web profile 或无 package.json 时仍先清理 settings.yaml 且不写 marker，profile patch 已干净时 home patch 与 overlay 仍被扫描并失败，手改/中断的干净 profile 会完成、seed 并补写 marker，`--host`/`--port` 解析、默认 3080 端点的守卫、`--allow-running-host` 以及端点无法验证时的失败关闭生效，按平台区分的默认 home（含 `~` 展开）与启动器一致。`subscriptions transport staging` 用例直接调用 `buildSubscriptionsTransport` 从仓库源码生成 `lib/bun-child.js`/`lib/frames.js`，断言 child 引用生成的 frame codec，并覆盖六个平台的 `@oven/bun-*`/可执行文件映射、真实 lockfile 的版本固定，以及平台 runtime 的解引用复制（链接源被实体化）与缺失可执行文件的失败。wire compat 用例断言 staging 从 `fork-plugins/claude-code-wire-compat` 源码构建 `dist/`（临时目录里真实调用仓库 tsc）、源码 hash 忽略生成的 `dist/` 而随 `src/` 变化，且缺少源码时给出可操作失败。`scripts/fork-windows-launchers.spec.ts` 断言 `build.cmd` 在普通构建之后才调用该脚本。端到端验证使用独立临时 `DSH_HOME`：旧 profile 先手动运行迁移脚本（备份、移除 legacy、link/bundle、seed、marker），再运行 `build.cmd` 构建并安装当前格式；全新 profile 直接由 `build.cmd` 初始化；第二次构建跳过重建；删除工作副本和 staging 目录后再次运行可从源码重建；staged manifest 与 bundle 中不存在私有 tarball/`file:` 依赖。3080 的现有 Host 可继续运行（显式 `--allow-running-host`），但 profile 只写临时目录，验证不启动新的 Host 监听。

### Local launch and build scripts

仓库包含 [clean.cmd](clean.cmd)、[build.cmd](build.cmd)、[run.cmd](run.cmd)、[clean.command](clean.command)、[build.command](build.command)与 [run.command](run.command)。macOS 的旧 `setup.command` 已随 0.2.1 迁移退役（见下）。三个 Windows 入口共用 [fork-windows-pnpm.cmd](scripts/fork-windows-pnpm.cmd)：它读取 `package.json` 锁定的 pnpm 版本，通过 npm 在 `%TEMP%` 下准备私有副本，校验入口文件、命令 shim 与版本，并把私有 shim 目录置于子进程 `PATH` 首位；依赖安装脚本启动的 `pnpm` 因此也不会落到残缺的 Corepack 缓存。npm registry 默认使用 npmmirror，可用 `npm_config_registry` 覆盖。`clean.cmd` 只调用仓库拥有的 `pnpm run clean`，在依赖缺失时先安装依赖，不删除 `node_modules`、profile 或 Session 数据；`build.cmd` 执行 install + build，并关闭 pnpm 的 `optimistic-repeat-install` 快速跳过，让安装阶段检查和恢复缺失的本地命令入口（例如 `node_modules/.bin/tsx.cmd`）。两者安装依赖时默认限制 pnpm child concurrency 为 4，可用 `DSH_PNPM_CHILD_CONCURRENCY` 覆盖，避免大型升级后同时启动过多 worker；聚焦验证为 `scripts/fork-windows-launchers.spec.ts`。`run.cmd` 默认 `DSH_HOME=C:\Project\deepseek-harness-data`，创建 diagnostics，追加 `--max-old-space-size=32768` 与 Node fatal/uncaught reports，然后直接运行构建入口 `apps\cli\lib\bin.js`；构建产物缺失时才打印 `build.cmd` 提示并回退到原来的 pnpm + tsx 源码启动。源码 CLI 为 profile 选择 link resolution，使配置的 workspace provider 与其内部 consumer 都解析到 `src/`；构建后入口仍使用 built runtime resolution。真实源码入口工具往返测试负责防止 `src/lib` 模块身份再次分裂。

所有依赖安装入口都固定 `auto-install-peers=false`：Windows 由 [fork-windows-pnpm.cmd](scripts/fork-windows-pnpm.cmd) 导出 `pnpm_config_auto_install_peers=false`（`build.cmd` 的直连安装再加 `--config.auto-install-peers=false`），macOS 在 [build.command](build.command)、[clean.command](clean.command) 内联同名变量。`pnpm-lock.yaml` 记录的是 `settings.autoInstallPeers: false`；默认 `true` 的一次 `pnpm install` 会把锁文件改写约 600 行。聚焦验证为两个启动器 spec 的锁文件 pin 用例。

根 [package.json](package.json) 的 `devDependencies` 显式提供 vendored 包需要的四个 workspace peer：`@deepseek-ai/cordis`、`@deepseek-ai/cordis-plugin-include`、`@deepseek-ai/cordis-plugin-loader` 和 `@deepseek-ai/cordis-plugin-timer`。保留这些声明及对应锁文件记录，直到各包自己声明等价的开发依赖；关闭 peer 自动安装时，干净安装不能依赖旧 `node_modules` 中残留的链接。验证包括 `build.cmd` 的完整构建、`scripts/fork-windows-launchers.spec.ts`，以及独立 `DSH_HOME` 下通过 `run.cmd` 启动真实 Web profile 并请求首页。

所有启动 Host 的入口都显式传 `--expose-internals`：`run.command` 以 `pnpm exec node --expose-internals --import tsx/esm apps/cli/src/bin.ts web` 启动，`run.cmd` 直接以 `node --expose-internals apps/cli/lib/bin.js web` 启动、仅在构建产物缺失时回退到同一 pnpm + tsx 源码启动，根 `dsh`/`start:web`/`demo:inspector` 脚本与 `dev:web` 的 `dsh web` 子进程同样带上。缺少它时 Loader 无法解析 profile 的 link 插件（`dsh-context`、AgentTeams、Subscriptions），HMR 也会拒绝启动，控制台表现为 `4 entries did not activate`；`NODE_OPTIONS` 不接受该开关，必须放在 node argv 上。聚焦验证为两个启动器 spec 的启动参数断言。

运行中的 Host 会监听外置 profile patch；修改 `cordis.patch.yml` 会触发 HMR 卸载/重挂载，重挂载窗口内 Gateway 可能短暂报 `active Service "sessionController" is unavailable`，正在加载的 `session/follow` 会失败。修改 profile 后应重启 Host，不要依赖 HMR 热重载；源码修改则需要重新构建或重启后才对运行中的 Host 生效。

JSONL 会话存储增加根目录下的 `.session-catalog.json` 头部缓存与 `excludeSubagentSessions` 列表选项：列表按目录段记录 header、格式状态、日志大小与 mtime，匹配才信任缓存，缺失、损坏或过期时回退读取并重建。Host 的默认 `session.list` 与工作区启动头部索引不再加载归档和子智能体会话；子智能体会话通过母会话的 subagent 目录访问，归档/恢复随母会话状态生效。一次性子智能体归属修复脚本不入库。聚焦验证：`catalog.spec.ts`、JSONL 列表测试、session-query 的子智能体排除用例与 workspace 启动索引用例。

若存在显式准备的订阅维护计划，Windows [构建入口](build.cmd) 先交给[维护钩子](scripts/fork-subscriptions-maintenance.ps1)：运行中的 Host 会被拒绝，候选和脚本指纹必须匹配，检查与安装失败不能报告构建成功；仅安装模式跳过整仓依赖安装和构建。计划、备份与回执只保存在被忽略的本地维护目录，仓库不自带可执行部署计划；完成一次性安装后，普通构建路径恢复。维护钩子不停止或启动 Host，用户继续手动操作；随机本机端口和私有玩具计划的回归由 `scripts/fork-subscriptions-maintenance.spec.ts` 拥有。

macOS 的 `clean.command`、`build.command` 和 `run.command` 共用 `scripts/fork-macos-runtime.sh`。`clean.command` 与 Windows 入口使用同一个仓库 cleaner，保留依赖与用户数据。该 helper 从 `PATH`、Apple Silicon Homebrew 和 Intel Homebrew 路径查找 Node，拒绝不受支持的 Node 23，仅在私有临时目录安装固定 Corepack fallback，并使用仓库锁定的 pnpm；如果更新或中断留下不完整的固定版本缓存，它会在启动 pnpm 前删除该版本目录并重新下载，不需要手动清理。`run.command` 默认 `DSH_HOME=~/.dsh`，创建权限 `0700` 的 diagnostics，启用 Node fatal/uncaught reports，并把 V8 old-space 设为物理内存的一半且限制在 4–16 GiB；`DSH_MAX_OLD_SPACE_MIB` 可显式覆盖。它不会静默重启 Host。

macOS 旧的 `setup.command` 安装入口已随 0.2.1 迁移退役：它只校验并安装 `dsh017rc1` 时代的 tgz（产物已归档），无法在当前 link 安装的 profile 上工作，专项测试也随之删除。换机或修复 profile 时与 Windows 相同：Windows 运行 `build.cmd`；macOS 先运行 `build.command`，再在仓库根目录运行 `pnpm exec tsx scripts/fork-plugins-build.ts` 完成 staging 与 link。`fork-runtime/web/cordis.patch.yml` 保留为 Context 与会话控制台的 managed profile 补丁模板，需要时手工合并。

Windows 在 `core.symlinks=false` 的检出中可能把 Git 跟踪的 Cordis 配置 symlink 写成目标路径文本。`verify-cordis-config` 只对 Git mode `120000` 且解析后仍在仓库内的文件跟随该文本；普通配置仍按 YAML 解析，循环或越界目标失败。实际 macOS symlink 与 Windows materialized symlink 都须通过 `pnpm run verify-cordis-config`，不得全局跳过 profile 校验。

RC.1 的 `verify-no-unknown-casts` 静态门禁除了官方 baseline，还读取 `scripts/no-unknown-casts.imported-baseline.json` 中按文件、行片段及计数固定的继承项。该表仅记录从本 fork 升级前基线及本次三个不可变插件 tag 已存在的表达式；新写入的 unknown cast 已移除。后续新增、移动或重复的 cast 仍失败，清理继承项时运行 `pnpm run verify-no-unknown-casts --prune`。聚焦验证为 `scripts/verify-no-unknown-casts.spec.ts`、`scripts/verify-cordis-config.spec.ts` 和对应两个 gate。

### Derived files

`docs/config-catalog*`、`docs/capability-seams*`、`docs/subsystems/subagent*`、`docs/tool-catalog*`、`packages/extensions/tool-cordis/src/api-catalog.ts`、slot catalog、README/i18n sidecars 和 `pnpm-lock.yaml` 是上述 owner source 的派生物；`<generation>.window-index.json` 是 JSONL 窗口读取的派生缓存。合并时先保留官方生成物，再完成 source port，最后运行 generators；禁止只保留 generated diff。`docs/capability-seams*` 由 `scripts/gen-doc-graphs.ts` 混合生成（`hybrid generated`），不列出它会让 fork 新增的 service 行在下一次生成时消失。

`scripts/verify-no-unknown-casts.ts` 现在基于上游的 `scripts/baseline-inventory.ts`（单一 `baselinePath`、`verifyInventory`/`runInventoryGate`）：官方 baseline 与该 gate 自己合并 `scripts/no-unknown-casts.imported-baseline.json`，任一文件可提供豁免；`--prune` 各写各的剩余份额（为空时写 `{}`）。不要把第二份清单恢复成独立门禁或手改计数。

当前主要决策记录为：[long-session hot paths](.agents/notes/implemented/bug-fix/2026-08-23-long-session-hot-paths.md)、[bounded transient retention](.agents/notes/implemented/bug-fix/2026-08-31-bounded-transient-runtime-retention.md)、[connection recovery control](.agents/notes/implemented/feature/2026-08-28-web-connection-recovery-control.md) 和 [steer-responsive Agent Teams](.agents/notes/implemented/feature/2026-08-30-steer-responsive-agent-team-work.md)。

-----

## Runtime and plugins

### Host heap and manual recovery

`C:\Project\deepseek-harness-data\run-safe.cmd` 固定真实 DSH_HOME 和 diagnostics，并用 `--max-old-space-size=32768` 启动源码 Web profile。Exit 75、76、134 都只记录并暂停；当前脚本明确写入 `restart=disabled`，走 `automatic_restart_disabled`，后端保持离线等待人工启动。

Web profile 插入 `memory-watchdog.cjs`：250 ms 采样、60 s 日志、heap ratio 0.75 warning、0.90 shutdown、连续 8 个高样本才停机、exit 76。Windows 启动器在 `%DSH_HOME%\profiles\web\memory-limits.patch.yml` 存在时将它作为倒数第二个 `--patch` 传入，`fork-runtime/web/perf.patch.yml` 最后叠加并覆盖 `session-controller` 与 `client-hmr` 的 config；本机该覆盖配置保留上述策略，将 RSS warning/shutdown 设为 32768/40960 MiB，避免旧 profile 的 20 GiB RSS 线提前终止 32 GiB 堆。文件在启动时读取，不改写运行中的主 profile；其他机器不存在此文件时不增加覆盖配置。命名中的旧 `restart*` 配置字段不代表 supervisor 会重启。

`run.cmd` 与 `run-safe.cmd` 都给主 Host 32 GiB heap；只有 `run-safe.cmd` 负责记录退出并停在人工恢复提示。Node reports 排除 env/network 并写入 diagnostics。保留堆与 RSS 的双重保护、原有 worker 限额和手动恢复规则；聚焦验证 `scripts/fork-windows-launchers.spec.ts` 覆盖实际子进程的堆上限、带空格路径及覆盖配置存在／缺席两条启动路径。

### Host exit evidence and console signals

2026-11-26 至 11-27 的三次 Host 异常结束（pid 21072、44456、15200）都没有崩溃报告、WER 事件、看门狗重启或 `stopped` 记录，`run.cmd` 窗口随之消失。Host 的进程 DACL 拒绝同用户终止，但 `run.cmd` 的 cmd.exe 与控制台宿主不受保护，且 Host 的子进程运行器和订阅插件的 bun 与 Host 共用这个控制台：Ctrl+Break 或控制台被关闭时，Node 的默认处理直接结束 Host，不经过任何退出钩子；原来的 `if errorlevel 1` 又把负退出码（强制终止、Ctrl+Break）当成成功，窗口直接关闭。

`fork-runtime/web/host-process.mjs` 现在在 `DSH_DIAGNOSTICS` 存在时向 `host-exits.log` 追加启动、退出码、Ctrl+Break（SIGBREAK，记录后忽略，Ctrl+C 仍可停止）、控制台关闭（SIGHUP，转为正常 SIGTERM 关闭流程，Windows 约 10 秒后强制结束）以及启动它的 cmd.exe 消失。`run.cmd` 记录 Host 的退出码，只有 0 才关窗口，其余（包括负数）停在错误提示。`run.cmd` 中直到 Host 启动行为止的字节保持不变，正在运行的 cmd.exe 在 Host 退出后从原偏移继续读取新内容。

**Preservation rule.** 保留 SIGBREAK 忽略、SIGHUP 转 SIGTERM、生命周期记录与 `run.cmd` 的非零即失败判断；修改 `run.cmd` 时不得改动 Host 启动行及其之前的字节。

**Focused verification.** `node_modules/.bin/vitest run scripts/fork-windows-launchers.spec.ts`（退出码 0/−1/7、启动行前字节稳定、Ctrl+Break 与控制台关闭、启动器消失记录）。
### Web profile inventory

| Package | Installed | Runtime state | Preserve rule |
|---|---:|---|---|
| `dshmarket` | — | Removed | 官方 Plugin Manager 接管安装、配置与运行时启停；profile 不恢复旧 package 或 bundle |
| `@nanmicoder/dsh-agent-teams` | `0.1.31-dsh030rc1.1` | Installed, enabled | 真实 profile 由 `build.cmd` 链接到 `.build/fork-plugins/agent-teams`；该目录由隔离工作副本从源码构建，源码改动重启 Host 或重新运行 `build.cmd` 后生效，禁止被 npm latest/next 覆盖 |
| `dsh-plugin-subscriptions` | `0.9.4-dsh030rc1.1` | Installed; Windows Web enabled | 真实 profile 由 `build.cmd` 链接到 `.build/fork-plugins/subscriptions`（源码在 `fork-plugins/dsh-plugin-subscriptions`）；凭据文件原地保留，其他 profile 是否启用沿用显式插件配置。2026-10-18 前的 rc1.32/rc1.33 为上一代制品，仅归档 |
| `@vlln/dsh-task-status` | Removed | Not installed | 已从依赖、bundle、patch、lockfile 和 `node_modules` 删除；profile 不得恢复 |
| `dsh-context` | `0.87.2-dsh030rc1.1` | Installed, enabled | 真实 profile 由 `build.cmd` 链接到 `.build/fork-plugins/context`，并保留 `300/60/100/400/100/100` bounds；该目录由隔离工作副本从源码构建，源码与回滚规则见 `fork-plugins/dsh-context/FORK_MAINTENANCE.md` |
| `dsh-shell-command` | Removed | No package or configuration | profile 不安装 |
| `@deepseek-ai/dsh-subagent-dsh-sdk` | Link to source checkout | Enabled for process provider | 跟随源码构建，worker 数据与主 sessions 隔离 |
| `@ryanzhou416/dsh-plugin-aether-shell` | `0.1.0-dsh030rc1.1` | Installed, enabled | 真实 profile 由 `build.cmd` 链接到 `.build/fork-plugins/aether-shell`；纯 Host 插件，无客户端资源；解释器工作目录跟随宿主 `working-directory` 提交目录 |
| `@deepseek-ai/dsh-llm-cc-pool` | `0.3.0-rc.1` | Installed as provider bundle | 从根构建产物复制到 `.build/fork-plugins/llm-cc-pool` 并链接；保留其 `cordis.patch.yml` 插入，不得改回 profile 内联 `providers.cc-pool` |
| `dsh-llm-antigravity-acp` | `0.4.0` (`89e00f5362`) | Installed via GitHub spec (`github:lili-luo/dsh-plugin-bundle#main&path:/dsh-llm-antigravity-acp`) | 截至 2026-12-10 上游 `main`（`227a9952c0`）的 `src/index.ts` 仍传旧字段 `maxBytes` 给 `store.readImageRequest()`，在 DSH `v0.2.2-rc.5+` 下带图请求会报 `Image request maxImageBytes must be a positive integer`。真实 profile 的 `profiles\web\node_modules\dsh-llm-antigravity-acp\lib\index.js` 已通过原子替换解除 pnpm 硬链接并打了本地兼容补丁（改为传 `maxImageBytes` + `imageTargetBytes`）；升级/重装 `profiles\web` 前须复核上游是否已修复，未修复则需重新打补丁 |

2026-10-18 起 fork 插件均以 `link:` 安装且不再安装 `file:` tgz。2026-10-19 起四个插件全部由 `build.cmd` 从源码构建到被忽略的 `.build/fork-plugins/<name>` 后链接，workspace 的 `@deepseek-ai/dsh-llm-cc-pool` 也从根构建产物复制到 `.build/fork-plugins/llm-cc-pool` 并作为 provider bundle 链接：Subscriptions 与 AetherShell 直接由 staging 生成 bundle，AgentTeams 与 Context 在 `.build/fork-plugins/work/<id>/` 隔离副本中运行各自的构建脚本（见 [仓库内 fork 插件构建](#repo-integrated-fork-plugin-build)）。profile 不再安装 dshmarket；禁止 wildcard 和未经审计的 `pnpm update --latest`。

2026-09-24 的 Windows profile 升级先将四个配置文件备份到 `C:\Project\deepseek-harness-data\diagnostics\profile-backups\pre-017rc1-20260924-1900`，再用 DSH Plugin Manager 安装三个固定 tgz。`verify-profile`、`verify-patch` 与组合后的 `verify-dump` 均通过；没有修改 Session、附件或凭据。

Mac 主 checkout 已快进至同一 fork `main`；当前 Mac 部署路径为 `build.command`（只运行 `pnpm install` 与根构建，不构建也不链接 fork 插件），随后在仓库根目录直接运行 `pnpm exec tsx scripts/fork-plugins-build.ts` 完成 staging 与 link，再用 `run.command` 启动验收（本次 Web 响应为 HTTP 200）。`clean.command` 与 `build.command` 已通过检查。（`setup.command` 与 `setup-profile.mjs` 已于 2026-10-18 退役删除，不存在单独安装器或 `--dry-run`。）

### Local AgentTeams package

维护真源位于 `fork-plugins\dsh-agent-teams`，完整保留上游运行源码、测试、构建脚本和资产。当前安装为 `0.1.31-dsh030rc1.1` 的 `link:` 依赖，指向 `build.cmd` 从隔离工作副本生成的 `.build/fork-plugins/agent-teams`；`fork-plugins\releases\archive\nanmicoder-dsh-agent-teams-0.1.20-dsh017rc1.3.tgz`（SHA256 `8CCAA66D5E026DBED6363CA569B25BB8D4869E931BD92DC495458175C151980A`）只作历史归档。该 package 标记为 private，禁止用上游 npm scope 发布；更新须在 Host 停止后重新运行 `build.cmd`。

Windows 的 `build.cmd` 现在通过 `scripts/fork-plugins-build.ts` 把四个 fork 插件（AgentTeams、Context、Subscriptions、AetherShell）与 workspace 的 `@deepseek-ai/dsh-llm-cc-pool` provider bundle 全部以本地 `link:` 安装到 `profiles\web`：Subscriptions 和 AetherShell 由 staging 直接编译，AgentTeams 与 Context 复制到 `.build/fork-plugins/work/<id>/` 隔离副本后运行各自的 `build`（Context 构建时从 plugin-local install 解析 `zod` 等开发依赖，staged manifest 保留运行时 `zod`），`llm-cc-pool` 从根构建产物复制。全新 clone 无需手工 tgz，也不读取提交的插件 `lib/`；Host 在 3080 监听时脚本会在修改 profile 前拒绝执行。

fork artifact 随 Git 提交，同事不依赖这台机器的外置 `.local-plugins-src`。保留当前与仍被已安装 profile 引用的制品及校验值，历史制品也可从 Git 历史恢复。

必须保留的 fork 行为：

1. 保留上游 v0.1.19 的原子 roster/DAG 创建、仅启动 ready member、改名工具成员恢复、repair scope、任务修订、next-step 协调、陈旧消息抑制、attempt 校验、退休成员清理、安全 reassignment 与任务纠正；v0.1.20 只更新上游文档。
2. RC.1 发行路径使用 awaited `agent/created`、`Session.ownEvents()` 与统一 Host delivery adapter；legacy setup 和旧 Host Queue 形态只保留为回归 fixture，不构成发行兼容声明。
3. Team 内部队长指令、scheduler assignment、peer delivery 和 mailbox recovery 使用 Host Queue/Steer 规则，来源为 `agent-teams-host`；fork 不再重复维护最近-step 或退休成员策略。
4. Client 使用 `uiConversation`、`uiWorkspace` 的 projection refresh 与 `[data-composer-input]`；Host capability 层保持 14 个 Captain 工具和 4 个成员工具稳定。development dependency、完整 DSH override cohort 与 lockfile 固定为 `0.2.3-alpha.3`，Cordis `4.2.0-alpha.2` 与 Schemastery `3.20.0-alpha.2` 取宿主 vendored 版本，`react` peer 放宽至 `^18.2.0 || ^19.0.0`；peer 范围枚举 `0.2.3-alpha.3`、`0.2.3-alpha.2`、`0.2.2-rc.1`、`0.2.1-rc.2` 及更早版本，`compatibility.json` 推荐仍为 `0.2.2-rc.1`，`0.2.3-alpha.3` 与 `0.2.3-alpha.2` 为 preview 目标（alpha 不能作为推荐宿主）。
5. 普通 captain 不驻留时，成员报告和 team 操作必须先通过 Session Controller 的 `resolveAgent`（兼容旧 Host 时用 `ctx.agents.resume`）恢复**原 `captainSessionId`**；恢复后校验返回 Agent id，不一致即失败。禁止用 `sessionController.create`、caller cwd 或硬编码 `agentPreset: 'standard'` 伪造驻留：`create` 对已开始 turn 的 Session 会 mint 新 id，导致原 captain 永久找不到。Captain Session start 会重投 durable mailbox，成功逐条 ack，失败记录及后缀释放 delivery lease。Lineage 解析遇到不可读的中间 header 时保留已解析前缀但不得缓存为完整 ancestry；否则多级 fork 会在进程生命周期内失去 lead 身份。
6. Windows directory rename 使用独立的 5 次重试预算；构建清理目标用跨平台 `basename()` 校验。
7. `readUnreadMailbox()` 使用只保留 pending 消息的 256-entry / 8 MiB 有界 LRU，并以 `dev/ino/size/mtimeNs/ctimeNs` 检测文件替换；lease 每次按当前时间重算，append/claim/release/ack/archive/remove 成功后精确失效。完整历史读取和磁盘 JSONL 字节格式不变。
8. Host 活动取数同时接受两种客户端：fork 无参数请求保留完整字段和 captainInbox，`captainSessionId`/成对 `teamCaptainSessionId`+`teamId`/`detail=1` 在 activity/mailbox 装配前过滤，畸形 scope/detail 查询在扫描前返回 400；上游 v0.1.31 客户端改发 `session=<captain>&summary=1`，Host 同样识别，并以 `writeJsonWithEtag` 复核未变化轮询。摘要保留全部任务结构，staged 计划的长说明与 execution prompt 在 summary 下仍保留；归档只读。Client 侧的 per-scope 行替换、validator/tag 失效、archive 保留、hidden 暂停与 visible 立即刷新由上游控件拥有；后续合并不得在 Host 侧删掉 fork 的 scope/detail 参数或 `400` 语义。

9. 只有明确 captain/team 对且不含 Captain 发现请求时，在原有 live/archive 目录枚举后先按 team id 过滤，再读取 `team.json` 并重新校验记录 id 与 captain。保留目录顺序、目录错误传播、目录类型过滤和旧 id；Captain 发现仍读取全部团队。Host 与面板复用按 assignee 精确值分组的任务索引，保留任务顺序、首个运行任务、完成数、removed roster、模型选择和详情；缺失 assignee 与显式空值不同。索引只跟随当前输入，不引入跨请求状态缓存。

10. `state.ts` 的 `atomicWriteText` 在临时文件改名前、以及 Windows 直接覆盖回退中，都先 `FileHandle.sync()`，断电后不会留下长度正确而内容全零的 `team.json` 或 mailbox。`findTeamByCaptain`、`findTeamByParticipant` 与 capability 的 `currentTeam` 扫描工作区时跳过 JSON 或结构损坏的团队，并按目录与原因以 `DSH_AGENT_TEAMS_UNREADABLE_TEAM` 进程警告提示一次；按 team id 直接读取仍抛错，I/O 错误照常传播。2026-10-04 崩溃零填充了一个 3 MB `team.json`，该工作区每次插入收件箱消息后回合都以 JSON 解析失败结束。回归为 `capabilities.test.mjs` 的 unrelated unreadable team 用例（旧实现返回 JSON 错误）与 `verify.mjs` 的 zero-filled 查找检查。该修复随 `0.1.20-dsh017rc1.3` 发布；插件目录依赖须按锁文件对齐到 `0.2.1-rc.2` 后再构建（本机 pnpm store 已有时可 `--offline`），否则客户端类型检查失败。

11. 成员已完成一轮且 activation 已释放时，任务派发失败必须退役旧 member session（retired index）并 fresh spawn 同一成员继续当前 attempt，不得把任务回滚成 `pending attempt N`；所有 dispatch 失败持久化 `spawnError`。scheduler 采用 task-first：有 ready task 时先派任务，未读 mailbox 不得饿死任务；未到达成员的派发失败不膨胀 attempt。保留 mailbox durable 重试、retired 拒绝与旧 attempt 证据恢复。

12. 0.2.3-alpha.2 的成员创建与停止：上游 v0.1.31 已按 `treeBoundary(runtime)` 判断代际——树管理器存在（0.2.2-rc.2+，含 0.2.3-alpha.2）时提交扁平激活 spec 并走 `manager.deliverToMember`，否则保留嵌套 `request` 与旧 delivery 适配器；定向停止只 join/dispose 所选创建分支，不得改用会关闭整棵树准入的 `drainDescendants`。fork 在其上优先走宿主 `Symbol.for('dsh.subagent.startAgentTeamsMember')`——它是唯一不套用用户全局子代理模型覆盖的创建入口，成员路由因此保持用户声明的例外。`BrowserRequestGate` 改用 `auth: 'required'` 交给 0.2.3 宿主自身的路由鉴权（插件 fiber 不得调用 `Connection.admit()`；0.2.2 及更早仍由插件回写 401/403/503 JSON 与 `no-store`）；血缘只读 Session header，不使用已移除的 `isOwnedBy`/`roots()`。0.2.3-alpha.2 目标要求宿主为 fork 重建版本（恢复 `packages/subagent/subagent/src/internal.ts` 的 `dsh.subagent.deliverPrompt` 与 AgentTeams 成员入口）；未经 fork 重建的上游 0.2.3-alpha.2 宿主会在挂载时显式失败，不降级成员投递。该宿主的 PTC 默认程序格式同时变为 scoped REPL（禁止顶层 `return`，模型只看到 `inspect()` 输出）；插件产品代码不解析程序文本，测试与 fixture 按 `ctx.ptcRuntime.programFormat` 生成程序。

**Preservation rule.** 保留 cold-member fallback spawn、task-first 调度与 `spawnError` 可见性；不要恢复“投递失败静默回滚 pending”或 mailbox 优先饿死 ready task 的行为；成员创建必须优先走 `startAgentTeamsMember`（无该入口的旧宿主才退回普通 `startActivation`），成员停止不得改成树级 drain。

**Focused verification.** `fork-plugins/dsh-agent-teams` 的 `pnpm verify`（含 `scripts/harness-compat-tdd.mjs` 的两代激活与成员停止回归、`scripts/web-routes-verify.mjs`、release/README 元数据、`scripts/lifecycle-verify.mjs` 的 modern/delivery 变体与 `scripts/stress-verify.mjs`）、`pnpm typecheck` 与 `pnpm build`。

AgentTeams 的 `scripts/activity-state.perf.mjs` 使用 27/58 个合成团队、1,500/2,600 个任务。请求一个团队摘要时，live 响应由约 2.865 MB 的全量结果降至 10,416 字节，归档由约 5.003 MB 降至 8,458 字节；所选团队的 56/45 项任务完整保留，详情仍可单独读取。明确目标预筛选的构建产物对照每版各启动三个 Node 进程，按相同 case 顺序温热文件/邮箱缓存：live target-summary 为 `[20.27, 19.20, 20.16]` → `[1.12, 1.37, 1.38]` ms，中位数 20.16 → 1.37 ms；archive 为 `[37.28, 37.88, 39.56]` → `[1.45, 1.38, 1.30]` ms，中位数 37.88 → 1.38 ms。结果字节数及任务数相同，Captain 发现仍承担扫描成本。该测量覆盖命名目标的组件读取，不代表整页或模型延迟。成员分组另用 3×12 与 8×256 的合成单团队验证；参考算法访问次数只作复杂度对照，不作旧产品计时，包含邮箱 I/O 的单团队装配未显示稳定耗时收益。离线 verify、类型检查、兼容/HTTP/生命周期验证及旧 consumer 负对照构成后续合并的验证入口。

`.local-plugins-src\...dsh012.2/.3/.4` 只是历史解包产物，不能再当维护源。以后用 `git subtree pull --prefix=fork-plugins/dsh-agent-teams https://github.com/NanmiCoder/dsh-agent-teams.git <tag> --squash` 获取精确官方发布，再在 fork 内重放和验证上述行为；不得用 npm install 覆盖 subtree。

本 fork 以 `v0.1.31` 生成 `0.1.31-dsh023a3.1`。上游拥有 scheduling、tree-manager delivery、next-step delivery、retired-member cleanup、repair scope、task correction 与成员模型选择/fallback；fork 保留 RC.1 source/导航适配、冷 Captain mailbox 恢复、有界 unread mailbox projection、成员创建豁免（`startAgentTeamsMember`）、路由鉴权分层、可解析的既有 scope 取数，以及上述活动状态读取策略。后续上游发布先按行为测试去重，再提升 subtree 基线和私有版本；profile 始终以 `link:` 安装源码构建的 staging 副本，而不是打包产物。

### Local Context package

维护真源位于 `fork-plugins/dsh-context`，当前源码为上游 `v0.87.2` 加 fork 复写后的 `0.87.2-dsh023a3.1`；真实 profile 由 `build.cmd` 从 `.build/fork-plugins/work/context` 隔离副本构建并以 `link:` 指向 `.build/fork-plugins/context`，源码改动后重新运行 `build.cmd`（或手动运行 `scripts/fork-plugins-build.ts`）并重启 Host；仓库中提交的 `lib/` 不参与 staging。`fork-plugins\releases\archive\dsh-context-0.55.0-dsh017rc1.3.tgz`（SHA256 `255BA7AA6B84DA2F1301CD7786A2DDBC39AEE0A69BC731547B464B5D32B7B27D`）只作历史归档。上游 v0.87.2 是一次大改写：`contextTimeline` 以 `headOnly` 边界折叠并声明 `wire.summary: false`，detail 集合改由 facts/history/delta 路由分页提供，`detailShadow` 维护每会话 live 折叠，价格书与 USD 计算移到宿主侧的 `shared/pricing.ts`，`TIMELINE_STATE_VERSION` 为 47；同一版本起源码与测试不再保留注释（`AGENTS.md` 要求 comment-free，仅 fork notice 例外）。兼容矩阵涵盖 `0.2.3-alpha.2` 与 `0.2.3-alpha.3` 基线（`package.json` 的 `engines.dsh`/peers/`dshReleases`、`tests/baselines.ts` 与两个 CI workflow 的 tag 列表同步），`react`/`react-dom` peer 放宽至 `^18.3.1 || ^19.0.0`，`0.2.3-alpha.3` 记录 `ui-primitives/src/client` 路径迁移与 Cordis `4.2.0-alpha.2`。本地把 `zod` 固定到 registry 使用的 `4.6.6`（其 `_zod.version` 参与类型同一性，漂移会让 `register()` 拒绝全部 projection）；开发依赖仍按 `tests/compat/bundle.spec.ts` 的要求钉在最低受支持宿主 `0.2.0-rc.2`，运行期同时支持声明的六个宿主版本（`0.2.0-rc.2`、`0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.3`、`0.2.3-alpha.2`、`0.2.3-alpha.3`），缺少新读取面时回退旧的 detail 折叠。

**Agent head 与摘要外投影（fork 行为，2026-11-26 重写）。** 0.2.3 的 Session 控制流只携带摘要 key，带 `wire.live: false` 的单元（如 `turnOutline`）不出现在变更流；上游把 `contextPressure`/`contextBreakdown` 标为 summary-excluded，`contextTimeline`/`contextHeaders`/`contextActivity` 也已 `wire.summary: false`，因此未打开会话的 detail 视图只能按需读取。`host/headViews.ts` 的 `HEAD_VIEW_KEYS` 在自有 `head: true` 读取与批量 `api/dsh-context/heads` 路由上一并返回 `pressure`/`breakdown`/`usage`：live 会话走 `sessionProjections.snapshot(session, HEAD_VIEW_KEYS)`，非 live 会话走同一个 `observeSessionMetadata` stat 的 `projections`（零日志 I/O）。`client/agentHeads.ts` 解析为 `AgentHead` 并按行活动时间缓存（`headOf(id, updatedAt)`），`client/agentTree.ts` 把视图并入目录行值（行值优先），使未打开子会话仍保留 token 锚点与 composition 分区；head 读不到时仍回退到目录行推导的 ring。注册改为 `await` 并由上游 `createDetailGate` 保留 ready handle（registry 级 `stateOf` 只作旧宿主回退），fork 的 `projectionHandle.ts` 读取模块已退役。**Preservation rule.** 不要让 agent 图重新依赖目录行里的 `contextPressure`/`contextBreakdown`，也不要让 `head: true` 重新整份读取日志；读取面必须保持“handle 优先、registry 级读取仅作旧宿主回退”。**Focused verification.** `corepack pnpm@11.9.0 exec vitest run tests/host/headViews.spec.ts tests/host/headsRoute.spec.ts tests/host/detail.spec.ts tests/host/detail-cold.spec.ts tests/client/agentHeads.spec.ts tests/client/agentTree.spec.ts tests/client/fleetModel.spec.ts tests/client/components/agentGraph.spec.ts --coverage.enabled=false`。

**已存会话的 detail 读取（fork 行为，2026-11-26 重写）。** `host/detail.ts` 的冷会话 head 读取只做一次 `observeSessionMetadata` stat（header + 缓存的 `contextTimeline` head 与三个 head 视图），不读日志。普通 detail 读取只折叠 `sessionQuery.readWindow` 的有界尾窗（400 事件），窗口不是整份日志时把 payload 标为 `partial: { fromSeq }`；只有显式 `full: true` 折叠完整日志。缺少 metadata 面的旧宿主保留带 revision 键的整份观察与 payload 缓存。上游 v0.87.2 的 `contextTimeline` 状态已是 head-only，`session_projcache` 状态行不再能重建 detail，因此 fork 原有的“从投影检查点直接构建 detail”一级已退役；不要为了恢复它改回完整状态折叠。客户端冷启动走上游 facts/history 分页，因此 `partial` 是路由级保证（head 与 detail 调用方），当前 UI 不再显示“仅加载最近历史”横幅。**Preservation rule.** 不得把非 live 会话的普通 detail 读取改回无条件整份观察；head 读取必须零日志 I/O；`full: true` 是唯一的整份读取。比较基准是 `tests/host/detail-cold.spec.ts` 的计数断言（metadata 1 次、head 读不触碰 `observeSession`、窗口读 1 次、整份读按 revision 复用）。**Focused verification.** `corepack pnpm@11.9.0 exec vitest run tests/host/detail.spec.ts tests/host/detail-cold.spec.ts tests/host/detailShadow.spec.ts tests/host/fold-split.spec.ts --coverage.enabled=false`。

**wire 代际复用（fork 行为）。** `host/timeline.ts` 的 head/inline 两套可见 key 集合判断新状态的 generation-visible 输入是否全部引用相等，是则复用上一份 wire 值，靠 registry 的 `Object.is` 抑制 schema 校验与 `session/projection` 发布。上游的 headOnly 折叠已经让状态在折叠期有界，并让每个 wire 值在 serve 期按窗口裁剪，因此 fork 原有的“视图时边界 clamp”已退役；低开销边界值仍是普通 Cordis 配置：真实 profile 停机升级后使用 `maxRequestSteps: 300`、`maxKeptTurns: 60`、`maxEvents: 100`、`maxNodes: 400`、`maxArchiveNodes: 100` 和 `maxFileOps: 100`；`maxCommands`/`maxCommandChars` 沿用上游默认 `400`/`4096`。这些上限只缩小 Context 派生展示，不修改 Session 历史。**Preservation rule.** 新的可见输入必须加进 `HEAD_WIRE_KEYS`/`INLINE_WIRE_KEYS`；两次同状态调用仍须返回两个不同值。

私有构建保留经官方文档核对的 GPT-6 Astra/Sol、Claude Opus 5.5/Fable 5.1 与 Cursor Grok 4.7 标准速度 API 等值价格（`shared/modelPricing.ts`，来源与假设见 `fork-plugins/dsh-context/docs/model-pricing.md`）：`shared/providers.ts` 把 `codex`/`claude`/`grok`/`cursor` 解析到官方 vendor，`shared/pricing.ts` 先查参照价再查 models.dev 书（参照价以 `via: 'reference'` 计价），`host/cost.ts` 在价格书未就绪时仍按参照价给出 USD（`ready: false` 但 `usd` 已知），`host/foldMetering.ts` 按整次请求 prompt 大小把费用记进 `long` 分组。`long` 分组必须在 wire、投影 state schema、宿主聚合（`host/overviewAggregate.ts`）、Client 工具提示和总 token 统计中全程传递；请求超过阈值却没有长上下文档位时按未定价处理。费用不是订阅账单。定向价格与界面测试、投影兼容测试、构建包 smoke，以及四个价格/费用模块的 100% 覆盖率是维护检查。

Windows Web profile 的 Context 内存修复升级备份位于 `C:\Project\deepseek-harness-data\profile-backups\context-memory-20260927-200916`，当时版本为 `0.55.0-dsh017rc1.3`（已由 `0.87.2-dsh023a2.1` 取代）；定价升级的旧备份 `context-pricing-20260927-063430` 继续保留。

工具归属追踪的存活期问题（只保存读取者 fiber 名、解包 traced proxy、卸载时还原 `register`、缺失 reader 时按调用栈解析包名）在上游已经等价实现并带回归测试，本 fork 不再单独维护该补丁；其余隔离内存结论仍见[插件维护记录](fork-plugins/dsh-context/FORK_MAINTENANCE.md)。Windows 端到端切换验证曾针对 `0.55.0-dsh017rc1.3` artifact；`0.73.0-dsh021rc2.1`（2026-10-18）、`0.78.2-dsh021rc2.1`（2026-10-31）、`0.78.2-dsh022rc1.1`（2026-11-07）与 `0.87.2-dsh023a2.1`（2026-11-26，上游 v0.87.2 + 0.2.3-alpha.2 基线、宿主侧参照价、head 视图与有界冷 detail）以 link 安装并通过隔离与真实 profile 启动验证。后续插件源码改动须重新运行 `build.cmd` 并重启 Host，不得依赖或改写仓库中提交的 `lib/`。

### Local Subscriptions package

维护源码位于 [订阅插件](fork-plugins/dsh-plugin-subscriptions/README.zh.md)。2026-10-18 起真实 profile 以 `link:` 指向 `build.cmd` 的 staging 目录 `.build/fork-plugins/subscriptions`（源码在 `fork-plugins/dsh-plugin-subscriptions`，版本 `0.9.4-dsh030rc1.1`）；2026-10-17 的启动 manifest 与 257 个安装文件核对对应上一代 [`.33` 制品](fork-plugins/releases/archive/dsh-plugin-subscriptions-0.9.4-dsh017rc1.33.tgz)，其 SHA256 由[同名校验文件](fork-plugins/releases/archive/dsh-plugin-subscriptions-0.9.4-dsh017rc1.33.tgz.sha256)固定；[`.32` 制品](fork-plugins/releases/archive/dsh-plugin-subscriptions-0.9.4-dsh017rc1.32.tgz)保留为更早代次。`.32` 修复组织策略的重启恢复，`.33` 修复续接状态 IO 的有界等待。当前安装状态、已验证范围与保留差异由[实现状态](fork-plugins/dsh-plugin-subscriptions/docs/claude-implementation-status.md)拥有；不能从源码版本推断任何运行进程已经更新。

Windows Web profile 启用 `llm-subscriptions`，保留 `rateLimit.wait: false`，并把 `continuationStateDeadlineMs` 设为 `10000`、`continuationStateLockTimeoutMs` 设为 `2000`。这两个字段只在本机外置 profile 生效，插件默认是 `5000`/`2000`；解析器仍把 deadline 抬到 lock 输入 + 2000 ms，仅为兼容既有配置，两个值都不再结束等待或拒绝请求（等待只由调用方取消或插件销毁结束），修改后必须重启 Host。 源码在 staging 前须通过插件测试套件、实际安装目录的接口与 UI 开关检查；2026-10-30 复核的当前源码套件为 1932 项，全部通过（0 失败、0 跳过）；978 项是 2026-10-11 的历史记录。已验证的图片处理保持：21 张历史图片中原有 16 张超出多图尺寸上限，请求版本的长边均不超过 2,000 像素，原 Session 和附件摘要保持不变。2026-09-26，固定源码包的 506 项无密钥测试通过；隔离 Web profile 与真实 Web profile 均在随机本地端口启动，认证页面返回 HTTP 200，页面包含 Subscriptions 客户端资源。真实 Profile 的 Codex 状态接口识别到两个已存账号，默认账号的用量查询通过并刷新过期访问令牌；另一个账号及真实模型请求尚未验证。旧 profile patch 备份位于 `C:\Project\deepseek-harness-data\diagnostics\profile-backups\pre-subscriptions-enable-20260926`。

**0.3.0-rc.1 重定（2026-12-13）。** 源码候选重定为 `0.9.4-dsh030rc1.1`：所有 `@deepseek-ai/dsh-*` peer 与 development dependency 为 `0.3.0-rc.1`，Cordis `4.2.0`、schemastery `3.20.0` 与 React `19.3.1`，`engines.dsh` 为 `0.3.0-rc.1`。测试迁移至 `@deepseek-ai/dsh-session-store` 与 `test/live-session.ts`（`SessionData` / `@deepseek-ai/dsh-session-data-persisted` 生命周期），并移除与 published cohort 冲突的 2 条 `tsconfig.json` 声明路径。插件源码套件 1979 项通过（0 失败、0 跳过）。

**0.2.3-alpha.3 重定（2026-12-05）。** 源码候选重定为 `0.9.4-dsh023a3.1`：所有 `@deepseek-ai/dsh-*` peer 与 development dependency 为 `0.2.3-alpha.3`，Cordis `4.2.0-alpha.2`、schemastery `3.20.0-alpha.2` 与 React `19.3.1`，`engines.dsh` 为 `0.2.3-alpha.3`。客户端导入与 `tsdown.client.options.mjs` externals 切至 `@deepseek-ai/dsh-client-ui-primitives/client` 与 `@deepseek-ai/dsh-client-ui-slots/client`；测试 fixture 切至 `@deepseek-ai/dsh-tool-registry-native`，并在 jsdom 拆卸时排空 React 19 的 `setImmediate` passive-effect 队列。插件源码套件 1961 项通过（0 失败、0 跳过）。

**0.2.3-alpha.2 重定（2026-11-26）。** 源码候选重定为 `0.9.4-dsh023a2.1`：所有 `@deepseek-ai/dsh-*` peer 与 development dependency 为 `0.2.3-alpha.2`，Cordis `4.2.0-alpha.1` 与 schemastery `3.20.0-alpha.1`（均与本检出 vendor 一致），`engines.dsh` 为 `0.2.3-alpha.2`。宿主 API 适配：`LlmError` 构造器只接受内置失败码，插件自定义码（含 `CLIENT_VERSION_UNSUPPORTED`）改经 `src/llm-error.ts` 的 `pluginLlmError`（即 `LlmError.fromFailure`），两个需要 `instanceof` 的错误类改继承 `PluginCodeError`；`ImageRequestTarget` 的 `maxBytes` 拆成硬上限 `maxImageBytes` 与偏好目标 `imageTargetBytes`；`useAnchoredPosition` 随宿主改用 CSS 锚定而移除，用量面板改由 `src/client/anchored-panel.ts` 自持定位（客户端 bundle 无样式表管线）；新出现的宿主 peer（`dsh-error`、`dsh-scope`、`dsh-agent`、`dsh-session`、`dsh-http-proxy`、`dsh-system-prompt`、`dsh-user-approval`）因 `autoInstallPeers: false` 列为开发依赖。插件源码套件 1950 项通过（0 失败、0 跳过）。

**Preservation rule.** 插件自定义失败码不得改回 `new LlmError(...)` 构造，也不得把 `CLIENT_VERSION_UNSUPPORTED` 换成宿主的 `CLIENT_UPGRADE_REQUIRED`（后者表示“列出的 DeepSeek 模型需要更新客户端”，证据不同）；图片目标的两个字段、面板定位模块与新增的开发依赖按 [订阅插件维护记录](fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md)的对应分节保留。

**Focused verification.** 插件目录内 `node node_modules/typescript/bin/tsc -p tsconfig.test.json --noEmit`、`pnpm build`、`pnpm test`；仓库根 `node_modules/.bin/tsx scripts/fork-plugins-build.ts --dsh-home <home> --port <port>` 的 staging 结果单独记录。

**Claude 续接状态 FIFO 队列（fork）。** 续接状态文档（`salt.json`、`spans.json`、`identity-generation.json`）的进程内等待是真正的 FIFO 队列：调用按到达顺序等待前序操作真实结算后才运行，等待只由调用方取消（`AbortSignal`）或插件销毁结束；`continuationStateDeadlineMs` 仅为建议性计量，永不按时间结束等待或拒绝请求，`continuationStateLockTimeoutMs` 仅为锁退避与租约输入，活着的跨进程持有者会被等待，过期租约仍按原策略接管。身份转换锁（`identity-generation.json.transition`，没有调用方信号）本轮仍使用有界的 `withStoreLockOwned`，并发身份变更可在锁预算内失败关闭式拒绝。请求边界上，排队或等锁期间的取消表现为 `ABORTED`（不是 `LOCAL_CONTINUATION_STATE_UNAVAILABLE`），且不产生 Messages、令牌或托管设置调用。

**Preservation rule.** 保留 FIFO 到达顺序：中途取消只移除自己的位置，不得把队尾推进到未结算的前序操作之前；排队阶段取消不得产生文件 I/O；已开始的操作在调用方取消后仍须等其真实结算，下一个调用方必须读到其已提交文本；`close()`/dispose 必须唤醒排队者并取消锁等待。不得重新引入按时间拒绝请求，不得对 durable `pending.active` 排队（跨进程只能 fail-closed），也不得把请求边界的取消改回状态不可用。

**Focused verification.** `node --import ./test/isolate-home.mjs --import tsx/esm --test lib-test/test/claude-continuation-queue.spec.js lib-test/test/claude-store-lock-wait.spec.js lib-test/test/claude-salt-store.spec.js lib-test/test/claude-span-store.spec.js lib-test/test/claude-continuation-integration.spec.js lib-test/test/claude-continuation-resume.spec.js lib-test/test/claude-request-id.spec.js lib-test/test/claude-atis-header.spec.js lib-test/test/claude-atis-lifecycle.spec.js lib-test/test/model-config-presence.spec.js lib-test/test/store-lock.spec.js` 覆盖 A/B/C 中间取消回归、无超时提交、取消/销毁、跨进程锁等待与身份/ATIS 顺序；随后 `npm run build` 校验 `lib/` 产物。

更新时使用 `git subtree pull --prefix=fork-plugins/dsh-plugin-subscriptions https://github.com/V1ki/dsh-plugin-subscriptions.git <tag> --squash`，再重放 `fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md`。真实 profile 始终以 `link:` 指向 `build.cmd` 从源码生成的 staging 目录，禁止 npm latest 直接覆盖。

`build.cmd` 的 subscriptions 维护计划已退役：`fork-runtime/subscriptions-maintenance/plan.json` 连同候选清单与阶段状态（固定 `.33` 制品、旧 profile 文件 SHA256）已删除，旧状态备份在 `C:\Project\dsh-validation\landing\retired-subscriptions-maintenance`。没有 `plan.json` 时 `build.cmd` 走普通构建分支（`if not exist ... goto :ordinary_build`）：它仍会执行根构建并调用 `scripts/fork-plugins-build.ts`，把四个 fork 插件与 `llm-cc-pool` 重新 staging 并链接进 web profile，因此会修改 profile；不要把普通构建当作不触碰 profile 的操作。将来要安装新候选时按普通 staging 流程重新构建，不要在旧计划上改哈希继续用。

订阅插件暂不整体升级：上游 v0.9.5–v0.9.9 的主体是 Claude 传输层（prompt-cache TTL、32MB 图片预算）与 provider 路由重写，而本地 Claude 线已经过针对性调优并有自己的回归，整包导入会把这些改动推平。2026-10-18 的三方比对确认：换行重试之外的候选补丁要么本地已等价实现（pool 耗尽错误已按真实失败原因归类并带最早恢复时间），要么不适用于本地代码（Codex 推理档位里没有 `ultra`）。已挑入的只有 catalog-store 的 Windows 重命名重试（上游 #129）。后续如需 Codex 重置额度、模型目录缓存、显示名等特性，逐条按补丁挑入，不做整包替换。

本地优化包含 timeline fold 字段级 copy-on-write 与 dirty retention trim（上游 `ensure([...])` + `trimState` 已等价实现）、恢复态首个 wire value 的 bounds clamp（含命令日志）、按 wire 代际（slim head / inline）判断可见输入后复用上一份 wire 值的缓存，以及价格相关界面。`/context` modal 的惰性订阅与用 V3 `system/message` 为 header epoch 计价两项已退役：前者由上游稳定的 hook 顺序取代，后者的上游契约明确 header epoch 只折叠元数据，`systemTokens` 只从缓存 v1 行读取，重复计价会让同一 epoch 出现两个来源。真实 profile 停机升级后使用 `maxRequestSteps: 300`、`maxKeptTurns: 60`、`maxEvents: 100`、`maxNodes: 400`、`maxArchiveNodes: 100` 和 `maxFileOps: 100`；`maxCommands`/`maxCommandChars` 沿用上游默认 `400`/`4096`。这些上限只缩小 Context 派生展示，不修改 Session 历史。

更新时使用 `git subtree pull --prefix=fork-plugins/dsh-context https://github.com/bowenliang123/dsh-context.git <tag> --squash`，再逐项重放 `fork-plugins/dsh-context/FORK_MAINTENANCE.md` 所列行为。不得用 npm latest 直接覆盖真实 profile。

### Retired ChatGPT preset

2026-11-07 起 fork 不再提供 `chatgpt-dsh` Agent 预设及其 `chatgpt-subagent-preset` 选择器：模板、种子脚本与测试一并删除。已有 profile 升级时须在 Host 停止后删除 `profiles\web\cordis.patch.yml` 中的 `preset-chatgpt-dsh` 与 `chatgpt-subagent-preset` 两行，以及 `profiles\web\chatgpt-subagent-preset.cjs` 与 `.agent-presets\chatgpt-dsh`；`agent-preset-registry` 的 `selectedDefault` 不得指向 `chatgpt-dsh`。日志中记录了 `chatgpt-dsh` 的会话仍可阅读，但恢复运行会因预设缺失被拒绝。**Preservation rule.** 上游合并不得重新引入该预设或选择器。

`bounded-subagent-provider.cjs` 仍在磁盘但没有 profile 引用。它是 dormant 历史文件；Alpha.2 的 `dsh-subagent.maxActiveSubagents` 已统一拥有 continuable child 并发限制，无需重新插入另一套 provider 包装。

### Isolated process workers

Profile 注册 `dsh-sdk-process-raw` 和 `subagent_process`：SDK profile、独立 `dshHome=C:/Project/deepseek-harness-data/process-workers`、`deepseek-official/deepseek-v4-flash`、`maxTokens=65536`、每 worker 4096 MiB heap、one-shot、非 background、`maxDepth=provider-managed`。Alpha.2 的 Host Subagent runtime 使用官方默认 `maxActiveSubagents: 8` 与 `maxDepth: 1`；外置 one-shot worker 不占 continuable child pool，且 worker sessions 不进入主 `sessions`。

`process-workers\profiles\sdk\cordis.patch.yml` 中失效的旧 `memory-admission` row 已于 2026-09-04 删除；`local-memory-watchdog` 和其余 worker 配置保留。Subagent 并发上限由 Alpha.2 的 Host runtime 与设置页统一管理。

### Diagnostics

`diagnostics\memory-watchdog.ndjson`、`supervisor.log` 和 Node reports 是故障证据。旧 supervisor 行可能记录历史 restart，不能用旧行判断当前行为；当前脚本的新行以 `restart=disabled` 为准。日志当前没有自动轮转，维护者只能针对已确认的具体文件人工归档，禁止对 DSH_HOME 运行宽泛递归清理。RC.1/profile/plugin/preset 的阶段备份位于 `diagnostics\profile-backups\pre-rc1-20260904-015259`、`pre-agentteams-rc1-20260904-022034`、`pre-chatgpt-preset-rc1-20260904-022706`、`pre-plugin-upgrades-rc1-20260904-023206` 与 `pre-agentteams-rc1.2-20260904-024212`；均不含 Session 或附件。

`diagnostics\deleted-*-artifacts-*` 与 `validation-web-full-partial-node-modules-*` 是上游删除包的可恢复构建残留，不是 Session。清理前仍需解析绝对路径并与 sessions/attachments/storages 分离。

#### Memory ownership verification

普通 Windows `run.cmd` 通过 `fork-runtime/diagnostics/cordis.patch.yml` 自动插入内存探针；默认只保留低成本的 30 秒指标 tick、匿名 WeakRef 生命周期与 GC 年龄、活跃历史规模和退出解绑，连续分配采样与低堆时最多两次快照必须用 `DSH_MEMORY_RECORDER_SAMPLING=1`／`DSH_MEMORY_RECORDER_SNAPSHOTS=1` 显式开启，配置、输出上限与解读以[诊断 README](fork-runtime/diagnostics/README.zh.md)为准。合并上游不得恢复只有内存数量、没有分配调用栈与 GC 证据的启动方式。聚焦验证为 `scripts/fork-memory-lifetime.spec.ts`、`scripts/fork-memory-recorder.spec.ts`、Windows 启动器测试及独立数据目录下的真实 Web 启动。此探针不修改 Session 格式、不开放 Inspector TCP 端口、不替代 watchdog，也不自动重启。

2026-09-27 的完整堆引用分析将主要累积归因于 Context 工具归属恢复回调：248 个已销毁 Agent/Session 被长期持有，条件 WeakMap 图模型中约占 10,265 MiB。`0.55.0-dsh017rc1.3` 的真实服务去重与 jobs-local 的中性调度上下文分别修复该引用链和共享任务到期 timer 的旧 Agent 留存；合并上游必须保留下面矩阵中的行为与回归，或验证上游提供等价实现后再移除 fork 补丁。

修复后的诊断实例运行约 3 小时 40 分钟：记录到的 JS 堆最高 2.50 GiB、最后 1.49 GiB，RSS 最高 5.81 GiB、最后 4.29 GiB；已销毁但仍存活 Agent 最多 15 个、最后 4 个，中间曾回到 0。增长快照中的 Context 恢复数组从旧事故的 82,602 项降至 1 项，jobs-local 到期 timer 不携带 Agent 异步上下文。两轮负载并非固定输入基准，引用图字节估算也不等于 RSS 回收量。

外置 `diagnostics\start-dsh-memory-debug.ps1` 使用原 Web profile，启用仅回环的 Inspector、连续 1 MiB 分配采样、30 秒所有权/GC 汇总和 Node reports。完整基线与一次 2 GiB 增长快照只在明确授权后采集；增长快照要求实际堆不超过 3 GiB 且 RAM、磁盘满足预算。高堆快照会暂停 Host 并大幅增加 RSS，不能在接近 watchdog 阈值时自动重复。该诊断工具不属于普通 `run.cmd` 或 Mac 安装器，也不是后台自动重启机制。

本机证据位于 DSH_HOME 下的 `diagnostics\incident-47176-2026-09-26T23-57-57-126Z` 和 `diagnostics\run-10072-20260927-analysis`。原始快照、数字索引与分配剖面包含私有运行内容，只保留在本机，不提交到 Git；维护文档仅记录汇总、机制和验证规则。

#### Deferred memory findings

本轮为降低后续上游合并成本，暂缓以下两项源码修改；它们不是本 fork 已实施的补丁，不得在合并时按“保留修复”重新添加。只在新证据显示其成为主要占用，或上游提供可验证修复时重新评估。

| Finding | Measured scope | Maintenance decision |
|---|---|---|
| Node 内置与 profile 依赖中的两份 Undici 共享 timer 保留请求异步上下文 | 增长快照中合计约 83.63 MiB、两个已销毁 Agent | Agent 留存已由 [Agent initiator 弱引用](#agent-initiator-weak-reference)切断，timer 仍保留其 frame；暂缓依赖和 transport 补丁，上游替代须覆盖两份实现，并保持认证、订阅账户选择和 Agent 归属，不能清空整个 fetch 调用链的上下文 |
| `DomainFacility.open()` 的 `onClosed` 共享闭包保留启动 `loadAll()` 快照 | 当时额外约 11.42 MiB；当前表与旧快照合计约 224.12 MiB，其中约 196.96 MiB 为共享 payload | 暂缓源码补丁；覆盖、删除记录后的 WeakRef/GC 复现已保留，不能将共享数据按双份计量 |

全库投影缓存仍在启动时加载，活跃 Session 仍完整持有历史；按需缓存与历史读取尚未实现。本轮没有改动 Session 格式、迁移规则或模型可见内容。

补充测试发现一个尚未归因到事故占用的源码路径：若 `settled` 监听器同步调用 `jobs.remove()`，之后的 `terminalRetention.track()` 仍可能暂存该记录的索引与 owner，直到 TTL 到期；仅启用数量上限且记录未被读取时可能保留至服务销毁。对外删除通知的回归已覆盖，本轮未扩展修复此路径。

-----

## Preservation matrix

| Behavior | Status | Upstream merge rule |
|---|---|---|
| Token meter direct-event fast path | Replaced by official indexed reads | Do not restore whole-log fallback |
| Frozen persistence enqueue and O(1) batch | Preserve | Require identical ownership and failed-write ordering |
| JSONL metadata revision cache/shared scan | Preserve | Carry upstream's `ListedHeader` inside the fork's exclusion-keyed shared scan; keep the exact-stat invalidation, append/replace/delete detection and caller-cancellation equivalence, and keep `historicalCorpusRevision` as its own traversal rather than upstream's exclusion-set-dependent `corpusDigest` |
| Decoded cold-log idle expiry | Preserve | Require two-entry and idle-time bounds, revision-safe handoff reuse, mutation invalidation and timer cleanup |
| Current-generation decode sharing | Preserve | Require same-revision join, revision isolation and independent caller cancellation |
| Session-owned fork prefix sharing | Preserve | Pass seeds through upstream `validation.ts` with the `'shared-frozen'` pass-through; require trusted immutable identities, external-seed detachment and independent append arrays |
| Cold Session large-artifact cache bypass | Preserve | Require physical-size limit, exact revision/lease ownership and live-transition invalidation |
| SQLite suffix indexing/bounded page LRU | Preserve | Require canonical replacement detection and bounded detached cache |
| Resume projection checkpoint seeding | Preserve | Hydrate a resumed prepared Session through the optional projection cache before the Agent reads projections; cover both resume and cold observation |
| Cold-read event-loop slices | Preserve | Keep cold-read decode and stored-event adoption slices at 50 ms with the whole-log type check before per-event adoption, unless upstream bounds them equally or tighter |
| Five-minute idle Agent eviction | Preserve | Require opening-only follower pin, child/inbox/job exclusions, flush + persistence proof and cold resume |
| History follow opening release | Preserve | Require window-first opening for non-live ordinary parent Sessions: attach the projection block only when the checkpoint is complete, otherwise omit it and keep Client readiness non-exact until an explicit statistics/Context request; keep subagent, small-source, seeded/historical, malformed-window, live and gap-repair complete-observation fallbacks, full-observation release, promotion ownership and gap-free delivery across eviction. The fork re-implements page/follow window selection on upstream's split `packages/api/session-controller/src/history/controller.ts` and `src/web/controller.ts`: opening-only promotion, omitted projection block when the checkpoint is incomplete, `tailTurnSettled` before the first follow frame and the <2 MiB full-read bypass with the window fallbacks. Client-side older-page consumption is upstream's deferred `loadOlder`/`consumeOlder`/`bufferOlder` state machine; keep the fork opening-projection seam alongside it, not inside it |
| Stored history window reads / generation index | Preserve | Keep the optional `readWindow` contract, index-free tail, counted-newline index build with strict seeded-decoder row validation, the bounded identity-keyed parsed-index memo disposed with its backend, size/mtime-bound atomic rebuild, selected-row validation only (never a complete replay claim), seeded/historical/corrupt/small-source full-read fallbacks; the sidecar is derived, never a source of truth |
| Reference-owned Client Session generations | Replaced by official references | Keep final-release withdrawal and projection-store retention; do not restore `suspendHistory()` |
| 20k final-message packed rebase | Replaced by cursorless Assistant frames | Keep official transient-stream settlement; do not restore scalar chunk accumulation |
| Tool output/card lazy calculation | Ported onto RC.1 | Preserve generic output-on-expand and card-array laziness; official already defers input formatting |
| Closed subagent catalog subscriptions | Preserve | Keep closed selectors root/direct-child-only and mount catalog work with the open menu; the catalog lives in `packages/client/ui-subagent/src/client/SubagentCatalog.tsx` with the Session-panel `SubagentsSection.tsx`. Each level renders and reads one 50-row page at a time, with concurrent child reads |
| Client projection snapshot identity | Preserve | Reuse unchanged observable values and suppress rejected-frame invalidation without delaying accepted key-face values or changing generation/retention semantics |
| Catalog frame coalescing | Preserve | Publish manager catalog rebuilds for live control frames at most once per animation frame; keep key faces, `inbox`, structural mutations and the no-rAF fallback microtask-batched |
| Live checkpoint ownership transfer | Preserve | Validate already-detached live rows without recopying; keep cold-row detachment and log-before-cache durability |
| Production static-library environment | Preserve | Keep NODE_ENV branches until the final shell build; development freezes and production bypass both need built checks |
| Web client transfer size | Preserve | Keep `compress: false`, `mangle: false`, inline legal comments and `postBanner`; keep the content-hashed asset URLs, the upstream `auth`-owned index admission, the cache headers and the `304` path |
| Workspace ordering work | Preserve | Keep shared current-session derivation, saved/pin/archive manual ordering and deep/cyclic parent cases; ordinary forks must not record `parentSession` or be placed before their source session (upstream 0.2.2-rc.1 removed the fork-placement path) |
| Tool-search block round trip | Preserve | Keep the library's block whitelist and the plugin's capture/replay in step, and keep envelope entries optional and index-based |
| Separate disclosed-wait ceiling | Preserve | Keep `providerWaitMaxMs` optional and default-equal to `maxDelayMs`; a policy that omits it must resolve, retry, and serialize its policy key exactly as upstream |
| Stable prompt boundary | Preserve | Keep `renderPromptSections` → `GenerateOptions.systemSections` and the subscription plugin's section grouping; upstream `system-prompt` admission owns registration, replacement and retirement — do not restore the fork's `SystemPromptProjection` |
| Forced ordinary Subagent models | Preserve | Apply `config.modelOverride` on the flat `SubagentActivationSpec` in `launchActivation`; keep the host-only `startAgentTeamsMember` bypass in the rebuilt `src/internal.ts`, and keep the AgentTeams plugin preferring that entry (the nested `startActivation` request remains only for hosts without it) |
| Optional catalog hint exclusions | Preserve | Default to all keys, start from `summaryKeys()` and subtract the configured exclusions, use `snapshot(session, keys)` for live and `cachedSnapshot(header, keys, excluded)` for cold rows, read `sessionListMetadata` through `sessionQuery.getListMetadata`, skip predecessor-title fallback when `title` is excluded, retain explicit reads and unknown plugins |
| Connection recovery under load | Preserve | Keep loopback independent of external offline hints, one progress-aware bounded Ping, fresh control readers after terminal failures, display-only title retention and close diagnostics; keep upstream `websocketCompression` at its `'deflate'` default with the 1,024-character threshold and the fork carrier write-progress rule (`PING_CONTROL_FRAME_BYTES = 2`). Upstream owns WebSocket upgrade admission (`registerUpgrade` plus the admitted peer) and the `streamOutboxBytes` write queue; do not restore the fork's `admitConnection`/`releases` bookkeeping |
| Status and catalog derivation | Preserve | Session status lives in `packages/client/ui-session-status` (`UiSessionStatus`, root `useSessionStatus`); publish one list-cut status result, skip unchanged state work, reuse lineage and row inputs, preserve synchronous Remote status and exact retention/label invalidation. Re-author the dropped batch-publish and projection-only cases against `reconcileStatus` |
| AgentTeams target reads and task ownership | Preserve | Filter explicit targets before JSON reads, retain directory enumeration and errors, captain discovery, workspace/captain checks and exact ordered assignee groups |
| Stable public projection views | Preserve | Keep full private fold state and watermarks; weak scalar-view entries must not retain Session or Agent owners |
| Pending control recovery | Preserve | Reuse a recovery opening before its baseline; restart after an accepted baseline or terminal failure |
| Scoped AgentTeams activity | Preserve | Keep paired targets, legacy full compatibility, complete task structure, staged detail revision/abort ownership and visibility recovery; the route also accepts the upstream `session=`/`summary=1` client and revalidates unchanged polls with an ETag |
| Jobs one-hour TTL / 100 terminal target | Ported onto RC.1 | Official ring caps do not bound terminal-record count or lifetime; preserve unread protection and lightweight heap indexes |
| Jobs shared timer initiator isolation | Preserve | Create initial, renewed and deferred-prune timers without an Agent initiator; preserve owner cleanup, expiry behavior and scheduling during teardown |
| Skill watcher initiator isolation | Preserve | Open chokidar root watchers and `watchFile` ancestor polls, including rewatches, without an Agent initiator; keep the `dsh-agent` peer |
| Agent initiator weak reference | Preserve | Store only `WeakRef<Agent>` in the initiator ALS and keep the registry's strong hold on live Agents; any object stored in that ALS must not strongly reach an Agent |
| Read window line detachment | Preserve | Kept `read` window lines must not share storage with the decoded file; use a lossless copy |
| Per-record storage load concurrency | Preserve | Per-record table loads keep a bounded number of record files open; drop only if upstream bounds them equivalently |
| Projection-cache on-demand reads | Preserve | Opening the domain lists the key index only; a listing, fold, or resume reads and schema-validates the one record it needs synchronously (the sync faces must stay synchronous); keep the least-recently-used resident set bounded by `maxRetainedBytes` |
| Incremental projection-cache retention | Preserve | After `compactionStartDelayMs`, stream the corpus with asynchronous reads, yield every `compactionBatchSize` records, keep the newest records complete within `maxRetainedBytes`, shrink the rest to `title`/`sessionListMetadata` (delete when neither), skip a record the cache wrote during the pass, and never block request handling |
| SessionPersistence list exclusions | Preserve | Every provider, including the 0.2.3 `packages/session/session-persistence-sqlite` Segment backend, implements `excludeSessionIds` before the stored-header decode and `excludeSubagentSessions`, and keeps excluded ids in the stored set; the shared `listHeaders` contract is the guard |
| DeepSeek account credential parking | Preserve | Park 401/`40003`/`rejectToken` grants as payload v2 (`needs-reauth`/`issuer-mismatch`, `invalid.at`), keep them stored and unreusable, emit `session-expired` once, remove only on sign-out; upstream merged `packages/credentials/deepseek-account*` into `packages/account/deepseek-account` |
| API key normalization | Replaced by official `dsh-credentials` | Every provider uses `normalizeApiKey`/`ApiKeyCheck` from `packages/credentials/credentials/src/api-key.ts`; do not restore per-provider key regexes |
| Legacy `memory-admission` package | Retired | Use official `dsh-subagent.maxActiveSubagents` and `maxDepth` settings |
| Generic parent/child messaging | Replaced by official `sendMessage()` | Never restore the old public `.steer()` API |
| Queue edit/remove/steer | Replaced by official `session.updateQueue` | Do not restore `subagents.updateQueuedByParent` |
| Official experimental Team mailbox fork | Retired | Upstream deleted `packages/experimental/agent-team*` and now ships `packages/team/agent-team` + `packages/team/tool-agent-team` with four `team_task_*` tools and no `spawn_teammate`; the real profile uses external AgentTeams. Do not restore the retired fork packages, `spawn_teammate`, or the old official V4 implementation |
| Forced Team shell background / yielding wait | Retired | Its only Consumer was the unused official Team profile |
| Global disconnect overlay | Preserve | Official replacement must remain visible with collapsed sidebar |
| Windows/macOS launch/build scripts | Preserve | Official launcher must cover local heap/report/path needs before removal |
| Source CLI module identity and scheduler failure pairing | Preserve | Source profiles use link resolution; every scheduler failure drains work and records result pairs before Turn error |
| Fork-vendored AgentTeams behavior | Preserve and verified for 0.2.3-alpha.2 | Pull upstream through subtree (current base v0.1.31), retain the private version/artifact, and never install npm latest over the live profile |
| AgentTeams unread mailbox projection LRU | Preserve | Require unchanged JSONL format, dynamic lease expiry, exact mutation invalidation, caller isolation and bounded retention |
| AgentTeams crash-durable state | Preserve | Sync state files before rename or direct overwrite; workspace scans skip content-damaged teams with one warning while direct team reads and I/O errors still throw |
| Independent Session creation and unrestricted Session-id Agent messages | Preserve | Keep same-call create-and-start, configured permission inheritance before delivery (never custom or current-session-only Auto), server-derived sender attribution, wake-enabled next-step delivery and prompt-only loop guidance; do not fold it into human `session.prompt` or widen subagent adjacency |
| Context field-level COW and bounded views | Preserve | v0.55.0 adds turn ledger and selective arguments, but not dirty retention, view identity reuse or closed-modal subscription release |
| Context tool attribution ownership | Preserve | Deduplicate the raw `cordis.original` service, retain only the reader name, preserve the call-site receiver and restore ownership on unload |
| Subscriptions V4 message translation | Ported onto v0.9.4 | Keep tool-call identity, result error/image handling and explicit developer-message refusal |
| Subscription metadata caches | Preserve | Keep every catalogue/usage provider read on login, Manage, explicit refresh and the candidate about to serve; keep cooldowns durable and unbypassable by `force`; add no polling timer or peer sweep |
| Legacy fixed-concurrency wrapper | Retired | Official `maxActiveSubagents` owns the active policy; do not mount the duplicate wrapper |
| Declared model-menu row slot | Preserve | Keep the `conversation.input.model.row` declaration with its `ModelMenuRowOwnerProps` owner face, the seat registration's `children` entry, the seat's `renderSlot` call with the owner props, and the `data-model-menu-row` marker on a row's activating cell; `conversation.input.model` stays single-owner |
| Model catalog refresh coalescing | Preserve | Keep warm readers answering from the retained same-generation catalog, one current plus one trailing reload with newest-invalidation-wins, the explicit read's catch-up loop (lifecycle check after every suspension, retry a failed replacement, reject rather than serve the replaced route), the resolver-owned catalog disposal that prevents follow-up work, and a Host reset that clears the superseded value before abandoning its response; do not restore one full-catalog reload per forwarded event |
| Web fetch without destination restrictions | Preserve | Keep `web-fetch-http` on the global `fetch` with no address resolution, pinning, or private dispatcher; keep `credentials: 'omit'`, same-origin redirects, the URL length and embedded-credential rejection, and the byte/character/time/content-type caps; do not restore upstream's fail-closed public-address policy |
| Pinned Node.js for Windows launchers | Preserve | Keep `.node-version` inside `engines.node` and keep `run.cmd`/`build.cmd` resolving it via `scripts/fork-windows-node.ps1` with SHA-256 verification before their first `node` call |
| Same-realm & lossless parsed-JSON validation fast path | Preserve | Keep `isJsonValue`/`snapshotJsonValue` same-realm prototype fast path and `markLosslessJsonTree`/`isParsedJsonLossless` (`packages/util/values`, `storage-json`) with all cross-realm and malformed-input rejections intact |
| Compact JSON projection cache & batch retention compaction | Preserve | Keep `compact: true` on `session_projcache`, 5-minute startup retention delay in `perf.patch.yml`, 512-byte small `subagentCatalog` retention, skip-sort when `totalScannedBytes <= budget`, `alreadyLight` check, and `table.deleteMany()` batching in `compactRetainedBytes()` |
| Durable projection-hint index & narrowed list summary payloads | Preserve | Keep `session_projcache_hints` strictly derived and bound to source size/mtime + `stateVersion` (`{ hint: true }` read path); keep the 8 detail-only projections (`inbox`, `modelSelection`, `conversationContinuation`, `agentTeam`, `userQuestions`, `plan`, `goal`, `worktree`) marked both `summary: false` and `SessionProjectionSummaryExcluded<...>`; keep detail keys off `session/control` and `turnOutline` at `wire.live: false`; keep `ProjectionValueStore` lazy `channels`/`anyNotifier`/`availabilityNotifier` allocation |
| Paged projection keys on Client wire | Preserve | Keep `wire.hintView` (including `subagentCatalog` at `SUBAGENT_CATALOG_HINT_LIMIT = 32` with `z.discriminatedUnion` v3-first), `session.projectionPage`, and client `loadProjectionPage`/`ProjectionPages`; never apply `hintView` inside Host `snapshot()`, checkpoints, or internal folds |
| Compact `.session-catalog.json` & verified-dir readdir skip | Preserve | Keep subagent directory segments in compact `subagentSegments: string[]` with backward-compatible v1 migration of legacy `origin === 'subagent'` rows; keep `verifiedCurrentDirs` readdir skip gated strictly on `excludeSubagentSessions: true` with `ENOENT` fallback to `resolveGenerationInDirectory()` |
| Listing scheduling, `coldTitleHints` negative cache, & `app-boot` realpath cache | Preserve | Keep per-compilation `createRealpathCache()`, separate selective listing queue (`listLimitFor`), bounded async list cache reads (`listCacheReadConcurrency`), and `coldTitles` memoizing confirmed-untitled `undefined` observations by artifact size |
| Deferred Web startup paint work | Preserve | Keep Shiki highlighter warmup and PixelWhale resize observer deferred off initial paint, and keep document style insertion batched through `DocumentFragment` |
| Persisted `.frames` table & background auto-build | Preserve | Keep `<generation>.frames` binary-search trailing windows and background `FrameTables.buildFromBytes()` after unindexed window reads on files >= `frameTableMinBytes`; keep strict seeded-decoder validation and delete-and-fallback on any disagreement |
| Large-session window resume, pinned system head, & async mismatch audit | Preserve | Keep `pinnedEvents` in `SessionResumeState`, `SessionProjectionCache.coldSnapshot` preserving `$resume`/`$ext:*`, bounded tail folding in `checkpointObservation` (`projections: false`), self-validating token-meter checkpoints, `windowResumeMismatchAsync()` chunked audit, background resume, and Trajectory-only detail omission on initial open |
| Live pagination, `viewCheckpoint` memoization, & opening priority | Preserve | Keep `tryPaginateLiveSession()`/`paginateLiveSession()` (resident tail + persisted prefix without `materializePrefix`), per-`Registration` `WeakMap` `viewCheckpoint` memoization, `onChange(..., { filter })` pre-filtering in `ProjectionListener`, follow retry baseline reuse, and `FoldSlots.afterOpenings` gating stored `projectionPage` folds |
| Cache-first subagent tree discovery & paginated `list_agents` | Preserve | Keep single-key `listChildren` (`projectionKeys: ['subagentCatalog']`), `listDescendantsPage`, O(resident) `liveDescendants`, `resolveContinuableDescendant`, folded `SubagentsSection` (`FOLD_LIMIT = 5`), and `list_agents` `status`/`query`/`limit`/`offset` (`alsoRunning`) |
| Client stream resilience, unread reconciliation, & `verify-client-sync` | Preserve | Keep `verify-client-sync` gate, Gateway `loaderSettleWaitMs`, `websocketCompressionThreshold: 0` overlay, exponential-backoff reconnect on long-lived streams (`session-controller`, `job-controller`, `terminal-controller`, `workspace-controller`, `remote-access`, `hmr`, reading-reminder), media/open-in-app retry, and `ui-session-status` unread-completion reconciliation across reconnects |
| Host-authoritative active-work badges (`SessionActiveWorkTracker`) | Preserve | Keep `SessionActiveWorkTracker` tracking running local multi-depth + external subagents and running/stopping jobs on Host, streaming `active-work` control frames into workspace sidebar badges and attention filters |
| Urgent job-status flush & Windows forced-kill fast pipe teardown | Preserve | Keep `urgency.immediate` bypassing `flushMs` on job state transitions/settlement/removal (`observeJobOutput`, `streamJobRows`) and keep Windows forced-kill promptly closing inherited stdio pipes in `subprocess-local/src/spawn.ts` |
| Host Subagent default model across delegation surfaces | Preserve | Keep `settingsDefaultRoute()` gated on `capabilities.agentOptions` across `subagent`, `subagent_fork`, and `workflow-ptc`, keep `modelSelectionSettings` rejected at load, and keep AgentTeams exemption via host-only symbol |
| Claude `/claude-recover` & `overloaded_error`/529 retry priority | Preserve | Keep `/claude-recover` migration and system sanitization (`fork-plugins/dsh-plugin-subscriptions/FORK_MAINTENANCE.md`), and keep `overloaded_error`/HTTP 529 classified as retryable ahead of `x-should-retry: false` refusal probes on both HTTP and SSE paths |
| Windows ACL workspace grants disabled | Preserve | Keep `WINDOWS_ACL_GRANTS_ENABLED: boolean = false` in `packages/sandbox/sandbox-local` throwing `SANDBOX_UNAVAILABLE` on confined `workspace-write` with `sessionId` (never falling through unconfined) |
| Launch overlays not hot-reloaded & optional model-facing skill catalog | Preserve | Keep repository-checkout launch overlays excluded from hot-reload watchers, keep `tool-skill` model-facing catalog optional with user invocation independent, and keep Host exit evidence + Ctrl+Break survival |
| Fork-only workspace package cohort & Cordis/type-equiv doc gates | Preserve | On every upstream tag merge, bump all 5 fork-only workspace packages (`dsh-tool-session-message`, `dsh-client-ui-settings-cc-pool`, `dsh-unattended-mode`, `dsh-llm-cc-pool`, `dsh-llm-request-record`) to the target tag version, retain the 3 fork projection option types in `scripts/gen-cordis-catalog.ts` (`CachedSnapshotAsyncOptions`, `ProjectionEventChangeOptions`, `CheckpointReuseEntry`), and keep `docs/subsystems/session*.md` & `session-projection*.md` `type-equiv` blocks synchronized with window-resume / projection-hint APIs |
| Model selector hint retention & `opening-absent` recovery | Preserve | Keep `modelSelection` out of `listProjectionExcludeKeys` in `fork-runtime/web/perf.patch.yml` and inside `LIST_HINT_KEYS` in `packages/session/session-projection-cache/src/index.ts`; keep `SessionControlController` (`packages/api/session-controller/src/control.ts`) broadcasting summary projections on resumed non-empty `session/created`; keep `ModelDirectory` (`packages/client/ui-model-selection/src/client/{directory.ts,service.ts}`) resolving retained catalogs during `refreshing`, leaving `loading` when `availability.state === "unavailable"` while a catalog exists, and requesting exact projections on demand in `load()` (never on mount) |
| Idle Session retention & async window checkpoint reads | Preserve | Keep `idleSessionRetentionMs: 600000` restated inside `fork-runtime/web/perf.patch.yml` (`session-controller.config` replaces defaults) and keep `SessionQueryService.readWindow()` (`packages/session-query/session-query/src/index.ts`) using `cachedSnapshotAsync()` when present instead of synchronous `cachedSnapshot()` |
| Non-blocking Windows `taskkill` tree signalling | Preserve | Keep runtime `fallbackOwner.signal()` in `packages/subprocess/subprocess-local/src/spawn.ts` using asynchronous `spawn("taskkill", ...)` (unref'd) and keep synchronous host-exit / `windows-inspector.ts` `spawnSync("taskkill", ...)` bounded by a `2_000` ms timeout |
| `dsh-context` backfill & `overview-cache.v3` anti-thrash / identity preservation | Preserve | Keep `fork-plugins/dsh-context/src/host/index.ts` skipping `overview.warm()` while `backfill.coverage().running` (2 s coalescing when idle); keep `overview.ts` pruning only once after boot (`prunedOnce`) or on actual deletions, saving only `dirty + rebuiltIds`, and reloading `workerFolded` sessions + real durable identities from `ownCache` without re-saving them; keep `overviewCache.ts` preserving existing non-null on-disk `identity` in `writeShard()` at matching `asOfSeq` + `versions`, streaming `probe()` at read concurrency 2, and batching with `DEFAULT_DEBOUNCE_MS = 15_000` / `DEFAULT_MAX_PENDING_RECORDS = 1024`; keep `backfill.ts` enforcing `coldFoldMaxLogBytes` before `readColdLog()`, avoiding `coldSnapshot()` write-back into `session_projcache` when `ownCache` + `sliceFaces` are active, and marking ownCache-only sliced folds with `viaWorker = true` |
| `messageFeedbackProjection` O(1) target deduplication | Preserve | Keep the `WeakMap<readonly string[], Set<string>>` target membership index in `packages/feedback/message-feedback/src/message-feedback-projection.ts` so appending `assistant/message` on 100k-message Sessions stays O(1) without changing `MessageFeedbackState` plain-JSON persistence or immutability |
| Live Host list event frame coalescing (`SessionManager`) | Preserve | Keep Host-pushed live list events (`handleSessionAdded`, `handleSessionRemoved`, `handleSessionStatus`, `handleSessionActivity`) in `packages/api/session-controller/src/client/sessions/manager.ts` passing `frame = true` to `recordMutation()` (`markFrameDirty()`), coalescing multi-agent / subagent bursts to at most one React commit per animation frame while local user mutations keep microtask `markDirty()` |
| Empty-draft `revealDraftSelection` reflow guard (`InputBar`) | Preserve | Keep `InputBar.tsx` (`packages/client/ui-conversation/src/client/skeleton/InputBar.tsx`) guarding `revealDraftSelection(scrollRef)` behind `if (draft !== "")` so switching to a Session with an empty composer skips a synchronous forced reflow (`scrollHeight`/`getBoundingClientRect`) right after mount |
| Host libuv threadpool sizing (`host-process.mjs`) | Preserve | Keep `fork-runtime/web/host-process.mjs` defaulting `process.env.UV_THREADPOOL_SIZE` to `Math.min(16, Math.max(4, availableParallelism()))` when unset before any async `fs`/`zlib` call initializes the pool (keeping `run.cmd` byte-identical for live launchers) |
| `dsh-context` desktop file open RPC (`dshFaces.ts`) | Preserve | Keep `fork-plugins/dsh-context/src/client/dshFaces.ts` calling `desktopFiles/canOpen` and `desktopFiles/open` instead of retired `session/canOpenWorkspacePath` / `session/openWorkspacePath` so Context tabs never emit F12 HTTP 404 errors and open-in-OS stays functional |
| `antigravity-acp` mid-stream gRPC notice retry (`conversation.js`) | Preserve | Keep `classifyAgentNotice()` in `fork-plugins/dsh-llm-antigravity-acp/src/conversation.js` classifying `agy`-streamed `⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.`, `⚠ INTERNAL`, `⚠ UNAVAILABLE`, `⚠ DEADLINE_EXCEEDED`, and `A response attempt was discarded due to a generation error.` as retryable `LlmError` (`TRANSPORT`/`SERVER`/`TIMEOUT`) so DSH retries cleanly in the warm ACP session instead of stopping agents on `turn/end: completed` |
| `antigravity-acp` retiring-tenant MCP teardown grace (`mcp-bridge.js`, `runtime.js`) | Preserve | Keep `retiringTenants` (15s TTL) in `runtime.js` and `authorizeRetiring` in `mcp-bridge.js` accepting `DELETE` (200) and notification-only `POST` such as `notifications/cancelled` (202) while rejecting RPC requests (`tools/call`, `tools/list`, `initialize`) with 401 so session close stops triggering 401 MCP disconnect storms |
| Deferred Host & `acp.log.<pid>` disk hygiene (`temp-hygiene.mjs`, `acp-logs.js`) | Preserve | Keep `fork-runtime/web/temp-hygiene.mjs` (deferred 15s unref preload in `host-process.mjs`, opt-out `DSH_TEMP_HYGIENE=off`) pruning expired dead-PID `dsh-subprocess-*`/`dsh-spill-*` temp dirs, excess `report.*.json`, >32 MiB watchdog/ownership logs, and expired dead-PID `memory-runs`, plus `acp-logs.js` pruning dead-PID `acp.log.<pid>` files |
| Binary `FrameTables` backwards paging (`frame-table.ts`, `window.ts`, `index.ts`) | Preserve | Keep `FrameTables.rangeOutcome()` and `readJsonlFrameTableRangeOutcome()` serving zstd `beforeSeq` windows before `.window-index.json` so backwards paging on large active sessions stays O(log N) positional I/O instead of rebuilding multi-megabyte JSON indexes from full-file reads |
| `dsh-agent-teams` stable session monitor targets (`activity-monitor.ts`, `WorkspaceActivity.tsx`, `ActivityPanel.tsx`) | Preserve | Keep `selectSessionMonitorTargets()` preserving array identity when unrelated sessions mutate monitor targets so active `/plugins/dsh-agent-teams/state` polling is not aborted and restarted |
| Chat history-prepend & session-open scroll stability (`use-chat-viewport.ts`, `use-chat-navigation.ts`, `use-chat-scroll.ts`) | Preserve | Keep `beginHistoryPrepend('reading')` backing up `native` mid-scroll prepends (no-op when browser `overflow-anchor` holds steady, compensates when prepend remounts the anchor), `preserveHistoryPrepend()` surviving `readerInteracted()` until layout commit, `clearHistoryScrolling()` on view open, and `finishHistoryPrepend()` gated on `headChanged || historyConsumed` so tail appends cannot drop prepend compensation |
| Bounded streaming prefix reads (`packages/session/session-persistence-jsonl/src/window.ts`, `index.ts`) | Preserve | Keep `readJsonlPrefixFileSync()` reading bounded chunks (`64 KiB`→`4 MiB`) and stopping once `count` events decode, avoiding full-file synchronous `readFileSync()` spikes on multi-hundred-MB/GB session logs |
| Compact `messageFeedback` v2 projection (`packages/feedback/message-feedback/src/message-feedback-projection.ts`, `index.ts`) | Preserve | Keep `messageFeedback` projection at `stateVersion: 2` storing only effective `items` (omitting unbounded `targets` UUID arrays that caused O(N^2) folds and 60%+ checkpoint bloat) and validating ratable assistant targets directly against the live Session on `put` |
| Storage-JSON Windows rename retry, orphan `.tmp` sweep, and periodic projection-cache compaction (`packages/storage/storage-json/src/{atomic,per-record-unit}.ts`, `packages/session/session-projection-cache/src/index.ts`) | Preserve | Keep `renameWithRetry()` retrying transient `EPERM`/`EACCES`/`EBUSY` rename locks, `sweepOrphanTmpFiles()` reclaiming stale `.<uuid>.tmp` files on table open, and `SessionProjectionCache` periodic write-gated retention compaction (`compactionIntervalMs`) with bounded consecutive replace-error tolerance |
| Disposed `Agent`/`Session` retention guards (`file-reference-local`, `goal-round-driver`, `session-title`, `mcp-client/src/tool-loading.ts`) | Preserve | Keep live-owner/disposed-owner guards preventing late `list()`/`installPrompt()`, late goal lifecycle events, detached fallback title settlements, and late MCP tool loads from re-inserting disposed `Agent`/`Session` objects into strong maps |
| Automatic teammate Web profile sync (`scripts/fork-profile-sync.ts`, `build.cmd`, `fork-runtime/web/portable-profile.patch.yml`) | Preserve | Keep `build.cmd` running `scripts/fork-profile-sync.ts` after `fork-plugins-build.ts` to idempotently align `llm-antigravity-acp` (`contextWindow: 512000`, `autoPatch: false`, `engineMode: native`) and `antigravity`-only `compaction-basic` `modelPolicies` (`deepseek-official/deepseek-flash`, `retainTokens: 48000`) across existing teammate profiles without touching other providers or user entries |
| `antigravity-acp` mid-stream bare `INVALID_ARGUMENT` self-healing serialized retry (`conversation.js`, `runtime.js`, `acp-session.js`, `labels.js`) | Preserve | Keep `conv.invalidArgRecovery` injecting `serialToolRetryHint()` (single-tool / skip-`todo_write`, explicitly scoped ONLY to that retry step so subsequent turns resume parallel tool calling) on retries after upstream bare `INVALID_ARGUMENT (code 400): Request contains an invalid argument.` aborts, capping automatic retries at `MAX_INVALID_ARG_SERIAL_RETRIES` (2) before raising non-retryable `UPSTREAM_INVALID_ARGUMENT` (`[上游参数中断]`) |
| `tool-session-message` `sessionQuery` injection, log-free `status`, and ordinary-only `find` (`packages/api/tool-session-message/src/index.ts`, `packages/context/session-reference/src/index.ts`) | Preserve | Keep `'sessionQuery'` in `tool-session-message`'s `inject` (preventing `cannot get property "sessionQuery" without inject` on `status`/`message_status`), keep `action: 'status'` using log-free `observeSessionMetadata(sessionId, { projectionKeys: [] })` instead of reading the full event log, and keep `action: 'find'` passing `{ excludeSubagentSessions: true }` to `sessionReferenceResolver.listCandidates` so `session-persistence-jsonl` skips delegated subagent segments via `.session-catalog.json` |
| `antigravity-acp` inline tool-result image delivery (`runtime.js`, `tool-bridge.js`, `history.js`) | Preserve | Keep `deliverResults()` in `runtime.js` cancelling a parked MCP tool turn and re-sending image-bearing tool results (`read_image`, `image_generate`, screenshots) via `session/prompt` inline media on the same warm ACP session (`buildInlineToolResultPrompt()` in `tool-bridge.js`), plus `inputPrompt()` / `resolveHistoryImages()` in `history.js` preserving non-offloaded `role: 'tool'` images across replays, so Gemini receives real image tokens instead of `agy`'s MCP disk offload (`media_0.*`) without relaxing workspace built-in tool hooks |

-----

## Upstream merge procedure

1. Stop DSH and confirm no Host instance owns the real profile or sessions.
2. Run `git status --short --branch` and review every path. Commit all in-flight work to `backup/wip-before-<tag>-<date>`, then push that branch to `origin`; do not rely on stash.
3. Create and push `backup/pre-upstream-<tag>-<date>` from a clean `main`.
4. Run `git fetch --tags --prune upstream` and record `main`, `origin/main`, `upstream/master` and the exact release-tag SHAs.
5. Create `integrate/upstream-<tag>` in a separate worktree from clean `main`. Merge the exact official release tag with `--no-ff`; do not merge rolling `upstream/master` directly.
6. Resolve Session/core/API/schema/package layout/generated catalogs/lockfile with official structure first. Resolve conflict files individually; do not apply repository-wide `-X theirs` and do not wholesale cherry-pick old fork commits.
7. Commit the official-first merge before porting fork behavior. Re-implement only the still-missing rows in [Preservation matrix](#preservation-matrix), using the target tag's APIs and focused tests.
8. Take official lockfile first, update manifests during ports, then regenerate with the pinned pnpm version. Update owner source before generated catalogs and bilingual sidecars.
9. Run `pnpm exec tsx scripts/persistence-changes.ts --check` after the merge. `forked persistence history for <root>: <a> and <b>` means an upstream record's `previous` names a state older than this fork's tip for a shared root; refresh the unaccepted terminal record against the remaining history with `pnpm exec tsx scripts/persistence-changes.ts --update <record-id>` ([competing records](docs/cookbook/reviewing-persistence-type-changes.md#competing-records)), then review its reported `changes` and `roots`. Never delete a competing record or hand-edit a digest; the command rewrites the declaration, after schemas, catalogs, and pairing. The 0.2.1-rc.2 integration resolved `2026-09-28-user-message-revisions` this way against `2026-10-13-user-rpc-principal` for the four user-message roots; the 0.2.3-alpha.2 integration refreshed the same record again, same-version, against `2026-11-19-cua-input-notices` and the terminal `2026-10-27-subagent-settlement-attribution` change to `event:agent/inbox/spliced`.
10. Build and test only in the integration worktree. Boot a copied DSH_HOME, validate the long-session clone and every enabled plugin, then compare source Session hashes.
11. Push `origin/integrate/upstream-<tag>`. After it passes, fast-forward `main` and push normally; never raw force-push.
12. Rebuild the real checkout and profile, update this document's baseline and preservation rows, then let the user start DSH manually.

-----

## Plugin update procedure

1. Read the plugin release/tag source, package peers, release notes and current DSH API changes; npm installation success alone is not compatibility evidence.
2. Back up `profiles\web\package.json`, lockfile, workspace policy, `cordis.patch.yml`, custom `.cjs`, `.agent-presets`, market state and all local tgz/source evidence.
3. Install or pack the candidate only in an isolated profile. Do not change the real profile dependency first.
4. Compare every current local AgentTeams behavior listed above. When upstream implements one, remove the duplicate patch only after equivalent tests pass.
5. Validate Host activation, Web client activation, no console errors, authenticated plugin routes, staged plan, member spawn/navigation, steer while running, failure settlement, cold captain report, mailbox replay and restart recovery.
6. Use a cloned DSH_HOME and copied workspace `.agent-teams`. Never test migrations against the only real copy.
7. Pin the accepted exact tgz/version in package + lock. Preserve rollback artifact and update this document.

-----

## Verification

### Focused source checks

Run only the groups affected by the port. Keep ordinary test batches under 20 seconds.

```powershell
corepack pnpm@11.7.0 install --frozen-lockfile

pnpm exec vitest run packages/session/session-persistence-jsonl/tests/jsonl.spec.ts packages/session/session-persistence-jsonl/tests/zstd.spec.ts packages/session-query/session-query/tests/search-helpers.spec.ts packages/session-query/session-query-sqlite/tests/sqlite.spec.ts

pnpm exec vitest run packages/session/session-persistence-jsonl/tests/multi-edge-publication.spec.ts packages/session-query/session-query/tests/observation.spec.ts packages/session-query/session-query/tests/session-query.spec.ts packages/core/agent-loop/tests/resume.spec.ts packages/session/session-persistence-jsonl/tests/zstd.spec.ts packages/session/session-persistence/tests/storage-contract.spec.ts

pnpm exec vitest run packages/api/session-controller/tests/agent-residency.host.spec.ts packages/api/session-controller/tests/session.client.spec.ts packages/api/session-controller/tests/sessions-service.client.spec.ts packages/client/ui-tool/tests/tool-row.client.spec.tsx packages/client/ui-settings-general/tests/connection-overlay.client.spec.tsx

pnpm exec vitest run packages/api/session-controller/tests/session-history-journal.host.spec.ts packages/api/session-controller/tests/transport.host.spec.ts packages/api/session-controller/tests/session-cold.host.spec.ts

pnpm exec vitest run packages/session/session-persistence-jsonl/tests/window.spec.ts packages/session/session-persistence-jsonl/tests/window-index.spec.ts packages/session/session-persistence-jsonl/tests/window-index-regression.spec.ts packages/session/session-persistence-jsonl/tests/window-regression.spec.ts packages/session-query/session-query/tests/window.spec.ts packages/session-query/session-query/tests/window-read.spec.ts packages/api/session-controller/tests/session-history-window.host.spec.ts packages/api/session-controller/tests/history-window.host.spec.ts packages/api/session-controller/tests/session-history-paging.host.spec.ts

pnpm exec vitest run packages/jobs/jobs-local/tests/retention.spec.ts packages/jobs/jobs-local/tests/jobs.spec.ts packages/jobs/jobs-local/tests/loader-composition.spec.ts packages/jobs/tool-jobs/tests/tool-jobs.spec.ts packages/subagent/subagent/tests/continuation.spec.ts packages/subagent/subagent/tests/control.spec.ts packages/subagent/tool-subagent-control/tests/tool-subagent-control.spec.ts packages/team/agent-team/tests packages/team/tool-agent-team/tests packages/shell/tool-pwsh/tests/tools.spec.ts

pnpm exec vitest run scripts/fork-profile-seed.spec.ts packages/skill/skill-filesystem/tests/skill-filesystem-watcher.spec.ts packages/core/agent/tests/agent-initiator.spec.ts packages/fs/tool-fs/tests/read-render.spec.ts packages/storage/storage-json/tests/per-record-load-concurrency.spec.ts

pnpm exec vitest run packages/api/session-controller/tests/control-queue.host.spec.ts packages/api/session-controller/tests/transport.client.spec.ts packages/client/ui-conversation/tests/queue-dock.client.spec.tsx

pnpm exec vitest run --config vitest.web.config.ts apps/web/tests/subagent-interrupt.e2e.ts

pnpm exec vitest run --config vitest.web.config.ts apps/web/tests/seeded-history.e2e.ts -t 'serves the projections baseline|lists the seeded session cold'

pnpm exec vitest run packages/api/tool-session-message/tests/tool-session-message.spec.ts packages/api/tool-session-message/tests/loader-composition.spec.ts packages/core/tools/tests/gen-tool-catalog.spec.ts

pnpm exec vitest run packages/web/web-fetch-http/tests packages/web/tool-web/tests

pnpm exec vitest run --config vitest.web.config.ts apps/web/tests/session-message-composition.e2e.ts
```

Windows 的 Bash suite 被官方 Vitest 配置排除；它需要 Linux/macOS lane 或专门的 POSIX shell 环境，不能以 PowerShell mirror 结果冒充 Bash 实测。

### Generated docs and build

```powershell
pnpm run verify-config-catalog
pnpm run verify-cordis-catalog
pnpm run verify-cordis-api
pnpm run verify-tool-catalog
pnpm run verify-translation-pairing
pnpm run test:docs
pnpm run doc-sync
pnpm run build
git diff --check
git status --short --branch
```

AgentTeams subtree 另跑（每个命令保持短批次）：

```powershell
cd fork-plugins\dsh-agent-teams
corepack pnpm@10.30.2 typecheck
corepack pnpm@10.30.2 build
corepack pnpm@10.30.2 verify
```

只改 fork 维护文档时至少运行 `pnpm run test:docs` 与 `git diff --check`。涉及 packages、profile manifest 或 generated output 时再运行相应 focused tests、build 和 hygiene；不要为了提交重复已经通过且未受影响的行为测试。

### Isolated runtime checks

1. 在复制出的 DSH_HOME 中安装同一 profile 与插件版本。
2. 启动 Web profile，确认版本、会话列表和目标长会话可打开，浏览器 console 没有 plugin activation error。
3. 关闭 Host，确认全局 overlay 显示断线，supervisor 不自动重启。
4. 重启 Host，确认 Session、AgentTeams 状态、成员会话和队列恢复。
5. 对真实 Session 文件和复制前的基线执行 SHA256 比较；任何差异都必须先解释，禁止把测试写回真实目录。
6. 对 AgentTeams candidate 额外验证匿名 route 401、恶意 Host/Origin 403、authenticated route 成功，以及运行成员的 steer/failure/cold-report 路径。

-----

## Known limitations

- Host heap scales with **live decoded Session history**, not with the file corpus: measured ≈6.4 KB per live event (5,961–6,391 across runs). 18 GiB corresponds to ≈2.5–2.9M live events; current peak was 15.5 GiB at 1.68M events. Once live, each 153–163 MB Session is ≈1 GiB heap. Decoding and GC sawtooth add ~0.8 GiB; disposed Agents/Sessions are reclaimed (no retained-object leak), and followers/caches are not the root.
- The projection-cache retained-byte budget, bounded live raw-event read, `readMaxMetaBytes` and runtime-context reverse scan reduce cache/transient copies (startup no longer materializes the projection cache: 21 ms open and 108 MB RSS over a 39,057-record / 2.25 GB synthetic corpus versus 5.4–6.8 s and 2.47 GB eager; the resident set and the stored-record shrink stay bounded by the 256 MiB default), but they do not reduce the inherent live event payload. A further material reduction needs one of: fewer simultaneously live Agents/Sessions, a stream/assistant-message retention policy (assistant `stream` alone is ~22% of one session's event JSON and is format-adjacent), or an event-level lazy/compressed store. Tool-result spill is already active in the base bundle (`maxInlineTokens: 12500`); lowering it only bounds future results and changes what the model sees, and `read` is spill-exempt.
- `readMaxMetaBytes` (default 8 KiB) only bounds future `read` result meta: existing Session logs keep their previously written `meta.lines`; the cap can make an oversized read card replay as the generic text card, while model-visible text is unchanged.
- 运行中的 Agent 仍完整持有 Host `Session.log`；一个持续输出的单会话仍可能线性增长。`SessionHandle.read(offset, length)` 目前也先解码整份 JSONL/Zstd 再切片；非 live 普通父 Session 的 follow 首帧和旧页已走窗口读取（检查点缺失/不完整时窗口打开并省略投影块，由显式统计/Context 请求按需读取精确投影），但 live、subagent、小于 2 MiB、seeded、历史代际、malformed/无法覆盖窗口、gap-repair 或索引不可用时仍回退完整观察，因此不是运行中 Agent 的 event-level paging。后续实现须先满足[同步事件读取弃用约束](.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md)，不能只给 `read()` 增加分页参数。
- 大会话首次 `beforeSeq` 仍在读取进程内同步构建代际索引，没有后台或并行预建；构建只按帧统计换行记录以记录偏移，不再逐行解码事件。本机 32k 事件夹具的 `benchmarks/session-open/window` 实测：尾部约 240 ms、冷 `beforeSeq` 首次约 70 ms、预热约 10 ms（2/2 通过，断言窗口结构与索引复用，不设墙钟预算，因此不是 CI 性能门禁）。成功解析的索引由有界进程内 memo 复用，预热页不再每个重解析约 7.3 MB sidecar；小于 2 MiB 的日志由 history 直接完整读取，因为无索引尾部可能慢于完整读取（949 KB：80–98 ms vs 26 ms）。
- Alpha.2 已显著降低长会话初始化、流式更新、代码高亮、布局与导航预览成本，但仍不等价于完整 variable-height Chat virtualization；Tool lazy 也不能替代它。
- Host 的普通 Agent loop 仍主要运行在一个 Node event loop；process worker 是显式 one-shot 旁路，不是透明的全局多核调度。
- 第一次不同的 broad SQLite query 仍可能同步占用一个 Host thread。
- Watchdog 是最后一道优雅停机保护，不是 steady-state 回收机制，也不保证十小时高并发绝不退出。
- macOS `run.command` 已具备自适应 4–16 GiB heap 与 Node reports，但不包含 Windows 外置 watchdog、safe supervisor 或 process-worker profile；物理 macOS 冷启动仍是主机资格验证的必需步骤。
- Process-worker SDK profile 的 stale `memory-admission` row 已删除；Alpha.2 的 Host Subagent runtime 默认把 continuable child pool 限制为 8。
- AgentTeams 已随 fork 维护；live Lead 指令使用官方 Host Steer adapter，inactive child 使用 Host Queue adapter。每次 DSH 或 AgentTeams 上游更新都必须重新跑两条路径、退休成员和冷队长邮箱测试。
- AgentTeams 的 append/claim/ack 仍会整份重写单个 mailbox JSONL；未读投影缓存已消除不变文件的每秒重读/解析，但超长高频写邮箱仍存在 O(N) 写放大。下一步只能在保持旧 JSONL 可读和归档历史完整的前提下优化。
- AgentTeams 的进程内 team lock Map 与 scheduler parked-attempt Map 仍有小量键保留；当前有界数据量不构成 P1，但后续应随 team archive/remove 回收。
- `AccountView.status` 新增 `needs-reauth` 与 `credentialIssue` 后，Host/Desktop 账户代码会校验两者，但客户端只按 `credential-stored`/`signed-out` 分支，还没有“重新登录”的产品文案或入口；补 UI 前不要假设用户能看到停放状态。
- 本条款原记录的「插件仍钉 Cordis `4.1.0`/schemastery `3.19.0`、harness peer `0.2.2-rc.1`」已随 0.2.3-alpha.2 插件 cohort 重定而失效：AgentTeams `0.1.31-dsh023a2.1`、subscriptions、AetherShell 与 Context 现均对齐 Cordis `4.2.0-alpha.1`/schemastery `3.20.0-alpha.1` 与宿主 `0.2.3-alpha.2`，`build.cmd` 的 staging 不再因此失败。
- Diagnostics 目前没有自动轮转，长期运行后需按具体文件人工归档。
- Subscriptions 的当前源码测试套件为 1944 项，全部通过（0 失败、0 跳过）：`pnpm --dir fork-plugins/dsh-plugin-subscriptions test`。插件源码与集成分支的 base 逐字节相同，因此该结果是集成分支的有效证据；整包升级仍按维护说明逐条挑入，不做替换。
- `verify-client-domain-graph` is red on this tree **and on a pristine `dsh-v0.2.1-rc.2` tree**: `pnpm exec tsx scripts/verify-client-domain-graph.ts` reports the same 87 violations from the same file→specifier pairs (23 CSS/SVG/WebP asset imports plus 64 TS imports across `ui-sidebar-documentpreview`, `ui-sidebar-browser`, `ui-settings-account`, `ui-plugin-manager`, `ui-workspace`, `ui-conversation`, and `ui-chat`; the `session-actions -> rows` CSS edges are part of that upstream set). This is inherited upstream client-ownership debt, not a fork delta: do not baseline, weaken, or suppress the gate. Clearing it needs the upstream `contract/` refactor; until that lands, report it as a retained red. Reproduce the baseline side with `git archive dsh-v0.2.1-rc.2 packages/client scripts/verify-client-domain-graph.ts | tar -x -C <dir>` and `pnpm exec tsx <dir>/scripts/verify-client-domain-graph.ts`; both trees print the identical 87.

## Dev Note

本文是 fork-local 维护参考，不属于 DeepSeek 官方文档网站，也不承诺当前 `upstream/master` 的版本号长期不变。每次上游合并、插件替换、默认值变化、外置 profile 变化或 Queue API 行为变化后，维护者必须在同一提交中更新本文；若某项被官方等价替代，应记录替代 owner 与验证，然后删除本 fork 的重复实现。

## Local reverse-engineering workbench (`.cc-carve/`)

**Behavior.** `.cc-carve/` holds the Claude Code reverse-engineering assets used to keep
the subscription plugin's Claude path faithful: segmented carves of client builds, the
desktop application's restored source tree, and the verified client binaries.

**Preservation rule.** The directory is local-only and git-ignored; an upstream merge
must not delete the `.cc-carve/` ignore entry in `.gitignore`. The assets are rebuilt
from public release artifacts (checksums in the desktop app's manifest) rather than
committed, so nothing here needs to survive a merge.

**Verification.** `git check-ignore -v .cc-carve` reports the ignore rule, and
`git status --porcelain` lists no path under `.cc-carve/`.

## mac-pool session identity and retry (fork)

**Behavior.** `llm-pi-ai` accepts a top-level `sessionHeaders` route switch. For
a named route the adapter sends the request's `sessionId` as
`X-Claude-Code-Session-Id` (omitted when the request carries no session id), the
owning session's display name as `x-cc-session-name` when it has one, and one
`x-client-request-id` per deliberate attempt. The base id is derived from the
request's conversation position (session, purpose, route, model, and message
identities), and `dsh-llm-retry` stamps an attempt nonce from its durable retry
record (`retryId:retry`) into `GenerateOptions.attemptNonce`; the adapter hashes
that nonce into the wire id, so a retry presents a new ledger id while repeated
dispatches of one attempt repeat theirs, and the attempt number still advances
within the logical request. A session id the member endpoint cannot accept fails
with `INVALID_REQUEST` before any network I/O. On such a route the three header
names are adapter-owned: a profile `headers` entry spelling one in any casing is
removed before the adapter value is set, so one field never carries two values.
A session display name is sanitized to the pool's accepted display set before
encoding: C0/DEL/C1 controls and U+2028/U+2029, the bidi/zero-width formatting
scalars (U+061C, U+200B–U+200F, U+202A–U+202E, U+2060–U+2064, U+2066–U+2069,
U+FEFF), and the reserved placeholder names `空闲`/`未知` (after trimming) are
refused by the pool, so the first two classes are dropped from the name and a
name left blank or reserved is not sent. The encoder itself only percent-encodes
the sanitized value. Each attempt also reports structured logger records on
start and settlement (route, model, endpoint URL, session id, attempt ledger id,
attempt number, response status, and the response's `x-cc-pool-request-id`).
Routes named by `sessionHeaders` log at INFO, where a deployment's default sink
retains them; those lines reuse the durable record's endpoint reduction (origin
and path only) and omit a failure's provider message and cause chain, because
either can echo a credential or request content. Other routes stay at DEBUG, and
a failure there still warns with the live provider text and cause chain. No line
carries request bodies, credentials, token counts, or session titles.

The mac-pool route is the only consumer: the pool binds its persistent
conversation key and its prompt identity, so every turn and tool continuation
of one conversation presents the same session while the pool reuses one prompt
identity for that prompt's tool continuations. The mac-pool plugin pins its
route's retry policy to `maxRetries: 2` with
`RATE_LIMIT`/`SERVER`/`POOL_REQUEST_CLOSED`, excluding `TIMEOUT`, `TRANSPORT`,
and `EMPTY_RESPONSE`: a timeout can follow dispatch, so resending it has an
unknown outcome. `POOL_REQUEST_CLOSED` is recoverable because the loop stamps a
fresh attempt id before the resend, making it a new pool ledger entry rather
than a replay of the closed one; the pool's `terminal` marker refuses only a
replay of the old id, so it does not veto that retry while the envelope still
calls the code retryable. The explicit list is used exactly, so the
pool's capacity and rate-limit codes are not appended; those refusals surface
with their `retry-after` instead of being retried automatically. Add the other
`POOL_*` codes to that list if the deployment decides those refusals should
retry.

**Preservation rule.** Keep `sessionHeaders` on the `cc-pool` route, and keep a
deliberate retry on a new wire id: a retry that reuses the failed attempt's id is
answered with `cc_pool_request_closed` and defeats recovery. Keep the attempt
nonce sourced from the durable retry record, and keep the adapter's attempt
numbering keyed on the conversation position so advances remain visible in the
log on a route that derives the ledger identity; a route outside that gate must
not hash messages at all. Keep adapter-owned session headers winning over a
profile header of the same name in any casing. Keep the diagnostics free of
messages, request bodies, credentials, token counts, and session titles.
`TIMEOUT`/`TRANSPORT`/`EMPTY_RESPONSE` stay out of the deployed explicit
`retryableCodes` until the deployment decides otherwise: resending a step that
may already have reached the model remains an open policy question. Do not
stamp these Claude Code headers on routes the switch does not name.

**Focused verification.**
`pnpm exec vitest run packages/llm/llm-pi-ai/tests/adapter.spec.ts packages/llm/llm-pi-ai/tests/config.spec.ts packages/llm/llm-pi-ai/tests/pool-error.spec.ts`
covers the stable session header, ledger-id reuse across a retry, a new id for a
new request, per-attempt numbering, the structured logger fields and their
levels, tool-continuation identity, an unconfigured route, the invalid-session
refusal, and the response/pool-request-id/cause capture.

## mac-pool durable request diagnostics (fork)

**Behavior.** `llm-pi-ai` accepts an optional top-level `requestLog` config that
persists the same structured request/response diagnostics as its logger to an
NDJSON file, because the deployment profile configures no logger exporter and
the process ring is lost on restart. Without `requestLog`, routes named by
`sessionHeaders` write to `$DSH_HOME/logs/llm-pi-ai-requests.jsonl`; `enabled:
true` writes every route, and `enabled: false` disables the file. `path`,
`maxFileBytes` (default 16 MiB), and `maxFiles` (default 8) locate and size the
file; rotation deletes the oldest rotation first and the retained set is capped
at 128 MiB (the per-file bound is clamped to that total and the file count to
the total divided by it). Records carry `ts`, `kind`, provider, model, endpoint,
session id, client request id, attempt, stream, and the settled status, pool
request id, and failure code — never messages, request bodies, credentials,
tokens, session titles, or provider failure text; the writer projects onto that
field list, so a later adapter field cannot leak content. The endpoint is
reduced to its origin and path, dropping userinfo and query secrets. Files are
created `0600` and directories `0700`; an existing active file whose group or
other permission bits are set is repaired to `0600` before the next append, and
a repair this process cannot perform refuses the write rather than appending to a
file others may read. Windows exposes no POSIX mode bits, so there the sink
inherits the file's ACL and cannot narrow an existing file. Writes are queued off the request path;
the first failure warns once through the plugin logger and later records keep
trying. The plugin mount reads loader configuration, so a profile change takes
effect at the next DSH start. The ledger identity (`clientRequestId` and attempt
number) is derived only for a route that sends it as a session header or that an
enabled log persists: `llm-pi-ai` passes `ledgerRoutes` only when `enabled: true`
covers every route, and every other route performs no message hashing, message
copying, or attempt bookkeeping. `llm-cc-pool` owns its durable sink separately:
it is off unless `requestLog` is configured, and an enabled sink without `path`
writes `$DSH_HOME/logs/llm-cc-pool-requests.jsonl`, so two plugins never share one
default path.

**Preservation rule.** Keep the pi-ai sink's own default (session-header routes
write below the harness home), keep the cc-pool sink opt-in, and keep the record
projection free of messages, request bodies, credentials, token counts, session
titles, and provider failure text. Keep the endpoint redaction: a durable record
must never carry userinfo or a query string. Keep the owner-only repair: a
pre-existing `0644` file must not keep a credential-bearing record readable
beyond its owner. Keep the ledger identity lazy: a
route outside `sessionHeaders` and `ledgerRoutes` must not hash messages or touch
the attempt map. Keep writes off the synchronous request path and keep the
one-warning failure behavior: a full disk or read-only path must not fail a model
request. Do not remove the 128 MiB retained-set bound when changing the rotation
bounds, and do not give both plugins one default file.

**Focused verification.**
`pnpm exec vitest run packages/llm/llm-pi-ai/tests/request-log.spec.ts packages/llm/llm-pi-ai/tests/adapter.spec.ts packages/llm/llm-pi-ai/tests/loader-composition.spec.ts packages/llm/llm-cc-pool`
covers temporary-directory writes, owner-private modes including repair of an
existing broader file, size rotation and
oldest-file eviction, the exact NDJSON field set and excluded content, endpoint
redaction including a non-URL fallback, the process log's retained-route
redaction (endpoint and dropped failure text) beside the unredacted DEBUG and
WARN lines, the non-blocking one-warning write
failure, disabled and enabled switches, the lazy identity gate, the real Loader
composition, the cc-pool default-off and distinct-default-path behavior, and
per-file 100% coverage of `src/request-log.ts`.

## mac-pool per-model reasoning defaults (fork)

**Behavior.** `llm-pi-ai` accepts an optional `reasoning` level on a `models`
entry or a `modelOverrides` value. It is that model's default thinking effort:
`resolveModel` reports it as `reasoning.defaultEffort`, winning over the route's
own `reasoning`, and the LLM seam materializes it into a request that names no
effort. Resolution refuses a default the model does not offer — checked against
the levels the entry declares in `reasoningEfforts`, or the installed catalog
entry's levels when that field is absent, so `off` counts only where it is
declared — and refuses any default on a model that does not reason. A stored
configuration keeps a refused default as that one model's diagnostic; a write
refuses it where it was written. No level is mapped, renamed, or clamped: a
configured level is either offered by the model or refused.

The mac-pool web profile gives each pool model its own default — `medium` for
`sonnet-5-5`/`opus-5-5`, `high` for `fable-5-1`/`mythos-5-1` — with
`low`/`medium`/`high`/`xhigh`/`max` declared and no `off`, so a request that
names no effort sends that model's level instead of leaving the provider's own
default in effect.

**Preservation rule.** Keep the model-level default winning over the route-level
fallback, and keep the model's offered levels as the only accepted values,
including the rule that `off` exists only when declared. Keep a non-reasoning
model refused rather than described without a default. Do not introduce level
aliasing or mapping.

**Focused verification.**
`pnpm exec vitest run packages/llm/llm-pi-ai/tests/catalog.spec.ts packages/llm/llm-pi-ai/tests/config.spec.ts packages/llm/llm-pi-ai/tests/adapter.spec.ts`
covers the materialized per-model default map, model-over-route precedence and
the route fallback in `resolveModel`, rejection of a level the model does not
offer (including `off`), rejection on a non-reasoning model, a catalog model's
inherited levels, a later duplicate invalidation, and the schema vocabulary.

## mac-pool dedicated DSH plugin (fork)

**Behavior.** `packages/llm/llm-cc-pool` owns the mac-pool route instead of a
profile `llm-pi-ai` provider block. It is a named Cordis function plugin
(`name`/`inject`/`Config`/`apply`, no default export) whose package manifest
declares `dsh.bundle.patch`, so installing the bundle mounts exactly one
`cc-pool` route and a composition without the bundle has no `cc-pool` provider
at all. The route facts are fixed in source: `anthropic-messages` against
`https://ccpool.tiancegames.com`, the `CC_POOL_API_KEY` reference, the
`x-cc-backend: direct` header, `X-Claude-Code-Session-Id`, the session's display
name as `x-cc-session-name`, and a per-attempt `x-client-request-id`, plus a
`normal` retry policy with 2 retries over
`RATE_LIMIT`/`SERVER`/`POOL_REQUEST_CLOSED` used exactly as written; `TIMEOUT`
stays out because the attempt can already have reached the pool, and the closed
request id is retryable because the loop stamps a fresh attempt id on the resend. The fixed catalogue is
`claude-sonnet-5-5`/`claude-opus-5-5` (128k output, `medium` default) and
`claude-fable-5-1`/`claude-mythos-5-1` (64k output, `high` default), all 1M
context, offering `low`/`medium`/`high`/`xhigh`/`max` and never `off`, with
`compat.forceAdaptiveThinking` on `text`+`image` input. The plugin registers no
configurable-provider entry, so the Models page cannot draft a route of its
own. It registers model discovery for the `llm-cc-pool` namespace as an
explicit read of the pool's `GET /v1/models` with the member credential as a
bearer token; the answer carries only `{ id, name }`, an empty listing is an
empty candidate list (not an error), and a missing credential, transport
failure, refused status, unreadable body, or non-JSON reply is a typed failure
rather than a fallback to the configured catalogue. Discovery never adopts or
writes a model. It reuses `dsh-llm-pi-ai`'s `PiAiAdapter`, credential
store/auth-context plumbing, profile resolver, request-log writer, and pool-error
classifier; it copies no transport or stream projection. `listModels` answers
from the compiled catalogue so the four models appear before a key is stored,
while a request without the key still fails loud with `MISSING_CREDENTIAL`. The
adapter also orders streams by the request's session id: the pool admits one
in-flight direct request per session and refuses a concurrent one with
`cc_pool_session_busy`, so a same-session request opens only after its
predecessor's stream settled, while different sessions stay concurrent and still
pass through the pool's global slot limiter. Any same-session request refused
with `cc_pool_session_busy` before it forwarded content — queued behind the
release or not — gets at most eight retries over 1.8 s, and a failure to open or
read the upstream releases the held session instead of leaking its lane; an
abort settles the wait immediately without opening an upstream request. No other
failure is retried there, so `cc_pool_rate_limited`/capacity 429s keep their
`Retry-After` for `dsh-llm-retry`, and the plugin adds no global or per-IP queue.

**Preservation rule.** Keep the route facts, catalogue capacities, default
efforts, and retry policy in plugin source and change them only with a plugin
version; a profile `llm-pi-ai` `cc-pool` provider block must not come back. Keep
the plugin free of a configurable-provider entry, and keep model discovery a
read-only candidate listing: it must not adopt models, write the profile, or
fall back to the catalogue when the pool cannot be read. Keep the discovery
endpoint (`GET /v1/models` on the fixed route base URL) and its bearer
credential tied to the route's fixed facts.
Keep the package `private: true`: no release family or npm baseline publishes
it, and `scripts/check-workspace-constraints.ts` keeps its directory out of the
release-member rules together with `packages/client/ui-settings-cc-pool`.
Keep pool failure classification in the generic adapter until a
dedicated move lands; do not add mac-pool-only branches to `llm-pi-ai`, and do
not duplicate its HTTP/SSE transport, context conversion, or stream projection.
Keep the base bundle and the shipped web profile free of an `llm-pi-ai`
`cc-pool` provider: the plugin is the only owner. `scripts/fork-plugins-build.ts`
stages this workspace package beside the four fork plugins and links it with
`dsh plugin --profile web add <staged directory>`, so a fresh profile installed
by `build.cmd` gets exactly that one `cc-pool` route. The build targets the
current profile format only and carries no legacy-profile detection, conversion,
or fallback. An old profile is converted manually with
`scripts/migrate-legacy-cc-pool-profile.ts`, which backs the profile and
`$DSH_HOME/settings.yaml` up, removes the legacy block structurally, and removes
the matching `settings.yaml` declaration before the missing-profile and
missing-package.json skips: a home with the legacy route and no web profile is
still cleaned, with a backup and without a profile marker. It ensures this
bundle/link, seeds, writes `.dsh-profile-migrations.json`, and tells the
operator to run `build.cmd` afterwards. It scans every non-profile composition
layer even when the profile patch is already clean, and its Host guard probes
`--host`/`--port` (default 127.0.0.1:3080): a Host answering there refuses the
run unless `--allow-running-host` is passed, a Host on another endpoint (another
`--host`/`--port`, or a profile override of the bound address) must be named
through those options because the guard cannot discover it, and an endpoint the
guard cannot verify fails closed instead of counting as clear. It uses the platform launcher default home
(`<checkout parent>/deepseek-harness-data` on Windows, `~/.dsh` on macOS and
Linux) when neither `--dsh-home` nor `DSH_HOME` is set, expanding a leading `~`.
A clean or hand-migrated profile without the marker still verifies the bundle,
seeds, and records the marker, so an interrupted run is resumable. The ordinary
root build is a precondition — on a clean checkout run `pnpm install`, then
`pnpm run build`, then this migration, then `build.cmd`.
That script is the only legacy owner and is deletable after every
maintained profile is migrated. A provider block in `llm-pi-ai` — including in
`fork-runtime/web/portable-profile.patch.yml` — would make both adapters claim
the route and plugin loading fails.
Keep the durable sink opt-in and on its own default path
(`$DSH_HOME/logs/llm-cc-pool-requests.jsonl`): an unconfigured plugin writes
nothing, and an enabled one never shares `llm-pi-ai`'s file.
Keep session ordering in this plugin and per session only: different sessions
must not be serialized or throttled, no global or per-IP queue may be added, the
retry must cover `POOL_SESSION_BUSY` alone (never `POOL_RATE_LIMITED`, capacity,
or a plain 429) for any request that has not forwarded content, an aborted wait
must leave the queue without opening an upstream request, and an open or read
failure must release the lane. Fiber disposal must settle requests still waiting
in a queue.

**Focused verification.**
`pnpm exec vitest run packages/llm/llm-cc-pool` covers the resolved profile and
catalogue, per-model default efforts, the retry policy, the read-only discovery
listing (endpoint, bearer header, `id` + `display_name` parsing, empty listing,
missing credential, refused status, malformed body, no adoption), absence of the
configurable directory, credential-free model listing, the fixed wire
request (endpoint, `x-api-key`, `x-cc-backend`, session headers, attribution,
adaptive thinking effort, output cap, no `speed`/`context_management`),
`MISSING_CREDENTIAL` before network I/O, the opt-in durable request-log records, fiber
disposal, session ordering (same-session request order, cross-session
parallelism, abort and abandoned-wait queue cleanup, error release, queued
request settlement on fiber disposal, the bounded `POOL_SESSION_BUSY` retry
including its dropped usage sample and an unqueued next request, a thrown opener
releasing the lane, and a promptly returned `cc_pool_rate_limited` 429 that is
never retried), and a real Loader composition proving the route exists
only with the plugin row installed.
`pnpm exec vitest run scripts/fork-plugins-build.spec.ts scripts/fork-profile-seed.spec.ts scripts/migrate-legacy-cc-pool-profile.spec.ts`
covers the staged workspace manifest (workspace peer ranges converted, no
build-time dependencies), the staged package/files, install-before-seed
ordering, the build not special-casing a legacy-looking profile patch, the
portable template owning no `cc-pool` provider, and the single dedicated
bundle/route selection. The migration spec covers structural removal of block,
quoted, and flow-map forms, comments/`!!js` preservation, the `settings.yaml`
section rewrite and its backup (including when no web profile or no
package.json exists, which cleans the document without a marker), backup/marker
writing, idempotent second runs, fresh-profile skips, home-patch and `--patch`
overlay scans on a clean profile, the adoption path that marks a hand-migrated
or interrupted profile, `--host`/`--port` parsing and the default 3080 guard
with `--allow-running-host`, the fail-closed behaviour on an endpoint the guard
cannot verify, the platform-specific launcher default home with `~` expansion,
and rollback after a failed step.

## CC pool three-marker prompt-cache policy (fork)

**Behavior.** `llm-cc-pool` defaults to the three authentic Claude Code 2.1.288
markers: `cacheTtl: 1h`, `extendedCacheBeta: true`, `cacheMarkerPolicy: cc3`.
`cacheTtl: none` is the accepted caching-disabled state: resolution removes
`cacheMarkerPolicy` and forces `extendedCacheBeta: false`, so the route writes no
markers and no extended beta. `cacheTtl: 5m` is not a supported loader choice:
the only marker policy is `cc3` and the schema defaults to it, so the default
combination of `5m` plus `cc3` is refused. `resolvePoolCachePolicy` refuses the
combinations that cannot serve: `cacheTtl: "1h"` requires
`extendedCacheBeta: true`, and `cacheMarkerPolicy: "cc3"` requires
`cacheTtl: "1h"` and `extendedCacheBeta: true`. `toolCacheBreakpoint` and
`compat.supportsCacheControlOnTools` are gone: the policy never marks a tool
declaration, so there is no switch to state one. Validation runs in `apply`
before the route registers and in the `internal/config` waterfall for settings
writes, so an impossible combination fails at load rather than at request time.
Its profile maps the resolved fields to pi-ai `cacheRetention`, the
`extendedCacheBeta` route option, and the route's own `cacheMarkerPolicy`.
`llm-pi-ai` accepts `extendedCacheBeta` on a route whose models speak
`anthropic-messages` and,
through pi-ai's single `onPayload` hook, appends
`extended-cache-ttl-2025-04-11` to the request's `betas` list; the Anthropic SDK
sends that list as `anthropic-beta`. The beta is never inferred from
`cacheRetention: long`, and no route adds a `scope` field or
`prompt-caching-scope-2026-01-05`.

The lifetime is class-aware on that policy. The adapter classifies the request
from `GenerateOptions.requestClass`, then `purpose` (compaction/session-title),
exactly as the wire-parity class does; a helper request keeps the API's default
five-minute lifetime, so its markers are `{type: "ephemeral"}` with no `ttl` and
the route's `extendedCacheBeta` is not declared for it. A main, subagent, or
unclassified request keeps the configured one-hour lifetime and the beta that
permits it. That reproduces the genuine client's split — helpers at 5m with no
beta, conversation requests at 1h with `extended-cache-ttl-2025-04-11` — on the
default wire, and it does not change the route-level policy fields: `cacheTtl`,
`extendedCacheBeta`, and `cacheMarkerPolicy` still validate and resolve as
above. A proved wire-parity request keeps its own intent and body, described in
the next section.

The three-marker policy is the route's only placement by configuration. The same
`onPayload` hook removes every `cache_control` the transport or a caller placed
from `system`, `tools`, and `messages`, opens the system array with the pinned
identity line `You are Claude Code, Anthropic's official CLI for Claude.`
(dropping a caller block equal to it so the line appears once), and marks exactly
three slots with the lifetime the class declares: the identity block, the harness
system block, and the last user message's trailing cacheable block. The billing
block the mac pool sends ahead of them stays unmarked, so the forwarded order is
identity then harness and the final order is billing, identity, harness. No
message before the last user turn is marked — the client's previous-message
breakpoint belongs to a different prompt branch — and no tool declaration is
ever marked. A request with no caller system prompt marks the identity and
last-user slots; a single-message request carries all three. The same hook then
writes the pinned client's top-level field order — `model`, `messages`, `system`,
`tools`, `tool_choice`, `metadata`, `max_tokens`, `thinking`, the remaining
fields, then `stream` last — and an absent `metadata` gains an empty object in
its canonical slot. That placeholder is what keeps the pool's spliced
`metadata.user_id` in place: the pool's forward-body editor writes the member
into an existing metadata object and appends a top-level `metadata` only when
the body has none, so the forwarded body keeps one metadata member in the
canonical position instead of a duplicate after `stream`. Other Anthropic pi-ai
routes keep pi-ai's construction order, their explicitly configured retention,
and their betas.

**Preservation rule.** Keep the three markers on the identity block, the
caller's filtered prompt block, and the last user block, keep the pinned field
order and the `metadata` placeholder, and keep the loud cross-field validation:
do not weaken them into a request-time failure or a silent fallback, do not
restore the previous-message marker, a tool marker, or a
`toolCacheBreakpoint`/`supportsCacheControlOnTools` switch. Keep the default
wire's section filter: `harness:source` and `app:web-surface` are never
forwarded and `harness:identity` is replaced by the pinned line; the caller's
other sections stay in assembly order. Keep the helper lifetime: a helper
request's markers carry no `ttl` and declare no extended beta, and the
route-level `cacheTtl` must not turn a helper into a one-hour request.
Keep the policy route-scoped: no default outside `llm-cc-pool`, no identity
block, field order, or default marker policy outside the `cc3` opt-in, no beta
from the retention tier, no `scope` field, no scope beta, and no change to
another pi-ai Anthropic route, `llm-deepseek`, or the subscription routes. Keep
every other pi-ai Anthropic route's `cacheRetention` explicit; do not add a
global payload or header hook, a `fetch` rewrite, or a mac-pool branch to
`llm-pi-ai`. Keep both transformations on the one `onPayload` assignment; a
second assignment on the same route would silently drop the other policy. This
layout is the route's default wire under its default policy, served whenever
`ccWireParity` is false — the default — and whenever the capability probe has not
proved the wire; it is also what a request that carries the wire falls back to.
Keep the three markers, the class-decided lifetime, pinned order and
route-scoped behavior on that default wire: do not reproduce CC's
`markerIndices` fork/compaction prompt planner or infer one hour from a
subscription.
The opt-in wire parity section below replaces the body only on a request the
member endpoint proved the capability for.

**Focused verification.**
`pnpm exec vitest run packages/llm/llm-cc-pool packages/llm/llm-pi-ai packages/compaction/compaction-basic`
covers the default three-marker body with a marked identity block and caller
prompt block, the helper request's five-minute markers with no `ttl` and no beta
beside a main and subagent request's one-hour markers with the extended beta,
the dropped `harness:source`/`app:web-surface` sections and replaced
`harness:identity` on the cc3 wire and on parity helpers, the sectionless cc3
main/subagent fallback that drops the current and named harness paragraphs and
prepends the pinned identity once while leaving arbitrary caller text intact,
the compaction
request's attached `systemSections`,
the unmarked assistant turn before the last user block, the
single-message and no-system-prompt requests, the pinned top-level field order,
the empty `metadata` placeholder in its canonical slot, the absence of a tool
marker and of the removed field, the load-time resolution of `none` (no marker,
no extended beta), the refusal of `cc3` outside `1h` and of `1h` without the
beta, the beta header only on the pool route, a
second Anthropic route's unchanged pi-ai field order and retention and absent
identity block, DeepSeek with no marker or cache beta, the refusal of `cc3` on a
non-Anthropic route, and the Loader composition.

## CC wire parity (implemented, off by default)

**Status.** CC wire parity is implemented on the cc-pool route and off by
default: `llm-cc-pool`'s `ccWireParity` defaults to `false`, and the route serves
the default three-marker wire until the member endpoint proves the capability
for the pool build that answered. It reproduces the genuine Claude Code
2.1.288 first-party desktop wire. The authoritative evidence, body/header rules,
code delta, corpus and exclusions live in
`mac-pool:development/CC-WIRE-PARITY-DESIGN.md` (v7); this section is the
DSH-side summary and must stay consistent with it. The DSH writer is
`packages/llm/llm-pi-ai/src/adapter.ts` (`resolveCcWireParityRequest`,
`ccWireParityHeaders`, `withCcWireParityBody`, `withAnthropicPayloadPolicy`);
the profile fields and the owned header names are in
`packages/llm/llm-pi-ai/src/config.ts`; the route flag, capability probe and
503 fallback are in `packages/llm/llm-cc-pool/src/{config,discovery,index,pool}.ts`;
the response marker is read in `packages/llm/llm-pi-ai/src/pool-error.ts`; and
`GenerateOptions.requestClass` is declared in `packages/llm/llm/src/types.ts`.

**Anchor rule.** Emit the carved behavior, with a less-emitting fallback only
where a gate is genuinely unavailable. DSH never sends a `cache_control`
marker, a TTL, or a cache beta on the wire: the member headers state the cache
intent and the worker owns the plan. The worker's 1h TTL mirrors `loe`: OAuth +
`user:inference`, overage not explicitly true, allowlisted source, no force-5m
override. Absent overage is the client default (not using), not unknown.
Scope, extended beta and cache-diagnosis keep their own gates. Server acceptance
is not a design input; a rejection removes a token or fails, never adds one.

**Scope.** The wire covers `main` and `subagent` with a real static/dynamic
boundary, and helpers (compaction/auxiliary) only in the conservative form: no
billing, no identity insertion, no markers, which under-emits the subscription
helper's billing + identity + three five-minute markers because the worker
helper frame does not admit them. A main/subagent request with no
boundary, an empty static/dynamic run, an in-history prompt mismatch, an
unclassified one-shot or no-system is served the default non-parity
body/headers for that request, not a 400. Custom base URL, gateway,
non-firstParty and experimental off keep the route on that default wire and
claim no parity. HIPAA tainted/unknown and prompt caching disabled
(`enablePromptCaching=false`) stay on the wire. HIPAA tainted/unknown suppresses
scope, extended beta and cache-diagnosis and forces the five-minute body
lifetime, because a `ttl:"1h"` marker and the extended beta are one wire form;
a HIPAA-clear state keeps the `loe` decision. Caching disabled means no
markers. The default wire would retain cc3's one-hour, beta-declaring
main-request markers and is wrong for these states. The rejected `disabled` token is a
header/intent value, not the "caching disabled" deployment state; they are
distinct. `workflow`, agent-type and the `disabled` token are outside the wire.

**Capability and ownership.** The worker is the executable cache-policy owner;
the Swift pool is transport and member validation. The member endpoint serves
`GET /v1/capabilities` (same member auth) returning
`{protocol:2,ccWireParity:1,buildId}`, and only a `200` answer carrying that
exact triple proves the capability. `buildId` is the packaged app's stable build
identity (`MacPoolBuildId` in `Info.plist`, the same value `/health` reports,
not a generated id) and is absent on an unpackaged run, which therefore proves
nothing. Every other outcome — a 404 or other non-200 status, timeout, malformed
reply, or absent `protocol`/`ccWireParity`/`buildId` — leaves the route on its
default wire. The server accepts the three member headers only when the selected
worker advertises `ccWireParity` in the separate `wire_profile_capabilities`
frame, not `hello_ok`; otherwise the pool returns
`503 cc_wire_parity_unavailable` with `x-cc-wire-parity-unavailable: 1` before
forwarding bytes, and DSH treats only that marked 503 on a request that carries
the wire as evidence against the proof: it drops the proof, immediately serves
the default wire, and schedules another probe after a 30 s cooldown so the
refusal is not a permanent fallback. Old pool + new DSH keeps the default wire; new pool +
old worker is the marked 503; rollback disables DSH `ccWireParity` and
invalidates the positive probe before rolling back the pool. A positive probe is
cached only for the same endpoint and pool build: DSH re-probes at profile load,
on a replaced `CC_POOL_API_KEY`, after a failed probe's bounded backoff, and
after a marked refusal's cooldown, so a pool restart at a new build is not
probed until one of those triggers runs. A successful proof is not polled. A
one-hour A-off route revalidates its grant on the 60 s lease schedule while mounted.

**Member contract.** Three headers, all present or all absent:
`x-cc-request-class` (`main|compaction|auxiliary|subagent`; `workflow`
rejected), `x-cc-system-layout` (`none|boundary:<n>`), `x-cc-cache-intent`
(`main|helper|off`, the v7 intent set; no `disabled`). Values are exact
lower-case tokens, 1-32 printable ASCII bytes, no trim/case folding, exactly one
occurrence; repeated/empty/oversize/unknown/non-printable is a typed 400 after
session-name validation and before body decode. `boundary:<n>` is exactly
decimal 1-8, no leading zero/sign/space; a bare boundary, 0, 08, +1, padded or 9
is a 400.

The v2 request frame adds `requestClass`, `systemLayout`, `cacheIntent`,
`staticBlockCount`. Presence is counted from raw keys; explicit null,
partial/all-null, empty or unknown is invalid; absent keeps the frame
byte-identical. `staticBlockCount` is an integer 0-8. The total table is:
main/main/boundary:n/n; main/off/boundary:n/n; subagent/main/boundary:n/n;
subagent/off/boundary:n/n; compaction/helper/none/0; auxiliary/helper/none/0. Any
other combination is a typed member 400 and a worker frame rejection before
forwarding. `cacheIntent` is the complete cache-behaviour selector — `main`
writes the worker's cache plan, `off` writes no marker, no TTL, and no cache beta
on the same class and layout, `helper` is the conservative helper form (a helper
never declares `off`) — while class selects billing/identity and the body form.
v1 refusal is three layers: member API 400, pool encoder, worker parser; v1
bytes/goldens stay unchanged. The off wire keeps today's upstream
`x-claude-code-request-class: main` only when the caller supplied none; the on
wire replaces it with the frame class.

**Body.** Member-side main/subagent: `[identity, static, dynamic]` only when
the pre-transform section join equals the effective leading system text;
identity is the exact interactive CLI line `Gw`, first and unmarked; static is
the reordered set of all `stable:true` sections except identity (drop
`harness:source`/`app:web-surface`, replace `harness:identity`); dynamic is the
non-stable remainder. Do not reuse the subscription route's single-shared block
or `DEFAULT_CLAUDE_IDENTITY_LINE`; the wire has its own builder. Final pool-side
system is `[billing, identity, static, dynamic]`: the worker inserts the
existing billing block at `system[0]` with its existing bytes before computing
indices; DSH does not send billing. In-history mismatch, empty static/dynamic,
no-system or unknown class is served the default wire, which applies the same
section filter (drop `harness:source`/`app:web-surface`, replace
`harness:identity`). Helpers send the caller's non-harness system with no
identity/billing, layout none, no markers; when a helper request states matching
sections the filter runs, and a helper that states none keeps its replayed system
unchanged. DSH sends no
`cache_control`; the worker strips member markers and writes identity unmarked,
static/dynamic/last-user with one TTL decision. Static scope only when the body
scope gate (`Tse` + boundary/static) holds; 5m static is
`{type:"ephemeral",scope:"global"}` with no ttl. Empty static is not a boundary.
Billing/identity are main/subagent only; helpers get neither. The worker uses
`staticBlockCount` and the identity text, not a leading-prefix guess.

**TTL and facts.** The worker owns this decision; DSH declares only the cache
intent and sends no TTL of its own. 1h mirrors `loe`: first-party
OAuth/committed token with `user:inference` (pro/max included), overage not
explicitly true (absent/false is the client default; a last-observed true fact
suppresses 1h until a non-true observation), the source is allowlisted by the
`XNe` fallback (`repl_main_thread*`, `sdk`, `auto_mode`, `memdir_relevance`) or
an optional explicit config, and no force-5m/env/settings/frontmatter override.
`XNe` is used, not rejected. 1h is the default for a subscriber main request; 5m
only for non-subscriber/non-allowlisted/true overage/force-5m. HIPAA is
tainted/clear/unknown/not-applicable: clear is a fresh accepted document with no
hipaa taint, not `settled`; not-applicable is pro/max policy-read-ineligible;
scope/extended/diagnosis only for clear/not-applicable; a tainted or unknown
state also forces the five-minute body lifetime, so the worker never writes a
`ttl` its header cannot license. Fix the policy-limits URL to
`/api/claude_code/policy_limits` everywhere.

**Beta/thinking.** Keep every non-cache plan identifier. Keep scope site 9 only
when the body scope gate holds; extended site 19 only on 1h; diagnosis site 21
only when the session latch is armed; suppress context-hint always; omit evict,
keepalive and message-threads (declared deviation). Ignore member cache tokens
and body `betas`; never append a member token. Thread a typed worker cache plan
into the sealed engine via a new `cacheTtl` input; this needs a `vendor/engine`
patch and re-seal. DSH writes `thinking.display:"updates"` on a request that
enables thinking; the worker probe keeps `{type,budget_tokens}` and drops only
`display`, so site 16 fires; the forwarded body keeps `updates`. Withhold
`eager_input_streaming`: the pinned carve leaves the first-party
fine-grained-streaming field off by default and the subscription route omits it,
so `llm-cc-pool` sets `supportsEagerToolInputStreaming:false`, and the adapter
removes the `fine-grained-tool-streaming-2025-05-14` beta pi-ai derives from
that compat on the cc3 and parity wires. Remove the cache betas the
worker plans from `payload.betas` and drop the member when none remain, instead
of sending an empty `anthropic-beta`. `rejectedBeta` is v2-only with the three
wire-parity cache identifiers, set only for an upstream 400 naming a forwarded
token with `issued=true`; v1 must not send/receive it; latch only
cache-diagnosis per `sessionKey`; first cut is fact+latch, not transparent
replay.

**Engine/pins.** The digest covers only `index.ts`; changing
`request.ts`/`request-policy.ts` is invisible and "bump expectedEngineBuild"
alone causes `engine_incompatible`. Widen `engineBuildOf` and
`digestOfUnique`/`entryPointsOf` to all engine modules, regenerate
written/remote-worker-src/artifact manifests, update `dependency-pins.json`,
`version-matrix.json`, `ServiceManifestHealthTests`, installed
`direct-config.json` and the runbook in the same release.

**DSH implementation.** The wire is implemented once in `llm-pi-ai`, gated by
`PiAiProviderProfile.ccWireParity` (default false); only `llm-cc-pool` sets it,
and only after `config.ccWireParity` is true and a live capability proof exists
(`packages/llm/llm-cc-pool/src/index.ts`). The flag is not self-granting:
`resolveProfiles` refuses `ccWireParity` unless the resolving caller supplies a
capability proof (`PiAiCcWireParityProofs`, endpoint plus build id) for that
route, and the proof endpoint must share the profile's origin
(`packages/llm/llm-pi-ai/src/config.ts`). `llm-cc-pool` passes the proof its
probe returned, and the generic plugin resolves loader configuration with no
proof, so a hand-written or settings-written profile cannot enable the wire.
`PiAiProviderProfile.ccWireParityCache`
(`main|off`, default `main`, refused without `ccWireParity`) is the cache intent
a main or subagent wire request declares; `llm-cc-pool` maps `cacheTtl: none` —
the route's caching-disabled state — to `off` and every other lifetime to
`main`, and helpers always declare `helper`. `off` sends the same wire body with
no markers, no TTL, and no cache beta, so the wire does not require `cc3`,
`cacheTtl: 1h`, or `extendedCacheBeta`; a caching-disabled route stays on the
wire. `llm-cc-pool` remains a `PiAiAdapter` subclass for profile/catalogue/session
ordering and does not rewrite body or headers. `GenerateOptions.requestClass`
(`main|compaction|auxiliary|subagent`, declared in `packages/llm/llm/src/types.ts`)
is stamped by the conversation owner for main/subagent and by helper producers
for compaction/auxiliary; the adapter's `ccWireParityRequestClass` reads the
explicit class, then `purpose` (compaction/session-title), and serves a request
that states neither as the default non-parity request — it never falls through
to main. In `withAnthropicPayloadPolicy`, the parity branch uses
`options.systemSections`, builds `[identity, static, dynamic]`, strips every
`cache_control`, applies the field order/metadata/thinking/eager/beta rules, and
adds no markers; if sections or class are absent, the request is served the
default wire. A `cc3` request (and a parity fallback) uses the same section
filter: drop `harness:source`/`app:web-surface`, replace `harness:identity`,
keep other caller sections; a helper that states matching sections forwards the
filtered caller text, layout `none`, no markers. `compaction-basic` supplies
those sections from the current assembly because it replays the committed system
message; a helper or a main/subagent request without a matching assembly drops
the exact DSH identity, source and Web-surface paragraphs by their owned texts
(named section texts cover a versioned assembly that still states them), removes
a caller paragraph equal to the pinned identity line before the policy prepends
its own copy, and leaves every other caller paragraph untouched. Only a whole
paragraph compares equal; an older value-bearing paragraph with no section
identity is not guessed at. The owned fallback texts mirror
`packages/core/system-prompt` and `packages/context/harness-dev-context`; a
change there must update the adapter constants and their tests. The three `x-cc-*` headers are added in the adapter's existing
per-request header construction; they are adapter-owned on every route, a
profile that spells one is refused at resolution, and the request construction
also strips it. That construction also removes the worker-planned cache betas
from a deployment `anthropic-beta` header before pi-ai derives the request's
`betas` list: pi-ai sends the profile header itself and derives the member from
it, so dropping only the payload member leaves the profile's cache betas on the
wire. Non-cache betas keep their order, and a header with no remaining beta is
removed rather than sent empty; `packages/llm/llm-pi-ai/tests/wire-parity-body.spec.ts`
covers both the parity request and the unchanged non-parity request.
`llm-cc-pool` only adds the profile field and the capability
probe. The probe is a member HTTP request at profile load, on a replaced member
credential, and after a failed attempt's backoff; it is not a model/account
request and it requires the pool's build identity. The same reply may also
carry `aOffHipaaCache: "downgrade"`, and the route refuses a one-hour
non-parity main or subagent dispatch without it (see the A-off HIPAA cache
section below). A successful proof is not polled on a schedule. A one-hour
A-off route revalidates its grant every 60 s while mounted. A failed load probe — including a rejected member
credential lookup — retries with bounded backoff (2 s doubling to 60 s) and logs
the attempt and next delay at warning level, so one failure does not leave the
process permanently on the default wire. The first routed request awaits the
initial probe under a 6 s deadline and then proceeds on the configured default
wire if it has not answered, while the retry schedule keeps running; cancelling
that request ends the wait instead of marking the deadline expired. A marked
`503` on a request that carries the wire withdraws the wire proof and the A-off
cache grant together and schedules another probe after a 30 s cooldown, so the
refusal is not a permanent fallback and the next answer must re-establish both
facts; the proof is on, so no probe generation or retry timer can be pending,
and the cooldown bounds probe traffic. A one-hour A-off route additionally
revalidates its grant on a lease schedule (see the A-off section below). Proven
and failed probe transitions are logged at info/warning with the build id but no
credential. Routes without the wire and other providers keep their current
bytes. The request log records the attempt's route, model, endpoint, status and
pool request id; it never carries the body, the headers, or the section plan.

**Known limitation: no durable record of the parity system prompt.** The parity
wire's model-visible system text — `[identity, static, dynamic]`, including the
sections it drops (`harness:source`, `app:web-surface`), the identity section it
replaces, and the stable/session reorder — has no per-request record in the
session log. This is a deliberate exception to the repo's model-visible⟺logged
rule for this rewrite: the source system text is in the log as
`system/message`, but the shipped grouping depends on the adapter version and is
not reconstructable from the log alone. The subscription Claude route publishes a
record through `ctx.llmRequestRecord` (`llm/request-record`,
`packages/llm/llm-request-record`); the pi-ai path cannot publish the same record
without changing that persisted type, so this checkout does not attempt it. The
seam is otherwise ready: the
pi-ai `onPayload` hook is awaited before every send, so `llm-cc-pool` could pass
a recorder into `PiAiAdapter` and record the built system before the POST. What
blocks it is the durable vocabulary: `LlmRequestRecordData` is a `v:1`,
required-on-read session event whose `provider` is the literal `'claude'` and
whose payload carries only `systemBlocks` — no section plan. Recording a
cc-pool parity request therefore needs an optional section-plan field (and a
producer discriminant that distinguishes this builder), which is a Session
persistence-type change under `docs/persistence-changes/` and needs its own
`same-version` or `version-bump` acknowledgement; recording it under
`provider: 'claude'` would corrupt the discriminant's meaning. The request log is
not a substitute: it is deployment-local, opt-in, deliberately content-free, and
never tied to the session. Do not add a field or event there without that
acknowledgement record and the reader-compatibility review; the follow-up is a
separate change that also documents the new field in the record service README.

**Acceptance.** The wire parity change commits
`mac-pool:development/CC-WIRE-PARITY-corpus/` with cases, pinned identities,
injected facts, expected raw body SHA/headers/order/markers, baseline raw bytes,
runner and matrix. `run.py` CLI is `--case <id>|--all`, `--boundary
member|frame|upstream|response|all`, `--matrix`, `--capture-baseline`,
`--compare-bytes`, `--reset-capability`, `--report json`; exit 0 pass, 1
mismatch, 2 invalid. Pinned identity makes `metadata.user_id` deterministic.
Baseline comes from the pre-wire-parity pool and DSH bundles; the old worker is
that bundle; new artefacts are the wire parity commit.

The matrix is one expected outcome per cell. The DSH column names the build
under test: `old` is the pre-wire-parity build, and `off`/`on` are this build
with `ccWireParity` false or true.

| DSH | pool | worker | expected |
| --- | --- | --- | --- |
| old | old | old | default-wire success |
| old | old | new | default-wire success |
| old | new | old | default-wire success |
| old | new | new | default-wire success |
| off | old | old | default-wire success |
| off | old | new | default-wire success |
| off | new | old | default-wire success |
| off | new | new | default-wire success |
| on | old | old | default-wire success (probe absent) |
| on | old | new | default-wire success (probe absent) |
| on | new | old | 503 `cc_wire_parity_unavailable` |
| on | new | new | wire parity success |

Rollback sets `ccWireParity=false`, reloads, resets the probe, verifies no
`ccWireParity:1`, then installs the old pool.

Gates: DSH `pnpm run typecheck`, `build`, `doc-sync`,
`verify-config-catalog`, and `pnpm exec vitest run packages/llm/llm/tests
packages/llm/llm-pi-ai/tests packages/llm/llm-cc-pool/tests
packages/experimental/auto-review/tests packages/experimental/translator/tests`
(exit 0); worker `node development/direct-worker/scripts/run-tests.mjs
--summary /tmp/CC-WIRE-PARITY-worker-tests.json --require-no-skips` (0 failed/
0 skipped, updated counts); Mac
`development/scripts/change-gate.sh --stage development/swift --only-testing
<affected suites>` plus `xcodebuild test -scheme MacPool -testPlan MacPoolTests`
(0 failures, updated 2893/16). Simulation adds `testCCWireParityOn` and
`testCCWireParityOff` to `MacPoolSimulationTests`; run
`development/scripts/simulate-dsh.sh --case testCCWireParityOn` and
`--case testCCWireParityOff` (exit 0; tests assert their own bodies/headers/hashes;
there is no `--json`). Real v2 goldens via `v2-golden.test.ts` and
`CrossLanguageGoldenTests` after fixing the known drift; `verify-goldens.py`
for v1; installed acceptance
`xcodebuild test -scheme MacPool -testPlan MacPoolTests -only-testing:
InstalledAppAcceptanceTests/testInstalledArtifactWithCcWireParityHeaders` (0
failures, expected SSE); manifest commands `regenerate-source-manifest.py`,
`worker-parity.py refresh`, `artifact-manifest.py refresh` then verify; security
review at `development/CC-WIRE-PARITY-corpus/SECURITY-REVIEW.md`, gated by
`test -s` and a checklist. No install until all pass.

**Explicit exclusions.** Helpers under-emit billing, identity, and the three
five-minute markers versus the carve title/compaction; evict/keepalive/message-threads/context-hint are omitted;
`workflow`, agent-type and the `disabled` token are outside the wire; prompt
caching disabled still carries the wire but emits no markers; no live capture.
`XNe` is used as the fallback, 1h is the default for a subscriber main request,
absent overage is not overage, and HIPAA suppresses scope/extended/diagnosis and
forces five minutes because the 1h marker and its beta are one form. The default
three-marker/no-scope wire remains the shipped
wire while `ccWireParity` is false or the endpoint has not proved the capability.

## CC pool A-off HIPAA cache downgrade (fork)

**Behavior.** The pool's `GET /v1/capabilities` reply may carry
`aOffHipaaCache: "downgrade"` beside `{protocol: 2, ccWireParity: 1, buildId}`.
`llm-cc-pool` reads it as one capability answer scoped to that endpoint and pool
build: `probePoolCapabilities` returns `{proof, aOffHipaaCache}` or nothing, only
the exact lower-case token grants the field, and a missing or malformed value
leaves it unavailable without withdrawing the wire-parity proof beside it. The
route probes when `ccWireParity` is true or its cache policy writes a one-hour
main/subagent marker, so the default one-hour route probes even with wire parity
off; a caching-disabled route that does not request the wire sends no probe.

On the non-parity wire the adapter admits a main, subagent, or unclassified
dispatch only while the current answer carries a live A-off lease; otherwise it
throws `LlmError` code `POOL_A_OFF_HIPAA_CACHE_UNAVAILABLE` with
`retryDisposition: "forbid"` before any provider request. It never sends the
one-hour marker and never substitutes the five-minute lifetime. The grant lives
inside the answer state rather than beside it, so it is scoped to the answering
endpoint and pool build and is replaced atomically with the next answer. Its
expiry is a two-minute lease: a live lease is revalidated at half its lifetime
(60 s), an answer that withholds the token clears it, and an expired lease is
refused until a fresh answer carries the exact token. That bound exists because
an A-off request sends neither the wire headers nor the marked 503 that would
reveal a silent swap to an older pool build. Admission runs immediately before
every upstream open — after the load probe, after a session-queue wait, and
after a session-busy retry — so a credential refresh that withdraws the grant
while a request waits cannot let it open under the stale permission. A helper
(`compaction`, `auxiliary`) keeps the API's default five minutes under `cc3` and
is exempt; `cacheTtl: none` sends no marker and needs no permission.
`llm-pi-ai` exports `isHelperRequest` so the gate reuses the adapter's class
mapping instead of restating it. A proved parity route is unchanged: the worker
owns its cache plan, and an A-on request or its cc3 fallback is not gated. A
revoking probe (profile load, replaced credential, marked 503) clears the answer
before asking; a lease revalidation keeps it in force until the answer replaces
it, so a transient probe failure does not withdraw a live lease early. A marked
`503` withdraws the wire proof and the A-off grant together because the selected
worker changed; the cooldown probe re-grants only on the exact token. Probe
answers log the permission at info when advertised and at warning when absent;
the typed refusal is the visible failure a deployment sees.

**Preservation rule.** Keep the one probe answer as the sole source of both
facts; do not add a config field, a per-request heuristic, or a silent fallback
lifetime. Keep the token comparison exact and case-sensitive, keep the A-off
grant unavailable without the exact triple, and keep an absent or malformed
field from failing the A-on proof. Keep the A-off refusal before provider
dispatch at every open point, and keep `cacheTtl: none` and the cc3 helper
lifetime outside it. Keep the grant inside the answer state with a finite lease,
keep its refresh/recheck schedule, and keep the marked-503 behavior (wire proof
and cache grant withdrawn together). Do not let `cc3` or any other provider
route read the capability.

**Focused verification.** `pnpm exec vitest run packages/llm/llm-cc-pool
packages/llm/llm-pi-ai` covers the exact-token parse, missing and malformed
values, the unproved reply, the A-off one-hour dispatch with and without the
field, the helper exemption, the typed refusal with no provider request, the
credential reset, the marked-503 withdrawal and cooldown re-grant, the lease
revalidation and expiry, the queue-wait re-check, the unchanged A-on wire and
fallback, and the existing probe triple. `pnpm run typecheck` and oxlint cover
the export and contracts.

## CC subscription pool settings page (fork)

**Behavior.** `packages/client/ui-settings-cc-pool` adds the **CC subscription
pool** Settings page. It edits the `llm-cc-pool` profile entry through the
shared configuration form (the volatile `models` field, written as one whole
array or removed with `unset` to return to the composition's catalogue) and the
`CC_POOL_API_KEY` credential through the credentials domain (write-only: the
value never returns through a read). **Sync from pool** calls
`ctx.remote.llm.discoverModels('llm-cc-pool', { provider: 'cc-pool' })` and
stages a merge into the rows on screen: an id the table already holds keeps its
name, capacities, and default effort, an id only the pool lists is appended with
placeholder capacities (1M context, 128k output, medium effort) and a
*From pool* marker, and rows the pool no longer lists are dropped only after the
confirmation dialog (keep-and-sync stages the additions without deletions). The
merge is a draft; the existing **Save** is still the only write. An empty,
repeated, or unreadable listing, a refused interrogation, or a missing token
reports the reason and leaves both the rows and the settings document untouched.
The page registers into `settings.section`
with `ctx.configForms.whileServed(['llm-cc-pool'])`, so it appears only while
the Host plugin is composed, and it is enabled from the base web bundle
(`packages/bundle/web-app`) rather than from the provider bundle. The Host
plugin now declares the volatile catalogue and calls
`settings.configure({ auto: false })`, so the generic auto-generated configuration
page is not the surface for this entry; the earlier section's "no settings
namespace" rule is superseded for that catalogue field only.

**Preservation rule.** Keep the page out of the generic Models page and the
`llm-pi-ai` configurable-provider directory: the catalogue is edited here or by
the Host bundle's configuration, and pool candidates reach it only through the
explicit sync plus a save, never through automatic adoption. Keep the
credential literal out of the settings document and out of the page's snapshot.
Keep the sync's merge rules: existing rows keep their own fields, added models
start from the safe placeholders, and a removal needs the confirmation.
Keep `src/client/contract.ts` in step with `packages/llm/llm-cc-pool`'s
`pool.ts` and `config.ts` (entry id `llm-cc-pool`, provider `cc-pool`,
`CC_POOL_API_KEY`, the five efforts, the `CcPoolModel` fields); a browser bundle
cannot import those Host values, so the mirror is intentional and must change
with them. Keep the package `private: true` like `packages/llm/llm-cc-pool`: the
web-app bundle composes it from this checkout, and no release family or npm
baseline publishes it.

**Focused verification.**
`pnpm exec vitest run packages/client/ui-settings-cc-pool` covers the draft
validation (blank/duplicate ids, blank names, non-positive capacities, levels
outside the five, empty list), the staged form and its revision fence, the
credential read/write outcomes, the pool listing validation and id merge, the
sync's empty/duplicate/invalid/refused/no-token outcomes with no settings write,
the removal confirmation and its keep-and-sync alternative, the section
registration and teardown, the component's fields and error reporting, and a
synthetic Host round trip (load built-ins, edit, sync, save, reset, reload) that
also proves no other provider's section is touched.
`pnpm run verify-client-ui-i18n`, `verify-client-packages`,
and `verify-package-readme-model-experience` cover the package surface and copy.

### Windows Web startup path and startup cost

`run.cmd` starts the built CLI directly: `node --expose-internals "%~dp0apps\cli\lib\bin.js" web --patch fork-runtime\diagnostics\cordis.patch.yml [--patch %DSH_HOME%\profiles\web\memory-limits.patch.yml] --patch fork-runtime\web\perf.patch.yml`. Two pnpm invocations no longer precede the Host; `--max-old-space-size` stays 32768 with the previous report flags because a few live 150–320 MB Sessions need several GiB of heap each. When the built entry is missing, the launcher prints a `build.cmd` hint and falls back to the original `pnpm ... exec node --expose-internals --import tsx/esm apps\cli\src\bin.ts web` launch with the same patches, so an unbuilt tree still starts; `DSH_CLI_ENTRY` overrides the built entry path for fixtures and alternate builds. A missing `.dsh-build/client-build-environment.json` prints a staleness warning without blocking. There is no source-vs-artifact timestamp marker to consult, so after changing source the operator must rerun `build.cmd`; the warning only reports that no complete build record exists. `run.command` (macOS) is not isomorphic: it delegates to `scripts/fork-macos-runtime.sh`, which resolves a default `DSH_HOME` and selects heap/report options from RAM, but it still launches the TypeScript source through pnpm and passes no fork patches, so it does not gain the built-entry start; porting it is separate work.

`fork-runtime/web/perf.patch.yml` is the last overlay `run.cmd` passes, after the profile patch and the optional memory-limit overlay, and carries three rows. `client-hmr` polls client bundles every hour instead of every 500 ms; production builds do not rewrite bundles, and `pnpm run dev:web` spawns its own `dsh web` without this overlay, so the development rebuild watcher keeps its default polling. `session-controller` sets `historyPageMaxBytes: 2097152` and sets `listProjectionExcludeKeys` to detail-only keys whose only consumers are surfaces of an opened Session: `contextHeaders`, `turnOutline`, `sessionStats`, `todos`, `userQuestions`, `plan`, `goal`, `permissions`, `modelSelection` and `imageLimits`. Those surfaces receive complete control/follow projections and on-demand `session.projections` reads, so list hints may omit them. The keys the catalog itself reads stay in the hints: `title` and `sessionListMetadata` (row/hover title, blank and recency), `agentPreset` (session header before its baseline, blank-session restore), `subagent` and `subagentCatalog` (sidebar child labels, child catalog rows), and `subagentTiming` plus `tokenUsage` (subagent header rows for unopened children). `contextPressure` and `contextBreakdown` also stay: the dsh-context agent graph folds them from catalog rows (`fork-plugins/dsh-context/src/client/agentTree.ts` `agentStatsOf`). `typert-gateway` keeps upstream's `websocketCompression` (`'deflate'` default) and sets `websocketCompressionThreshold: 0` so every frame is deflated; the fork's old `streamCompression` row is gone.

**Preservation rule.** Keep the built entry as the default start, the 32768 MiB heap, the report options and the `DSH_HOME` default; do not restore the unconditional pnpm preamble. A patch target replaces the row's whole `config`, so the perf overlay's `session-controller` row is the run.cmd launch's complete controller configuration: any deployment that sets `idleSessionRetentionMs`, `listWorkSliceMs`, `nativeOpen` or its own `historyPageMaxBytes` in its profile patch must restate those values in `perf.patch.yml`, or run.cmd resets them to schema defaults. `sessionListMetadata` stays forbidden. Adding an excluded key requires named `file:line` evidence that no list, sidebar, pin or hover consumer reads it for an unopened Session, including the dsh-context agent graph; the same ten-key list must stay in step with `fork-runtime/web/portable-profile.patch.yml` and `fork-runtime/web/cordis.patch.yml`, which seed profiles launched without this overlay.

The diagnostics recorder in `fork-runtime/diagnostics` defaults to its 30-second metrics tick only: continuous `HeapProfiler` sampling and automatic full snapshots are off unless `DSH_MEMORY_RECORDER_SAMPLING=1` or `DSH_MEMORY_RECORDER_SNAPSHOTS=1` is set for the launch (the overlay evaluates those switches with `!!js`). With sampling off the recorder never connects its Inspector session. Source identity hashes are written synchronously; `git rev-parse`/`git status` run asynchronously after the first metrics tick, and `manifest.json` carries `source.git.state: "pending"` until they settle, then `resolved` with `revision` and `dirtyFiles` or `unavailable` with the failure code. The manifest is rewritten atomically, and a Host stopped before the first tick leaves the entry pending.

**Preservation rule.** Do not make sampling or snapshots unconditional again; the default tick must stay cheap, the Inspector session must stay unconnected when sampling is off, and no git child process may run during Host boot. Keep `manifest.json` readable at every moment (write it before startup work and replace it atomically) and keep its `source` semantics: hashes always present, `git.state` describing whether the revision was resolved. Supporting files and tests that reference the unconditional pnpm launch, continuous sampling or synchronous git identity must be updated with the behavior rather than kept green by restoring it.

**Focused verification.** `pnpm exec vitest run scripts/fork-memory-lifetime.spec.ts scripts/fork-memory-recorder.spec.ts scripts/fork-windows-launchers.spec.ts` covers the default-off metrics-only path, the opt-in Inspector and snapshot paths, resource guards, capture limits, teardown races, the pending deferred source-identity state, the built-entry arguments with a 32 GiB heap, the source fallback and its build hint. `pnpm run verify-translation-pairing fork-runtime/diagnostics/README.md` keeps the recorder README pair recorded; `pnpm run verify-cordis-config` and a real `run.cmd` launch in a private `DSH_HOME` verify that the overlays compose. A configuration dump alone does not prove plugin activation.

### Web client transfer size

Every client bundle ships through the shared browser factory in `packages/client/tsdown.client.ts` with upstream's minify settings: `{ compress: false, mangle: false, codegen: { legalComments: 'inline' } }`. The compressor stays off because the browser worker image lowers `yield*` only as a whole statement, and a compressor that folds statements into expressions hides it, so whitespace and dead code are not removed from the dynamic bundle. Identifier mangling stays off because oxc does not honor `mangle.reserved` for function parameters: mangling renames the loader's `require` parameter and the CommonJS `module`/`exports` pair, and the published-artifact checks (`scripts/client-bundle-purity.spec.ts`, the sidebar bundle specs, the document-preview license spec) read `require.async(...)`/`require(...)` in the emitted text. Legal comments stay inline and package attribution text is emitted by `postBanner`, after minification, so a package's license block survives a minified build. The onboarding screenshots in `packages/client/ui-settings-account` are upstream's `lib/assets` files served by content-hash URL (`feat(client): serve plugin package assets by URL instead of data URLs`); the fork's lazy `client.onboarding-*-artwork.js` chunks, their dynamic imports and the `lib/client.*.js` `files` entry were removed because the step screenshots no longer enter the startup bundle at all. `packages/host/frontend-static` answers `no-store` for the rendered index (it embeds the process token), `public, max-age=31536000, immutable` for content-hashed files under `assets/`, and `no-cache` plus a strong size-mtime `ETag` (answering `If-None-Match` with `304`) for every other file. 0.2.3-alpha.2 起 index 的准入改由上游 `auth` 规则与 webserver 传给路由的 peer 拥有，fork 的 `connection.authorizeIndex` 与 writeHead/end shim 已删除；缓存策略不变。The Web bundle's gzip path keeps level 1 with its 1024-byte threshold (`packages/bundle/web-app/cordis.patch.yml`): level 6 saves only 3–7% more bytes on these payloads while costing 5–10× the per-request CPU.

**Preservation rule.** Keep `compress: false` together with inline legal comments and the `postBanner` placement; do not re-enable the compressor, which would fold the browser worker image's whole-statement `yield*` and hide it. Keep identifier mangling off until the minifier honors `mangle.reserved` for parameters, or change every artifact check that reads `require` with it. Keep the onboarding screenshots on upstream's content-hashed `lib/assets` URLs and keep the package `files` list free of `lib/client.*.js`; do not reintroduce a lazy artwork chunk. Keep the cache headers tied to file identity: only the rendered index is `no-store`, only content-hashed `assets/` files are immutable, and every other path revalidates with an `ETag`; never serve a mutable URL as immutable, and do not drop the `304` path. Index admission belongs to upstream's `auth` policy and the admitted peer; do not restore `connection.authorizeIndex`. Keep gzip at level 1 unless a measurement on the deployed payloads justifies the CPU.

**Focused verification.** `pnpm run build:artifacts` then `pnpm exec vitest run packages/client/ui-settings-account/tests packages/client/ui-sidebar-terminal/tests/bundle-split.client.spec.ts packages/client/ui-sidebar-documentpreview/tests/document-preview-license-bundle.client.spec.ts scripts/client-bundle-purity.spec.ts` covers the licenses in the packed tarball, the module-loader call shape and the minified artifact. `pnpm exec vitest run packages/host/frontend-static/tests/frontend-static.spec.ts` covers the `no-store`, immutable and `ETag` responses with the `304` path. `pnpm run constraints` and `pnpm run verify-client-packages` cover the `files` entries and package mode.

### Session history byte budget, downlink compression and heartbeat write progress

Session history pages are bounded by bytes as well as messages. `SessionController.Config.historyPageMaxBytes` (default `0`, disabled) trims a message-aligned page's start toward newer events until its serialized records fit the budget; the page tail, `hasMore`, the page cursor and the newest message group stay unchanged, and a single group larger than the budget is still served so a page always makes progress. A message group whose cited source events fall below the candidate start makes that start unusable. When a budget is configured, a bounded stored-window read starts at 256 events and grows fourfold up to its existing 2,000–10,000-event alignment bound, stopping as soon as the page is decided: the message/Turn alignment resolved, the history start reached, or the tail records already exceeding the budget. Follow openings also grow until the window shows the log's final Turn boundary so interrupted-Turn closers match the complete observation; a window that never decides its page still falls back to the complete read, and the disabled default requests the alignment bound once. A follow opening also requires `tailTurnSettled` before it delivers its first frame, and a `0` budget requests the alignment bound once.The fork's `fork-runtime/web/perf.patch.yml` sets 2 MiB (`2097152`), so a Session whose events are far larger than that decodes one small window instead of nearly the whole generation. Downlink compression is now upstream's `typert-gateway.websocketCompression` (`'none' | 'deflate'`, default `'deflate'`): the upgrade negotiates `permessage-deflate` and the Host deflates its own frames whose JSON text reaches 1,024 characters at level 1, leaving shorter frames plain. The fork deleted its `streamCompression` row (`threshold: 1048576`, `concurrencyLimit: 4`, `serverNoContextTakeover: true`); `fork-runtime/web/perf.patch.yml` no longer restates the gateway row. Heartbeat liveness combines upstream's per-send sampling with the fork's carrier write-progress patch: a tick clears the miss count when the previous tick saw queued downlink bytes (`writableLength > 0` or `bufferedAmount > 0`) and the upgrade socket's cumulative `bytesWritten` advanced by more than the two-byte empty Ping frame the server sent itself (`PING_CONTROL_FRAME_BYTES = 2`), so a large frame that keeps draining through a slow link stays alive. The check reads the carrier socket the mux received; it never reads ws's private `_socket`. The 10 Mbps/120 ms evidence: the default heartbeat terminated the connection after 2 missed ticks and a 12.8 MB frame never arrived; only raising the interval delivered 12.8 MB in 25.9 s and 44 MB in 77.4 s, which is why the interval stays and the write-progress test was added. Upstream heartbeat tests cover only consecutive small frames (the `bufferedAmount` queue case), not one oversized frame draining across ticks, which is why the fork carrier-progress cases stay.

**Preservation rule.** Keep `historyPageMaxBytes` defaulting to `0` and trimming only at message boundaries: never cut inside a message group, always keep the newest one, and leave `hasMore`, the cursor and the page tail semantics untouched. Keep the window growth bounded by the alignment bound and falling back to the complete read when the window never decides its page; never serve a page whose alignment the window has not resolved, nor a closer state whose final Turn boundary the window omits, and keep the follow `tailTurnSettled` gate plus the one-shot alignment-bound request when the budget is `0`. Compression is upstream-owned: keep `websocketCompression` at its `'deflate'` default with the 1,024-character threshold and level 1, and never re-add the fork's `streamCompression` row or require the client to negotiate the extension. Keep the heartbeat's write-progress rule and its `PING_CONTROL_FRAME_BYTES = 2` exclusion of the server's own Ping bytes; do not raise `websocketHeartbeatIntervalMs` as the fix, and do not reach into ws internals to observe the socket.

**Focused verification.** `pnpm exec vitest run packages/api/session-controller/tests/session-history-paging.host.spec.ts packages/api/session-controller/tests/controller.host.spec.ts packages/api/gateway/tests/stream-server.host.spec.ts packages/api/gateway/tests/gateway-stream.host.spec.ts` covers the byte-budget trimming with its Turn and source boundaries, the 256-event first window, the 256 → 1,024 → 2,000 growth and its single-read disabled default, the closer-preserving growth to the final Turn boundary, the `websocketCompression` negotiation and 1,024-character deflate threshold, the carrier-progress heartbeats and the Pong path — the carrier-progress cases are the only coverage for one oversized frame draining across ticks. `pnpm run gen-config-catalog` then `pnpm run verify-config-catalog` keep the `Config` fields documented, `pnpm run verify-cordis-config` composes the overlay, and `pnpm run verify-no-unknown-casts` keeps the carrier test stub type-safe. The 10 Mbps result is a browser/network observation, not a timed gate.

### Viewport-deferred settled Markdown

Settled Assistant prose is parsed on demand. `MarkdownText.deferOffscreen` keeps a block as findable, selectable plain text (the container's typography with the authored line breaks) until its box first comes within two viewport heights, then parses it permanently; a streaming reply never defers because its tail is on screen, expanded reasoning never defers, and a collapsed reasoning row parses only when it is expanded. Chat passes `deferOffscreen` for settled text blocks of 4,096 characters or more. `ChatViewport.recheckDeferred()` resolves deferred blocks already inside the activation margin, and the Chat reading paths call it after their imperative write — first landing, restored position, Turn-rail jump, back-to-bottom, and append-driven row growth — so those landings paint parsed prose in the same frame instead of on the observer's next delivery. The shared gate lives in `packages/client/ui-primitives` (`viewport-activation.ts`, `useDeferredMarkdown.ts`) and also drives viewport-highlight activation. Evidence: a browser profile showed micromark parsing a ~9 MB body synchronously for 11.4 s; the per-block gate removes that first-paint cost for long transcripts.

**Preservation rule.** Keep the activation margin at two viewport heights and activation permanent per block; keep streaming and expanded reasoning un-deferred and parse a collapsed reasoning row only when it is expanded. Keep every imperative landing path calling `recheckDeferred()` before paint; an owner that scrolls its own scrollport must do the same. Keep the plain-text stand-in findable and selectable (`white-space: pre-wrap` over the authored text), and keep the shared gate releasing its observer when its last registration leaves. Do not add a timer-based fallback parse: it would re-introduce the first-paint cost this removes.

**Focused verification.** `pnpm exec vitest run packages/client/ui-primitives/tests packages/client/ui-chat/tests` covers the offscreen/margin/streaming/streaming-to-settled cases, the imperative recheck, observer release, the 4,096-character threshold and the scroll-path rechecks. `pnpm run verify-export-jsdoc` covers the exported `recheckDeferredMarkdown` contract. `node --import tsx/esm packages/client/ui-primitives/tests/markdown-parse.perf.ts` reports the diagnostic parse cost (100 KB/1 MB/4 MB with `timeRatio`/`byteRatio`); it joins no gate and asserts no budget.

### Large subagent catalog dropdown

The Session-header subagent catalog now lives in `packages/client/ui-subagent/src/client/SubagentCatalog.tsx`; the header breadcrumb switcher is `SubagentHeaderLineage.tsx` and the Session-panel section is `SubagentsSection.tsx`. Upstream replaced the fork's old 927-line in-file tree, so menu placement, the row component and the derivation layer must be read from the new files. Menu placement still ignores scroll events whose target is inside the menu and keeps the previous position when the viewport edge has not moved, so scrolling the catalog commits nothing. Ported from the fork: each sibling level sorts newest-first by `createdAt` (stable, so equal timestamps keep catalog order), rows carry `aria-setsize`/`aria-posinset`, and row tooltips portal to `document.body` because upstream's `content-visibility: auto` containment makes each row a containing block. Each level renders and reads one page: `CatalogRows` shows the first `CATALOG_PAGE` (50) rows plus a control that adds the next page, keeping the current Session's row shown, and `prepareCatalog(parent, shown)` reads the parent and then the catalogs of the shown children concurrently instead of every child in sequence. A Session with 12,524 subagents previously issued 12,524 sequential projection reads on opening the switcher and rendered every row when the panel unfolded (2.9 s in jsdom alone, hanging a real page); one page renders in about 50 ms. The per-row `useSessionStatus` subscription and clock and the derived-layer identity reuse are not re-ported: with paging a status change re-renders at most one page per level.

**Preservation rule.** Keep newest-first ordering with tie stability, the `aria-setsize`/`aria-posinset` attributes and the tooltip portal. Do not remove upstream's `content-visibility` containment without restoring the tree semantics it protects. Keep a level's rendering and its child-catalog reads bounded by the shown page, the concurrent child reads, and the current row's visibility; never read every child catalog or render every row of a level at once. Do not add a scroll listener that reacts to the menu's own scrolling. Windowing (unmounting scrolled-out rows) is not used: shown rows stay mounted for find-in-page and DOM keyboard navigation.

**Focused verification.** `pnpm exec vitest run packages/client/ui-subagent/tests` covers newest-first ordering and ties, the ARIA tree attributes, the tooltip portal, inner-scroll placement and unchanged-position no-commit; `renders a level one page at a time and reads the child catalogs of each page it shows` and `keeps the current Session row shown when it is older than the first page` cover paging, and `browser-plugin.client.spec.ts` covers the concurrent first-page reads and next-page reads.

### Windows browser handoff without the Node/PowerShell launcher

`dsh web` hands the tokenized URL to `%SystemRoot%\System32\rundll32.exe` as one argv element (`url.dll,FileProtocolHandler`), so `ShellExecute` resolves the default browser with no command shell parsing the URL; the removed path was Node → `open` → PowerShell, which delayed the first window by about 0.3–1.5 s. The Windows launch stays shell-free, absolute-pathed, detached and hidden, uses the scrubbed environment and keeps the stderr failure diagnostic; `rundll32` exits 0 when no default browser exists, so that case shows the system chooser instead of a DSH diagnostic. Non-Windows platforms keep `open`.

**Preservation rule.** Do not restore `cmd /c start` (it truncates the token URL at `&`), `explorer.exe` (it splits on `,` and `=`), or the Node/PowerShell chain on Windows; keep the scrubbed environment and nonzero-exit reporting, and leave macOS, Linux, containers, WSL and `BROWSER` on `open`.

**Focused verification.** `pnpm exec vitest run packages/bundle/web-app/tests` pins the Windows argv, options, environment, `unref` and failure reason and the unchanged non-Windows helper argv; `apps/cli/tests/web-browser-open.expected.e2e.ts` under `pnpm run test:expected` emulates the Windows handoff through `apps/cli/tests/fixtures/web-browser-open/`.

### Startup header listings skip the historical corpus fingerprint

`SessionPersistence.listHeaders()` returns `list()`'s exact selection, pending-snapshot visibility and failure order without revisions. The Workspace startup and attach-validation header index, Session Query stored pulls and the Session Controller cold-title fold use it, and the cold-title fold forwards the main listing's archived and subagent exclusions. Before, any listed pre-v4 artifact made `list()` fingerprint the whole corpus; with archived legacy Sessions still recorded in Workspace accounts, Web startup spent about 19k extra `readdir` and `stat` calls on it. `list()` and `stat()` remain the only revision carriers, so a legacy parent's revision still changes when a hidden child changes.

**Provider obligation.** 每个 `SessionPersistence` 提供方都必须在 `list()` 中实现 `SessionPersistenceListOptions.excludeSessionIds`（在解码存储 header 前排除）与 `excludeSubagentSessions`，并让被排除的 id 仍算作 stored，供路由记录的成员检查使用。0.2.3-alpha.2 新增的 `packages/session/session-persistence-sqlite` Segment 后端曾漏掉这两项，已在其 `src/sqlite.ts` 的 `scan` 与 `src/persistence.ts` 修复；`packages/session/session-persistence/tests/contract.ts` 的 `listHeaders` 用例是守护，不得只修 JSONL 后端。

**Preservation rule.** Keep header-only consumers on `listHeaders()` and keep `historicalCorpusRevision` on `list()`/`stat()`; do not drop recorded archived members from the Workspace header index to save this cost, and do not let the cold-title fold list without the main listing's exclusions. Every provider keeps both list exclusions; a new provider that omits them fails the shared `listHeaders` contract.

**Focused verification.** `pnpm exec vitest run packages/session/session-persistence-jsonl/tests/listing-cost.spec.ts packages/session/session-persistence/tests packages/workspace/workspace/tests packages/session-query/session-query/tests packages/api/session-controller/tests` covers the bounded directory reads and the `list()` negative control, revision invalidation after a hidden child rewrite, the `listHeaders` contract, the Workspace startup index and the forwarded title-fold exclusions; `packages/session/session-persistence-sqlite/tests` covers the Segment backend's exclusions for stored and pending Sessions.

### Root encoding discovery on the complete listing

`SessionPersistence` still treats one root as one physical encoding, but the check no longer runs as a per-process pre-scan before the first Session operation. Before, `ensureRootEncoding()` traversed every Session directory through `mapSessionDirectories` and the shared `listLimit`, so on an 18,985-directory corpus the first `stat`/`readWindow` paid 18,985 `readdir` calls and `session.list` waited 3.86 s in the same FIFO queue behind them (its own scan costs 63 ms). A targeted `stat`, `open`, or `readWindow` now validates only the directory it accesses: `resolveGenerationInDirectory` rejects a generation in the other encoding and names the highest canonical version there, `rejectOppositeArtifact` guards materialization and write-lease acquisition, and the complete traversal in `listGenerations` is the root-wide check, so an unexcluded `list()`/`listHeaders()` still fails a mixed root. A mixed root is reported at discovery or at an access to an affected Session, never by an unrelated targeted read; a write into a new Session directory validates only that directory, so a wrong `compression` value on an existing root surfaces at the next complete listing.

**Preservation rule.** Keep targeted reads at the project-directory traversal plus the one accessed Session directory, and keep encoding work off the listing limiter. Do not reintroduce a whole-root pre-scan on first access, trust `.session-catalog.json` for encoding (it can be stale across processes and records no encoding), or move the check to a background task whose failure can only be logged. Keep the per-directory rejection in `resolveGenerationInDirectory` and `rejectOppositeArtifact`: they are the loud failure for discovery, targeted access, and writes. Keep `highestGenerationIn` as the one place that selects the opposite generation named in the diagnostic. No persisted format, catalog, or cross-process rule changes.

**Focused verification.** `pnpm exec vitest run packages/session/session-persistence-jsonl/tests/root-encoding-read-cost.spec.ts packages/session/session-persistence-jsonl/tests packages/api/session-controller/tests/history-window.host.spec.ts packages/api/session-controller/tests/history-window-edges.host.spec.ts packages/api/session-controller/tests/history-small-window.host.spec.ts` covers the counted `readdir` cost on first `stat`/`readWindow`, the concurrent listing that must not queue behind an in-flight traversal, the mixed-root refusal by a complete listing and by a targeted opposite access, and the unaffected same-encoding read. Restoring the `ensureRootEncoding` pre-pass on `stat`/`readWindow` fails all four cases (62 touched Session directories, three held directories traversed, `list` queued for 2 s).

## DshRelay remote-access plugin (fork)

`fork-plugins/dsh-relay` 是本 fork 自有的远程访问插件，不是上游导入。它在设置页收集中继域名、用户名、密码与个人客户端密钥，把这些值保存在 DSH 凭据服务的 `dsh-relay/account` 记录中，按 `fork-plugins/dsh-relay/docs/protocol.md` 向中继注册，并托管一条指向本机 DSH Web 端口的 `frpc` 隧道。插件源码、默认配置与本文都不含任何真实部署值；中继地址与账号完全由用户填写。

**行为。** 每次连接都从 `client-connection/browser-session` 凭据读取签名密钥，为上报给中继的 `127.0.0.1:<port>` authority 重新铸造 DSH v1 浏览器 Cookie；有效期是 token 插件 `cookieMaxAgeDays` 减 1 天、最少 1 天。0.2.3-alpha.2 起浏览器 Cookie 的铸造与校验归 `@deepseek-ai/dsh-host-authentication-token`（`packages/host/authentication-token/src/browser-auth.ts`），connection 插件只保留 `/api` 通道与 Host/Origin 栅栏，因此有效期的来源也从 connection 的 Loader 条目改为 token 插件条目；载荷格式与凭据记录 key 未变，隧道行为不变。中继调用是单条 HTTPS `POST`（`/__dsh/api/v1/connect` 与 `/password`，Bearer 个人密钥，JSON ≤ 16 KiB），响应字段在进入隧道代码前逐项校验。frpc 只按中继返回的 `frpVersion` 下载官方 release，压缩包先按 `<version>/<platform>-<arch>` 的 SHA-256 固定值校验，再由插件进程内解压（Windows zip、其他平台 `tar.gz`），未知版本或哈希不符一律拒绝。run 目录 `<DSH_HOME>/dsh-relay/run/` 与其中每个文件都仅当前用户可写，配置只由返回的 tunnel 生成。一个 supervisor 拥有子进程、启动超时和退避重启；断开与卸载都会等待子进程退出；新 generation 使所有在途步骤失效，迟到的响应不能改变后续连接的状态。frpc 由 `os.setPriority` 提到 Host 自身的调度优先级，与 `run.cmd` 的 `host-process.mjs` 预载同源，插件不引用该预载路径。设置 RPC 注册在 connection 插件已鉴权的 `/api` 通道下（`/api/relay.*`），继承其 Host/Origin 栅栏与已注册的浏览器会话校验，不新增自己的鉴权。

**保留规则。** 不得把中继域名、地址、令牌或端口写入源码、默认值、测试或文档。不得在缺少按版本固定的 SHA-256 时接受 frpc 压缩包。Cookie 的名称与载荷必须与 `packages/host/authentication-token/src/browser-auth.ts` 逐字节兼容；改动该文件时必须同步更新插件及其 BrowserAuth 真实验证测试。有效期只能从 `@deepseek-ai/dsh-host-authentication-token` 的 Loader 条目读取；改读 connection 条目会静默落回默认值。密码与客户端密钥在 RPC 边界上只写不读：状态响应只能包含“是否已保存”。协议变更先更新 `fork-plugins/dsh-relay/docs/protocol.md`，再改客户端。`scripts/fork-plugins-build.ts` 只以源码构建并把 `link:` 安装进 profile；不得改为预打包产物。

**聚焦验证。** 在 `fork-plugins/dsh-relay` 下运行 `..\..\node_modules\.bin\tsc --noEmit -p tsconfig.tests.json` 与 `..\..\node_modules\.bin\vitest run`：cookie 用例用真实 BrowserAuth 校验铸造结果；`controller` 的 `reads the cookie lifetime from the token entry and ignores the connection entry` 钉住有效期来源；协议用例覆盖成功、全部协议错误码、超时、不可达与畸形响应；frpc 用例用假 frpc 脚本覆盖配置渲染、压缩包校验/解压、退避重启与断开清理；frpc 优先级用例断言子进程与 Host 同优先级；客户端用例覆盖双语字典、设置页注册（`settings.section`）与主要交互；`tests/compose/loader-composition.spec.ts` 经仓库 Loader 把插件与真实 credentials/webServer/connection/token 插件一起启动（缺 token 插件时 `/api` 一律 401），并通过 HTTP 调用已鉴权的 `/api/relay.status` 与 `/api/relay.save`。构建集成由 `node_modules\.bin\vitest run --config vitest.config.ts scripts/fork-plugins-build.spec.ts` 覆盖，`node_modules\.bin\tsx scripts/verify-cordis-config.ts` 校验 Loader 配置。

### Remote access under constrained links and busy CPUs

`@deepseek-ai/dsh-client-modules` answers a `/plugins` script, map, or chunk request that accepts `br` with a Brotli encoding (quality 9) computed once per revision on the libuv pool and held with the body; every such response carries `Vary: Accept-Encoding`, and the startup batch scripts are encoded in the background while a Web carrier serves the route. `@deepseek-ai/dsh-host-frontend-static` does the same for content-hashed `.js`, `.css`, `.json`, `.map`, and `.svg` files under `assets/`, with a separate `-br` ETag; both choose the encoding through the webserver's exported `acceptsBrotli`, except that client-modules keeps its own parser because it also serves bundles without a Web server. Over the relay this cuts first-load bytes from 2.87 MB to 1.95 MB. 0.2.3-alpha.2 起 `frontend-static` 的 index 准入改由上游 `auth` 规则与 admitted peer 拥有；Brotli 协商与 `-br` ETag 不变。`run.cmd` preloads [host-process.mjs](fork-runtime/web/host-process.mjs), which puts the Host at above-normal priority (`DSH_PROCESS_PRIORITY`: `above-normal`, `normal`, `high`); Windows starts children of an above-normal process at normal priority, so commands the agent runs are not raised. `dsh-relay` runs frpc at the Host's own priority, so the tunnel is not queued behind normal-priority work either.

**Preservation rule.** Keep the cached encoding immutable-only (never encode per request with Brotli), keep `Vary: Accept-Encoding` on every variant, and keep the priority preload on both the built and the source launch; do not raise child processes.

**Focused verification.** `node_modules/.bin/vitest run packages/client/modules/tests packages/host/frontend-static packages/host/webserver scripts/fork-windows-launchers.spec.ts` (Brotli negotiation, `q=0`, HEAD, byte-identical decode; the preload raises the Host to above-normal while its child stays normal and an unknown level fails); `fork-plugins/dsh-relay` `tests/host/frpc-process.spec.ts` (`runs frpc at the Host priority`).

### Host termination guard

Commands and scripts a Session runs execute as the same Windows user as the Host, so before this guard `Stop-Process -Name node`, `taskkill /IM node.exe /F`, stopping whatever listens on the Host port, or `taskkill /T` on the `run.cmd` console ended the Host together with the agent's own processes. The same [host-process.mjs](fork-runtime/web/host-process.mjs) preload (`DSH_PROTECT_HOST`: `on` by default, `off`) prepends a deny-`PROCESS_TERMINATE` entry for Everyone to the Host's own process DACL through `koffi`, the FFI `@deepseek-ai/dsh-win32-process` already ships. Those requests now fail with "Access is denied" while every other target still stops. The Host's own exit, Ctrl+C and closing the `run.cmd` window keep working, and an elevated Task Manager or terminal (SeDebugPrivilege) can still end it. Session commands do not share the Host console: the Windows Job runner starts each target with its own console, so a console Ctrl+C broadcast from a command does not reach the Host. The owner keeps `WRITE_DAC`, so the guard stops accidental kills, not code that deliberately rewrites the DACL.

**Preservation rule.** Keep the guard in the Host launch preload (both the built and the source launch of `run.cmd`), on by default, deny `PROCESS_TERMINATE` only, and never apply it to child processes; a failure to apply it warns and continues.

**Focused verification.** `node_modules/.bin/vitest run scripts/fork-windows-launchers.spec.ts` (`keeps other processes of the same user from terminating the Host, which still exits by itself`: `process.kill` is `EPERM`, `taskkill /PID /F` fails, the process exits 0 by itself, `DSH_PROTECT_HOST=off` restores killing, an unknown value fails).
### Pinned Node.js for the Windows launchers

Upstream raised `engines.node` to `^24.22.3 || >=26.13.1` for the undici security fixes. `run.cmd` and `build.cmd` run the exact release in [.node-version](.node-version) through [fork-windows-node.ps1](scripts/fork-windows-node.ps1): it returns `%LOCALAPPDATA%\dsh-node\v<version>`, downloading the official Windows x64 zip once (`DSH_NODE_MIRROR`, default nodejs.org with the npmmirror binary mirror as fallback) and accepting it only when its SHA-256 matches the release's `SHASUMS256.txt`. The launchers put that directory first on `PATH`, so pnpm, the Host and every command the Host starts use it; `DSH_NODE_DIR` names another directory instead. The system-wide Node.js install is neither required nor modified: replacing the MSI install while a Host runs from it would let Windows Installer's Restart Manager close that Host.

**Preservation rule.** Keep `.node-version` an exact release inside `engines.node`, keep both launchers resolving it before their first `node` call, and keep the checksum check; raise the pin together with `engines.node`.

**Focused verification.** `node_modules/.bin/vitest run scripts/fork-windows-launchers.spec.ts` (`runs both launchers on the pinned Node.js release, which satisfies the engine range`).
### Same-realm JSON validation fast path

`isJsonValue` and `snapshotJsonValue` (`packages/util/values/src/index.ts`) accept a container whose prototype is this realm's own `Array.prototype` or `Object.prototype` without re-reading the prototype's `constructor` and native source text, which the module checks once at load; other prototypes still take the full cross-realm intrinsic check. Object keys come from `Object.keys` plus an own-key count comparison instead of a per-key `propertyIsEnumerable` call. Rejected inputs are unchanged (hidden or symbol keys, sparse or decorated arrays, forged and subclass prototypes, cycles). Validating the projection cache at Host startup took about 15 s of a 33 s start on a 39,057-record cache; a synthetic 4,000-row projection corpus validates in about 230 ms instead of 780 ms.

**Preservation rule.** Keep the fast path keyed on prototype identity with this realm's intrinsics verified at load, and keep every rejection the existing `packages/core/session/tests/json.spec.ts` cases cover.

**Focused verification.** `node_modules/.bin/vitest run packages/util/values packages/core/session/tests/json.spec.ts` (`accepts parsed containers of this realm without rereading their prototype constructors` plus the cross-realm and rejection cases).
### Interactive Session reads ahead of background corpus work

On a home with about 39,000 Session directories (most of them subagents), three things made the Session list and cold openings slow after the 0.2.3 upgrade, and each is now bounded:

- `session-persistence-jsonl` gives listings that skip excluded Session directories (the ordinary Session list, about 140 directories) a listing queue separate from complete listings, so they no longer wait behind the 39,000 per-directory reads a complete listing queues (`listLimitFor`; `listConcurrency` now bounds each queue). The first `session/list` fell from 6.8 s to 0.7–0.85 s.
- `dsh-context` starts its automatic activity backfill 60 s after readiness and coalesces disposal-triggered passes into one pass 60 s later (`backfillStartDelayMs`, `backfillRefreshDelayMs`), and its overview rebuild and warm probe read the projection cache through `cachedSnapshotAsync` (asynchronous file reads that `storage-domain`'s `peek` serves without touching the resident set) and yield every 1 ms; see the plugin's `FORK_MAINTENANCE.md` "Background corpus work".
- `ui-subagent` starts a catalog level from its pushed newest entries and reads the exact projections only for a level no push has carried; older pages and the shown children's catalogs come from `session.projectionPage`, which a stored Session serves from its projection checkpoint without folding its log. Opening the 717 MB SimCore Session cold fell from 30 s to 2.5–3 s (3–5 s while the overview rebuilds), and a 10 MB Session from 15 s to 0.6 s.

**Preservation rule.** Keep the selective listing queue, keep automatic corpus passes delayed and coalesced, keep catalog levels off the exact projection read when a pushed window exists, and keep stored-Session page reads on the checkpoint.

**Focused verification.** `node_modules/.bin/vitest run packages/session/session-persistence-jsonl/tests/jsonl.spec.ts -t "without waiting behind"`, `packages/api/session-controller/tests/subagent-catalog.host.spec.ts` (`pages a stored parent from its checkpoint without folding its log`), and `packages/client/ui-subagent/tests/browser-plugin.client.spec.ts`; the plugin cases are listed in its own maintenance note.
### Startup resolution and list cache reads

Two more costs sat between `run.cmd` and a loaded Session list on a home with about 39,000 Sessions:

- `app-boot` canonicalizes every installation package directory while compiling the runtime resolution. It used Node's JavaScript `fs.realpathSync`, which checks every path component with `lstat`, once per directory. `createRealpathCache()` (`profile-resolution/realpath-cache.ts`) runs the same algorithm, returns the same spelling (the ESM loader's, which can differ from `realpathSync.native`), and shares resolved components across one compilation pass; about 3,900 package directories canonicalize in roughly half the time.
- `session-controller` reads the cold rows' projection-cache records concurrently through `cachedSnapshotAsync` (`listCacheReadConcurrency`, default 16) when the cache offers it, so their file I/O no longer runs synchronously on the main thread; a cache without that face keeps the row-by-row synchronous read.

**Preservation rule.** Keep one realpath cache per compilation pass (never process-wide) and the exact `fs.realpathSync` result; keep the list's cold-row reads asynchronous and bounded.

**Focused verification.** `node_modules/.bin/vitest run packages/boot/app-boot/tests/realpath-cache.spec.ts` (equality with `fs.realpathSync` across plain, linked, chained, dangling, relative, and missing paths) and `packages/api/session-controller/tests/list-scheduling.host.spec.ts` ("Session-list cold rows through the asynchronous cache face").
### Cold opening of a large Session ahead of decoration and background passes

Opening the 717 MB SimCore Session cold took 3.3–4.0 s on the measured home, and the Host's main thread then stayed busy for about 30 s. Each part is now bounded:

- `session-controller`: `session.projectionPage` for a stored Session starts only once no Session opening is in progress (`FoldSlots.afterOpenings`, marked by `WebController.follow` around `openWindow`), and a Session without a checkpoint row for the paged key folds only that key (`observeSession` `projectionKeys`) in at most `projectionPageFoldConcurrency` (default 1) slots. The subagent panel reads the catalog pages of 50 children at once; their checkpoints keep only list rows after the projection cache's retention pass, so each read decoded a child log and restored every projection beside the opening.
- `session-controller` and `session-query`: a follow opening that retries its stored window with a larger bound passes `projections: false` and reuses the first read's checkpoint baseline at the same cursor, instead of viewing the 28 MB checkpoint again.
- `fork-runtime/web/perf.patch.yml` starts the projection cache's retention pass 5 minutes after startup instead of 10 s; the pass reads and validates every stored record and took about 48 s at a fifth of the main thread.
- `dsh-context`: overview-cache shard rewrites stop revalidating stored entries, and the facts and delta routes do not fold unopened Sessions above `coldFoldMaxLogBytes`; see the plugin's `FORK_MAINTENANCE.md`.
- `ui-sidebar-right`: a Sidebar view released before its opening settles no longer logs `Sidebar Session opening failed: ... is released`.

The cold opening now takes about 2.0–2.2 s with the main thread mostly idle afterwards.

**Preservation rule.** Keep stored projection pages behind running openings and bounded, keep the selected-key fold, keep the retry baseline reuse, keep the retention delay restated with the base row's values, and keep the Sidebar's own release out of the error log.

**Focused verification.** `node_modules/.bin/vitest run packages/api/session-controller/tests/fold-slots.host.spec.ts`, `packages/api/session-controller/tests/subagent-catalog.host.spec.ts` (`folds only the paged key ...`), `packages/api/session-controller/tests/session-history-paging.host.spec.ts` (`grows a follow opening ...`, `reads the baseline again when the log grows between window reads`), `packages/session-query/session-query/tests/observation.spec.ts` (`computes only the selected keys ...`), `packages/session-query/session-query/tests/window-read.spec.ts`, and `packages/client/ui-sidebar-right/tests/session-views.client.spec.ts` (`does not report its own release ...`).
### Persisted frame table for trailing windows

A trailing window (the newest `readWindow` and the resume `openWindow`) used to read the whole generation file to find its last frames: 0.5–0.7 s for a 752 MB Session. A complete read of a Zstandard generation of at least `frameTableMinBytes` (default 4 MiB) now writes `<generation>.frames` (fixed 24-byte records: frame byte range, first row, row count); trailing windows binary-search it, extend it over appended frames by reading only those bytes, and read only the selected frames. Measured on a copy of the 752 MB Session: newest 2000-event window 514 ms → 50 ms, `openWindow` of the last 5000 events 127 ms; the table is 8.3 MB.

**Preservation rule.** The table is a cache: never serve rows from it without the seeded strict decoder, and keep every disagreement (header frame, last frame, bounds) deleting the table and falling back to the full read.

**Focused verification.** `node_modules/.bin/vitest run packages/session/session-persistence-jsonl/tests/frame-table.spec.ts packages/session/session-persistence-jsonl/tests/window-open.spec.ts`.

### Client state stays current without polling

Client state follows the Host through four paths, and `scripts/verify-client-sync.ts` (gate `client-sync`) checks every Remote call in Client sources against them with a TypeScript call graph: a read must be reached from `connection/reset`, a supervised stream, polling, or a render path (`stale-read`, `events-without-reset`); a generated stream must run inside `$stream`/`RemoteSnapshotStream`/`RemoteJournalStream` (`unsupervised-stream`); a write must be followed by a read or live in a package with an event, stream, reset, or Session projection (`write-without-refresh`); a stream failure must not ask for a page reload (`stream-gives-up`). Reviewed exceptions with their reasons live in `scripts/verify-client-sync.allow.json`; a new finding or a stale entry fails the gate.

- The Host Gateway waits for pending loader work (a plugin reload or profile change, up to `loaderSettleWaitMs`, default 30 s) before answering `gateway/service-unavailable` or `gateway/invocation-unavailable`, so a read or write issued while a plugin reloads reaches the reloaded Service instead of leaving the control showing an error. A call while the loader is idle still fails at once.
- `claude-code-mods` `watchBand` now runs as a supervised stream, so a carrier loss reopens it instead of leaving the band stale.

**Preservation rule.** Keep `verify-client-sync` in the hygiene gates; add an allowlist entry only with the reason the value cannot go stale.

**Focused verification.** `node_modules/.bin/tsx scripts/verify-client-sync.ts`, `node_modules/.bin/vitest run scripts/verify-client-sync.spec.ts packages/api/gateway/tests/gateway.host.spec.ts -t loader`.
### Media loads recover without reloading the page

Attachment images and the native-open controls used to depend on the page staying healthy: the open-in-app catalog and desktop answer were read once per page and a failed read was cached as "no apps"/"no desktop", while an attachment read that rejected left the image in its error face until the user clicked it or reloaded. Both failures persisted for the page lifetime although a reload fixed them.

- `ui-open-in-app`: `OpenInAppController` and `OpenInAppPathController` keep a failed read retryable (the next control or menu that needs the answer retries it), re-read both answers on `connection/reset`, and ignore a superseded answer; only a successful answer is cached. The desktop answer no longer turns a transport failure into "no desktop".
- `ui-conversation` `HistoricalImageCache`: a read is retried with backoff for the transient wire failures (`gateway/service-unavailable`, `gateway/invocation-unavailable`, `gateway/internal`, `session/attachment-invalid` reason `ATTACHMENT_READ_FAILED`, and thrown transport errors), never for a permanent one (`ATTACHMENT_NOT_FOUND`, `ATTACHMENT_CORRUPT`, other reasons); at most three attachment reads run at once; the decoded `Uint8Array` is used without a second copy.
- `ui-attachment` `MessageImage`: every failed face is a real retry control (refresh icon plus the existing "click to retry" label) whose tooltip names the wire failure, and the failure is logged with the attachment id; the client `Session.readAttachment` decodes base64 in one pass.
- `session-controller` logs the cause of an unexpected attachment-read failure instead of collapsing it into a generic `gateway/internal` with no Host-side trace.

**Preservation rule.** Keep the transient/permanent split (a permanent reason must not retry), the bounded concurrency, the reset re-read of both open-in-app answers, and the retry control's tooltip; keep the open-in-app availability read retryable rather than cached-empty, and keep the attachment-read log line.

**Focused verification.** `node_modules/.bin/vitest run packages/client/ui-conversation/tests/historical-images.client.spec.ts packages/client/ui-attachment/tests/message-image.client.spec.tsx packages/client/ui-open-in-app/tests/controller.client.spec.ts packages/client/ui-open-in-app/tests/open-path.client.spec.ts packages/client/ui-open-in-app/tests/browser-plugin.client.spec.ts`, plus `tsx scripts/verify-client-sync.ts`.
### Token-meter checkpoint rows are self-validating and rebuildable

The token-meter price cache rides the projection checkpoint as the `tokenMeter` extension row. A row stamped with the Session cut but holding a surface that missed a synthetic closer (the interrupted-tool-result events a resume appends) poisoned every later checkpoint: the restore seeded the meter from the row, only folded later events, and compaction failed with `token-meter surface does not match the current session surface`. The `$resume` row could be correct while the extension row was stale, and rows from older builds carried the omission forward.

- The extension declares `validate(session, value)`; `checkpoint()` omits a row whose value disagrees with the Session surface and logs it, so a stale value costs a rebuild instead of being trusted by the next restore.
- `PRICE_EXTENSION_VERSION` is 2: rows from the previous format are not served, so one resume after the upgrade reads the complete log once and rebuilds.
- `ctx.tokenMeter.remeasure(session)` discards the seed and replays the complete log; `compaction-basic` calls it once when a selection disagrees with the Session surface, retries the range, and on a second disagreement logs and skips that pass instead of ending the turn.

**Preservation rule.** Keep the write-side validator and its omission path, keep the extension version bump when the fold changes, and never make a turn fail on a derived token-meter row: a disagreement rebuilds from the log (one replay) and a persistent one skips the pass with a visible error.

**Focused verification.** `node_modules/.bin/vitest run packages/session/session-projection/tests packages/llm/token-meter/tests packages/compaction/compaction-basic/tests packages/session/session-projection-cache/tests`, plus `node_modules/.bin/tsx scripts/gen-cordis-catalog.ts --check`.
### On-demand Session resume (window restore)

Resuming a stored Session read, validated, and replayed its complete log (127 MB zstd / 329 MB plain: 4.3 s before the first prompt was accepted), although the model-visible surface started 1.6% from the end. The fork adds the pieces for restoring from a trailing window:

- `Session.resumeState()` / `Session.fromWindow()` (`core/session`): restore from the events at or after the resume floor plus the exported surface, header, route, and tool-series state; any read below the window loads the complete log synchronously, so results never differ from a complete restore.
- `SessionPersistence.openWindow()` (JSONL): write handle with only the trailing events read; declines every unusual log (seeded, historical, torn tail, short).
- The projection cache stores the resume state as a `$resume` row with each live checkpoint; `windowResume(id)` plans the restore.
- `agent-loop` uses it when the stored log has at least `windowResumeMinEvents` events (default 5000). Plugin state kept outside projection folds rides the checkpoint as a registry checkpoint extension (`registerCheckpointExtension`); token-meter stores its price cache there, and a window restore is planned only when every registered extension has a row, so the first resume after an upgrade reads the complete log once.
- Measured on the real home copy with a loopback mock model: prompt sent right after opening accepted in 0.74–0.89 s instead of 4.3–4.6 s (127 MB) and in 1.7 s instead of about 15 s (750 MB), with no read below the window through the first turn. Seeded token-meter measurements equal complete replays on 28 real Sessions (50 comparisons).
- Already active: resume reads the header and Agent preset from the checkpoint instead of observing the complete log when the log ends at the checkpoint cut, and `session-title.get` reads a `titleSnapshot` unit instead of scanning the log.

Verified offline on 28 real Sessions (read-only copies): 46 window restores equal to complete restores in derived messages, surface, request header, route, and tool history, with no read below the window.

**Preservation rule.** Keep `fromWindow` equivalent to `fromRestore`. A new reader of history on the resume or first-turn path must stay inside the window (checkpointed projection or checkpoint extension); otherwise it loads the complete log synchronously. Keep the contradiction guard on both sides of the checkpoint: `fromWindow` refuses a resume state whose window carries an unshadowed surface event the state omits, and a live checkpoint audits its own `$resume` row and omits it when it disagrees, so a corrupt row costs one complete read and never changes the derived history.

**Focused verification.** `node_modules/.bin/vitest run packages/core/session/tests/window-restore.spec.ts packages/session/session-persistence-jsonl/tests/window-open.spec.ts packages/core/agent-loop/tests/window-resume.spec.ts packages/session/session-projection-cache packages/session/session-projection packages/llm/token-meter`.
### Remote streams reopen through a restarting Host Service

A profile or plugin change restarts Host Services such as `sessionController`. While one restarts, the Gateway answers a stream opening with `gateway/service-unavailable` or `gateway/invocation-unavailable` on the still-open socket. `RemoteStream` treated that answer as terminal, so the Session control stream, read reminders and other followed state stopped updating until a page reload: Stop and queue edits then acted on stale state, which showed as messages that could not be cancelled and queued messages that could not be removed. Reproduced on a loopback Host by editing a watched overlay row of `sessionController`; the page logged `control stream failed: ... active Service "sessionController" is unavailable`. `RemoteStream` now reopens through those answers with backoff (250 ms doubling to 5 s, 120 s in total), and `client-hmr` dropped its own one-shot wrapper for the same answers.

Scheduled tasks whose delivery is queued or running in a reused Session stay editable; only Run now, which the Host refuses, stays disabled.

**Preservation rule.** Keep the restart retry in `RemoteStream` and the editable queued task detail.

**Focused verification.** `node_modules/.bin/vitest run packages/api/gateway/tests/control-retry.client.spec.ts packages/client/hmr packages/client/ui-schedule/tests/host-task-editor.client.spec.tsx`.
### Prompt latency and Host stalls around large Sessions

Measured on the real home copy with a loopback mock model, opening 0.2 MB, 121 MB and 731 MB Sessions and sending a prompt 4.5 s later, idle and with 12 Sessions streaming. The browser main thread stayed free (no long task in any idle window, under 300 ms during an opening); the stalls were on the Host:

- A window-first opening never resumed the Agent, so the first prompt resumed it and waited for the complete log. `session-controller` now resumes it in the background after the opening frame is delivered and the follow stayed open for `windowActivationDelayMs` (default 2,000 ms); a follower that leaves first resumes nothing. 121 MB Session: prompt admitted in 1.7 to 2.5 s instead of 3.2 s. Resuming a 731 MB Session still takes about 15 s of mostly main-thread work (log decode, checkpoint policy, first tool-history build).
- Once a large Session became live, dsh-context's detail shadow folded its whole log on the main thread (about 8 s for 121 MB). The shadow now follows `coldFoldMaxLogBytes`; above it the detail route serves the stored tail window.
- The composer waited for one animation frame before every send. Only an inline image encoding now waits for it. This did not measurably change sending: from Enter to the prompt request took 0.32 to 0.35 s before and after on a small Session, a delay not yet attributed.

**Preservation rule.** Keep the delayed background activation after window-first openings, the shadow cap and the image-only paint yield.

**Focused verification.** `node_modules/.bin/vitest run packages/api/session-controller/tests/controller.host.spec.ts packages/api/session-controller/tests/session-history-paging.host.spec.ts packages/client/ui-conversation/tests/service-orchestration.client.spec.ts`; dsh-context `tests/host/detailShadow.spec.ts tests/host/detail.spec.ts`.
### Reading reminders recover from a terminally failed stream

Upstream `ui-session-status` left reading disabled after a terminal reading-stream failure until the page reloaded. A Host profile change that restarts `SessionStatusService` (a settings or plugin change, or a hot reload) ends the stream, and a reconnect that reaches the service while it is closing or not yet registered fails terminally. The green unread dots then stayed frozen: opening a Session sent no acknowledgement and **Mark as read** rejected before sending, while a page reload cleared them. `installReading` now opens a new stream after 1 s, doubling the wait up to 30 s, and resets the wait when a baseline arrives.

**Preservation rule.** Keep the reopening in `src/client/read.ts` when syncing upstream.

**Focused verification.** `node_modules/.bin/vitest run packages/client/ui-session-status/tests/status-controller.client.spec.ts`.
### Session openings without Trajectory-only detail fields

Opening frames carried fields only the Trajectory tab reads: Assistant `stream` records (207 to 645 KB per frame), `request/header` tool catalogs (250 to 437 KB), `llm/request-record` `systemBlocks` (439 KB in SimCore) and provider `replayState`. `session/follow` and `session/page` gained `elideDetails`: after the page cut is chosen from the complete records, those fields are emptied (the tool catalog is removed, because a Session event omits an empty one) and the record carries `elided: true`. The Web Client requests it while no consumer holds `SessionFace.requireEventDetails()`; the Trajectory tab holds it while mounted, which re-reads the elided window entries through complete `session/page` reads ending at the newest elided seq. Chat rendering does not change: it reads the tool catalog only to classify a prompt change, and every elided header in a window compares the same.

Measured on the real home copy over six Sessions (0.2 to 731 MB logs), opening frames went from 769, 1321, 1947, 1542, 1860 and 1577 KB to 298, 462, 1368, 685, 683 and 622 KB, and first render from 0.61 to 1.95 s to 0.62 to 1.08 s. Opening the Trajectory tab on `xhw进度查询` issued one complete page read.

**Preservation rule.** Keep the Web Client's elided openings and pages and the Trajectory hold; any new Client reader of these four fields holds `requireEventDetails()` while it reads them.

**Focused verification.** `node_modules/.bin/vitest run packages/api/session-controller/tests/history-details.host.spec.ts packages/api/session-controller/tests/event-details.client.spec.ts packages/client/ui-trajectory/tests/views.client.spec.tsx`.
### Launch overlays are not hot-reloaded

The profile HMR watched every `--patch` overlay, including `fork-runtime/web/perf.patch.yml` in the repository checkout that `run.cmd` starts from. Merging into that checkout reconfigured the running Host about three seconds later; on 2026-11-27 at 17:48 and 19:26, twelve and nine running Sessions ended their Turns as `aborted / disposed`, which the user saw as "Error: tool call aborted" in several Sessions at once. `@deepseek-ai/dsh-hmr` gained `watchOverlays` (default `true`, the upstream behavior); the perf overlay sets it to `false` and restates the base bundle's `root: []`. An overlay edit applies at the next restart or the next profile patch reload. Measured on the real home copy: editing a watched overlay closed and reopened the page's WebSocket 2.6 s later; with `watchOverlays: false` nothing happened.

A merge into the checkout that a Host started before this change is still watching still reconfigures that Host once; restart it before merging.

**Preservation rule.** Keep `watchOverlays: false` in the perf overlay with `root: []`; keep the upstream default `true`.

**Focused verification.** `node_modules/.bin/vitest run packages/boot/hmr/tests/profile.spec.ts`.
### Cold opening without corpus-wide scans in its way

Measured on the real home copy (about 40,000 Sessions) by opening six Sessions of 0.2 to 731 MB with Host CPU sampling. Without interference an opening took 0.6 to 1.9 s, of which the Host main thread was busy 0.17 to 0.9 s. Two corpus-wide listings, each a `readdir` and `stat` of every Session directory (3.5 to 15 s), ran beside openings and roughly doubled them (121 MB Session: 1.9 s alone, 4.1 to 7.3 s overlapped):

- `session/search` listed every stored Session on each query only to check its hits' visibility. `ApiSessionList.search` now checks each hit: an attached Session, or a stored header read through `sessionPersistence.stat`, with a working directory; a header that cannot be read hides the hit, and each Session is decided once per search. An opening 0.8 s after a search now takes as long as one without.
- The dsh-context activity backfill listed the corpus 60 s after startup and 60 s after any Session disposal; subagents dispose constantly. Its defaults are now 180 s and 600 s (see the plugin's `FORK_MAINTENANCE.md`).
- A stored window read started at 256 events and every measured opening over 2 MiB had to read the same tail again at 1,024. `session-controller` gained `historyWindowFirstEvents` (default 256); the perf overlay sets 1,024. SimCore opened in 1.3 s instead of 1.7 s.

**Preservation rule.** Keep search visibility per hit and never list the store for it; keep the backfill delays at or above 180 s and 600 s; keep `historyWindowFirstEvents: 1024` in the perf overlay with the `session-controller` row's other keys.

**Focused verification.** `node_modules/.bin/vitest run packages/api/session-controller/tests/session-search.host.spec.ts packages/api/session-controller/tests/session-history-paging.host.spec.ts`, plus `subagent-catalog.host.spec.ts -t "first stored window bound"`; dsh-context `tests/host/backfill-sliced.spec.ts`.
### Remote access and mobile Web

Measured against a loopback link emulator at 5 Mbit/s and 60 ms one-way delay with a mobile-emulated browser, on the real home copy:

- **Disconnects.** The Host pinged every 2 s and ended a connection after two unanswered Pings. A browser answers a Ping only after the bytes queued before it; behind the relay, frpc takes the Host's bytes at local speed, so a large frame on a slow phone link leaves no write progress for the Host to see. An 8 s link stall ended the connection twice and each reconnect resent the opening snapshot. `fork-runtime/web/perf.patch.yml` sets `typert-gateway` `websocketHeartbeatIntervalMs: 15000` (dead peers detected within 45 s); the same stall then kept the connection.
- **Opening size.** The SimCore-总设计 follow opening was 7.56 MB, 5.72 MB of it the `turnOutline` value (20,638 turns), which the chat turn rail shows only in frames wider than 900px. `session-turn-outline` now declares `wire.hintView`: Client payloads carry the newest `hintTurns` items (plugin config, default 200), wire items carry `id` (the decimal turn number), and `ui-chat` reads older pages through `ctx.sessions.loadProjectionPage` when the rail shows its first marks, compensating the rail's scroll position for inserted marks. The opening fell to 1.78 MB; the remote cold opening from 6.2–7.1 s to 2.5 s; a reconnect from 2.7 s and 2.1 MB to 0.75 s and 0.6 MB.
- **Mobile Session list scrolling.** The expanded workspace section nests its own scroller inside the sidebar viewport and depends on a scroll-state container query to hand gestures between them. Under `(pointer: coarse)`, `ui-workspace` now uses one native scroller: the section takes its natural height, the list area is not a scroll container, and the toolbar is sticky on the sidebar fill.

**Preservation rule.** Keep the 15 s heartbeat restated with the `typert-gateway` row's other keys, keep `turnOutline` paged with item `id` derived in the view (stored checkpoint states carry no `id`, so `stateVersion` stays 2), keep the rail's insertion compensation and its one-read-at-a-time paging, and keep the touch block after the scroll-state rule in `WorkspaceBrowser.module.css`.

**Focused verification.** `node_modules/.bin/vitest run packages/session/session-turn-outline packages/client/ui-chat/tests/turn-navigator.client.spec.tsx packages/client/ui-workspace/tests/browser-styles.client.spec.ts packages/api/session-controller/tests/summary-list.host.spec.ts`, plus `packages/client/ui-chat/tests/chat-view.client.spec.tsx -t "older outline turns"` and `packages/client/ui-chat/tests/apply-inject.client.spec.tsx -t "paged turn outline"`.
### Optional model-facing skill catalog

`@deepseek-ai/dsh-tool-skill` accepts `modelCatalog` (default `true`). `false` skips registering the `skill` loader tool; the catalog listener publishes only while that exact tool is visible, so no catalog or replacement catalog enters the context, while the user `/name` invocation listener is unchanged. A Session that already received a catalog gets one empty replacement. The user's Web profile sets it to `false` in each preset's `tool-skill` row because repeated catalog replacements (skill changes, plugin reloads, compactions) cost context in long Sessions.

**Preservation rule.** Keep the option and its default; keep user invocation independent of it.

**Focused verification.** `node_modules/.bin/vitest run packages/skill/tool-skill` (`registers neither the loader tool nor a catalog when the model catalog is off, and keeps user invocations`).
### Detail projections travel only to viewers

The Host-wide `session/control` stream carries only Session summary keys (`sessionProjections.summaryKeys()` minus `listProjectionExcludeKeys`) in its baselines and updates. Detail keys, the units declaring `summary: false` such as `turnOutline`, `sessionStats`, `contextPressure`, `contextBreakdown`, `tokenUsage`, and `todos`, reach a client only through the follow stream of a Session it opened: the Web client requests `projectionChanges: true`, and `WebController.follow` attaches a `ProjectionListener` to the same queue, so one `projection` frame follows each committed event that changed a client-visible key. On the Client, `ProjectionValueStore.applySummary` applies a control block per key without establishing exactness or clearing omitted keys, and `SessionManager` ends exactness when a Session is dropped or a later opening serves no block. Before this change, sending one prompt in an 8000-turn Session pushed two 1.8 MB `turnOutline` arrays to every connected client, and every reconnect resent every live Session's detail values.

`turnOutline` additionally declares `wire.live: false`, so neither the control stream nor follow `projectionChanges` carries it (`sessionProjections.liveKeys()`); the rail reads loaded turns first and a followed Session receives new turns as events, so the outline arrives only with openings and explicit reads. In an 8000-turn Session every turn previously pushed the 1.8 MB outline twice to the viewing client.

**Preservation rule.** Do not put detail keys back on the control stream or make a control block a whole-log cut. A new detail consumer for Sessions the client has not opened reads them on demand (as the dsh-context agent tree does through its head request), not through control.

**Focused verification.** `node_modules/.bin/vitest run packages/api/session-controller` (`carries only summary keys on the control stream, minus deployment exclusions`, `streams every changed key to a follower that opts into projection changes`, `keeps an opened Session current from its follow projection frames and ends exactness when it closes`, `ends an earlier exact cut when a later opening serves no block`, `publishes opted-in projection changes after the opening snapshot`).

### Compressed Remote stream frames

`@deepseek-ai/dsh-api-gateway` has a `websocketCompressionThreshold` config field (default 1,024 JSON characters, the upstream behavior). [perf.patch.yml](fork-runtime/web/perf.patch.yml) sets it to `0` on the `typert-gateway` row, so every downlink frame is deflated with context takeover. Assistant chunk frames are about 290 bytes each and previously went out raw; one streamed 4,000-character reply measured 327 KB of WebSocket bytes at the default and 45 KB with the overlay.

0.2.3-alpha.2 起 WebSocket 升级准入与 admitted peer 的生命周期归上游 `webServer.registerUpgrade({ auth: 'required' })` 与连接插件，gateway 的有界出站队列 `streamOutboxBytes`（默认 1 MiB）也由上游拥有；fork 只保留可配置的 `websocketCompressionThreshold` 与 `PING_CONTROL_FRAME_BYTES = 2` 的 carrier 写进展判定，二者与上游队列共存。

**Preservation rule.** Keep the threshold configurable in the gateway and the fork overlay at `0`; do not move the per-frame decision back into `ws`'s own `threshold` option, which `ws` ignores under context takeover. Do not restore the fork's deleted `admitConnection`/`releases` upgrade-admission bookkeeping, and do not replace upstream's `streamOutboxBytes` queue with an unbounded send.

**Focused verification.** `node_modules/.bin/vitest run packages/api/gateway` (`compresses every frame at or above a lowered threshold`, `never compresses on a server with compression disabled, whatever the threshold`, and the Config range test).

### Large-session window resume, automatic frame tables, and projection-cache integrity

Measured on isolated copies of real 100–111 MB Zstandard sessions and the 51,289-record `session_projcache` directory (read-only analysis on `C:\Project\deepseek-harness-data`), six interacting bottlenecks prevented window resume and `.frames` acceleration from working on compacted sessions:

- **Pinned `system/message` head nodes in `SessionResumeState`.** Compaction never compacts the `system/message` at surface node 0, which pinned `Session.resumeWindowFloor()` below 50% of the log on 284 compacted sessions ≥ 4 MiB and disqualified them from `AgentRegistry.openWindowResume`. `Session.resumeState()` now embeds early `system/message` surface nodes in optional `pinnedEvents` when `surface.replaceGeneration > 0` and the remaining floor advances by more than one event; `Session.resumeWindowFloor()` skips pinned seqs, `Session.eventAt()` / `SurfaceManager` serve pinned pre-window system nodes without prefix materialization, `windowResumeMismatch` validates them against the window, and `materializePrefix()` verifies them against the loaded prefix. Measured on `session-400486e4` (100.1 MB): floor moved from 42,555 (35.9%) to 115,786 (97.7%), total restore fell from 3,005 ms to 79.2 ms (38× faster); on `session-c86e54d0` (111.3 MB): floor moved from 129,684 (49.8%) to 257,407 (98.9%), total restore fell from 4,329 ms to 61.1 ms (71× faster), both bit-for-bit equivalent to full restore with zero prefix reads.
- **`SessionProjectionCache.coldSnapshot` preserves `$resume` and `$ext:*`.** Cold-read write-back previously rebuilt the checkpoint from unit rows alone, erasing `$resume` and checkpoint extension rows on every cold read. `coldSnapshot` now preserves existing `$resume` and `$ext:*` rows whose watermark does not lead the observed log end (`row.seq <= asOfSeq`), while still dropping over-watermarked rows.
- **Bounded tail folding in `SessionController.checkpointObservation`.** Pre-resume preset lookup previously called `readWindow({ maxEvents: 1 })` without `projections: false` (computing and discarding every projection view) and fell back to a full `observeSession` whenever the stored log had even one trailing event past the checkpoint cut. It now passes `projections: false`, verifies `plan.matches(...)`, and folds bounded trailing tails up to `historyWindowFirstEvents` for `agent-preset/selected`.
- **Background `.frames` auto-build after unindexed window reads.** Only 7 of 348 large sessions had `<generation>.frames` because only complete reads wrote them, trapping window-resumed sessions in repeated full-file reads. `FrameTables.buildFromBytes()` now cooperatively builds and atomically persists `<generation>.frames` in the background (deduplicated per path, CPU scan outside the write queue, aborted on disposal, never overwriting existing or unknown-format tables) after an unindexed `readWindow` or `openWindow` when no table file existed and the generation meets `frameTableMinBytes`. Measured on 100–111 MB sessions: 256-event `readWindow` dropped from 151–182 ms to 12.6–14.7 ms after the table landed.
- **Compact JSON option in `storage-json` / `storage-domain`.** `KvUnitDescriptor` and `DomainSpec` accept an optional `compact?: boolean` hint; `storage-json` omits 2-space indentation when `true` while remaining mutually compatible with pretty-printed files. `session_projcache` sets `compact: true`, reducing measured record size by 49.0% across 1,000 sampled files and 54.5% across 759 `$resume` files (586.3 MB → 266.7 MB).
- **`dsh-context` sliced backfill no longer poisons `session_projcache`.** When `ownCache` is active, sliced cold folds (`> 2,000` events) now save only to `ownCache` at the exact durable cut (`events.length - 1`) without calling `sessions.prepare` + `sessionProjectionCache.write`, eliminating the phantom `session/end-seed` at `seq = events.length` that had placed 28 of 30 sampled medium/large `session_projcache` records one sequence ahead of disk.

**Preservation rule.** Keep `pinnedEvents` selection a pure function of logical surface/tool-series state so complete and window-restored Sessions export identical `resumeState()`; keep `coldSnapshot` preserving non-overrunning `$resume`/`$ext:*`; keep `projections: false` and `plan.matches` in `checkpointObservation`; keep background `.frames` builds restricted to `status === 'missing'` so corrupt or future-version tables are never overwritten; keep `storage-json` readers format-agnostic across compact and pretty JSON; keep `dsh-context` ownCache sliced folds off `sessions.prepare`/`sessionProjectionCache.write`.

**Focused verification.** `pnpm exec vitest run packages/core/session/tests/window-restore.spec.ts packages/core/session/tests/surface.spec.ts packages/session/session-projection-cache/tests/cache.spec.ts packages/core/agent-loop/tests/window-resume.spec.ts packages/api/session-controller/tests/controller.host.spec.ts packages/session/session-persistence-jsonl/tests/frame-table.spec.ts packages/storage/storage-domain/tests/domain.spec.ts packages/storage/storage-json/tests/json-backend.spec.ts`; in `fork-plugins/dsh-context`: `pnpm exec vitest run tests/host/backfill-sliced.spec.ts tests/host/backfill.spec.ts`.

### Host Subagent default model applies across `subagent`, `subagent_fork`, and `workflow`

Upstream gated `subagentModelSelection.defaultRoute()` in `@deepseek-ai/dsh-tool-subagent` behind `config.modelSelection === true`, silently ignored the retired `modelSelectionSettings` config key instead of throwing a migration error, and omitted `defaultRoute()` from `@deepseek-ai/dsh-workflow-ptc`. As a result, `subagent_fork` (which keeps `modelSelection: false`), `workflow` children without explicit `provider`/`model`, and legacy/custom presets carrying `modelSelectionSettings: true` silently ignored Settings' **Default Subagent model** and fell back to inheriting the parent Agent's model.

- **`@deepseek-ai/dsh-tool-subagent` (`packages/subagent/tool-subagent/src/index.ts`).** Rejects the retired `modelSelectionSettings` config field at plugin load with a migration error pointing to `modelSelection` / `modelDiscovery`. Decouples `settingsDefaultRoute()` from `modelSelectionEnabled` and gates it on `subagentProvider.capabilities.agentOptions` instead, so `subagent_fork` and non-selectable `spawn` tools honor the Host `defaultModel` (clearing inherited `reasoningEffort`) while tool-configured routes, provider-owned `agentRouteDefaults`, and providers without `agentOptions` support stay untouched. Explicit route arguments remain forbidden when `modelSelection` is off.
- **`@deepseek-ai/dsh-workflow-ptc` (`packages/workflow/workflow-ptc/src/host.ts`).** Declares `@deepseek-ai/dsh-tool-subagent` as an optional peerDependency (type-only import of `/model-selection-settings`) and reads `this.ctx.get('subagentModelSelection')?.defaultRoute()` in `resolveChildAgentOptions()` whenever `agent()` omits `provider` and `model` on a provider with `capabilities.agentOptions === true` and no `agentRouteDefaults`, passing `{ provider, model, reasoningEffort: undefined }`. Explicit script `provider`/`model` overrides continue to win. AgentTeams (`startAgentTeamsMember`) does not pass through either consumer and remains unaffected.

**Preservation rule.** Keep `modelSelectionSettings` rejected at load in `tool-subagent`; keep `settingsDefaultRoute()` gated on `subagentProvider.capabilities.agentOptions` rather than `modelSelectionEnabled` (and never pass `agentOptions` to `capabilities.agentOptions === false` providers); keep `workflow-ptc` importing `@deepseek-ai/dsh-tool-subagent/model-selection-settings` type-only so optional-dependency checks stay clean; do not move `defaultRoute()` into `SubagentRuntime.startActivation`, which would override AgentTeams members.

**Focused verification.** `pnpm exec vitest run packages/subagent/tool-subagent/tests packages/subagent/subagent-fork-in-process/tests packages/workflow/workflow-ptc/tests/host.spec.ts packages/workflow/workflow-ptc/tests/integration.spec.ts packages/workflow/workflow-ptc/tests/workflow-ptc.spec.ts`, plus `pnpm exec tsx scripts/verify-package-dependencies.ts` and `pnpm exec tsx scripts/verify-optional-dependency-imports.ts`.

### Large-session live pagination and massive subagent-tree discovery

Six cooperating optimizations keep switching back to window-resumed live Sessions, opening Sessions with thousands of cold subagents, calling `list_agents`, and reassigning Agent Team tasks O(page)/O(resident) instead of decompressing whole logs or scanning every cold child:

- **Live resident-tail & persisted-prefix pagination (`packages/api/session-controller/src/{history,web/controller,history/controller}.ts`).** `tryPaginateLiveSession()` and `paginateLiveSession()` paginate a live Session from its resident suffix `[firstResidentSeq, end)` without reading `observation.events` (which called `session.snapshotEvents(0, seq)` and synchronously triggered `materializePrefix()` on window-resumed live Sessions). When a page on a window-resumed live Session (`firstResidentSeq > 0`) straddles or sits below `firstResidentSeq`, `paginateLiveSession()` reads only the required persisted prefix window via `readStoredWindow(..., { beforeSeq, projections: false })` and stitches the resident tail above it.
- **Per-row `viewCheckpoint` memoization (`packages/session/session-projection/src/index.ts`).** Each `Registration` holds a `WeakMap<ProjectionCheckpointRow, ViewedCheckpointEntry>` so repeated `viewCheckpoint()` calls on retained checkpoint rows (e.g. large `turnOutline` or `subagentCatalog` rows across Session switches and paged reads) skip redundant Zod `stateSchema`/`viewSchema` validation.
- **Small `subagentCatalog` retention & non-retaining async metadata peeks (`packages/session/session-projection-cache/src/index.ts`, `packages/session-query/session-query/src/observation.ts`, `packages/api/session-controller/src/history/controller.ts`).** Retention compaction preserves `subagentCatalog` rows up to 512 serialized bytes (such as empty leaf subagents) alongside `title` and `sessionListMetadata`, and `observeSessionMetadata` / `projectionPage` prefer `cachedSnapshotAsync()` so cold catalog checks neither block synchronously nor evict hot records from `maxRetainedBytes`.
- **Folded-row preparation in `SubagentsSection` (`packages/client/ui-subagent/src/client/SubagentsSection.tsx`).** While a large subagent section is folded, it calls `prepareLevel(sessionId, FOLD_LIMIT)` (5 rows) instead of preparing 50 cold children up front, and calls `prepareLevel(sessionId)` once the user unfolds it.
- **Cache-first single-key `listChildren`, `listDescendantsPage`, `liveDescendants`, and `resolveContinuableDescendant` (`packages/subagent/subagent/src/{list-children,manager,index}.ts`, `packages/team/agent-team/src/task-board.ts`).** `listChildren()` passes `projectionKeys: ['subagentCatalog']` and consults `observeSessionMetadata` for cold nodes when `allowCached` is set; `listDescendantsPage()` stops DFS pre-order traversal after `offset + limit + 1` matches; `liveDescendants()` snapshots accepted resident local continuable activations in O(resident); `resolveContinuableDescendant()` checks resident activations in O(1), direct root catalog entries, and upward `parentSession` ancestry before falling back, eliminating full-tree scans in `agent-team` `resolveAssignee()`.
- **Filtered, paginated `list_agents` (`packages/subagent/tool-subagent-control/src/list-agents.ts`).** Adds optional `status`, case-insensitive `query`, `limit` (`1`–`500`, default `100`), and `offset` (default `0`) parameters. `status: "running"` takes the O(resident) `liveDescendants()` fast path with zero cold reads; other calls use bounded `listDescendantsPage()` and surface out-of-page running descendants (`alsoRunning`) in the pagination footer while keeping small unpaginated results identical to upstream.

**Preservation rule.** Keep `paginateLiveSession()` bounded by `session.firstResidentSeq` and header-matched against the live Session; keep `viewedCheckpoints` weakly keyed on row identity inside each `Registration` (never global); keep the 512-byte ceiling on retained `subagentCatalog` rows so huge parent catalogs still compact; keep `listChildren()` passing `projectionKeys: ['subagentCatalog']` and exact fallback on cache miss in `resolveAgentPath()`/`resolveContinuableDescendant()`; keep `list_agents` small unpaginated output byte-identical when `hasMore` is false.

**Focused verification.** `pnpm exec vitest run packages/api/session-controller/tests/session-history-paging.host.spec.ts packages/session/session-projection/tests/registry.spec.ts packages/session/session-projection-cache/tests/cache.spec.ts packages/session-query/session-query/tests packages/client/ui-subagent/tests/conversation-ui.client.spec.tsx packages/subagent/subagent/tests/list-children.spec.ts packages/subagent/tool-subagent-control/tests packages/team/agent-team/tests/team.spec.ts packages/team/tool-agent-team/tests/tool-team.spec.ts`.

### Windows ACL workspace grants disabled in this fork

`@deepseek-ai/dsh-sandbox-local` gained a module-level `WINDOWS_ACL_GRANTS_ENABLED: boolean = false`. `windowsAclRunnerArgv()` checks it on the `workspace-write`-with-`sessionId` branch and throws `SandboxUnavailableError` (code `SANDBOX_UNAVAILABLE`) instead of calling `materializeAclGrant()`. The annotation is deliberately `boolean` rather than a literal: a literal would narrow and make the guarded code statically unreachable.

Motivation: every grant applies three edits in one `SetNamedSecurityInfoW` call — a capability-SID allow ACE, a parent-directory delete deny, and a Low-integrity mandatory label. Those ACEs are inheritable, so the kernel then propagates them across the whole subtree synchronously on the calling thread: one security-descriptor write per object. On a workspace with hundreds of thousands of objects a single grant costs tens of minutes of sustained CPU, and the host event loop cannot answer meanwhile. The grant is also standing — `dispose()` does not revoke it — so one confined call leaves a permanent Low-integrity label on the tree, after which every process launched from it runs at Low integrity and cannot write outside it.

`read-only` calls and calls without a `sessionId` are unaffected: they never materialized a grant. `danger-full-access` spawns directly in the shell layer and never reaches `confine()`. Restoring upstream behavior means flipping the constant to `true`; nothing else changed.

**Preservation rule.** Keep the constant and keep the guard between the `read-only`/agentless early return and the `materializeAclGrant()` call, so a confined request fails closed rather than running unconfined or writing ACLs. Do not widen the guard to `read-only`, which writes no ACEs. If upstream restructures that branch, move the guard to the new grant-materialization entry point rather than dropping it.

**Focused verification.** `pnpm exec vitest run packages/sandbox/sandbox-local/tests/acl-grants.spec.ts` (including the added case asserting `SANDBOX_UNAVAILABLE` with no grant created), plus `pnpm run build:check`.

### Web session-list startup acceleration, stream resilience, active-work tracking, and fast forced-kill teardown

Measured against a real-scale corpus of 600 ordinary sessions (301.6 MB projection cache, 95 heavy `subagentCatalog` entries) and 56,000 subagent sessions, four groups of cooperating changes eliminate multi-second list stalls, dropped live status, and slow background-job teardown:

- **Durable projection-hint index, lossless parsed-JSON fast path, and narrowed summary payloads (`packages/session/session-projection-cache/src/{index,spec}.ts`, `packages/session/session-projection/src/index.ts`, `packages/util/values/src/index.ts`, `packages/storage/storage-json/src/{format,per-record-unit}.ts`, `packages/subagent/subagent/src/catalog.ts`, `packages/api/session-controller/src/{list,types,continuation,client/sessions/projection-store}.ts`, and the 8 detail-only projection definitions).** `SessionProjectionCache` persists a compact `session_projcache_hints` index and serves list-only summary views (`{ hint: true }`) without re-reading or retaining multi-hundred-MB detail checkpoints; `compactRetainedBytes()` skips sorting under budget, avoids re-stringifying already-lightweight records, and batches deletions through `table.deleteMany()`. `isParsedJsonLossless` / `markLosslessJsonTree` avoid redundant deep JSON validation on freshly `JSON.parse`'d storage payloads; `subagentCatalog` uses `z.discriminatedUnion` with v3-first order; `coldTitleHints` memoizes confirmed-untitled sessions. Eight detail-only projections (`inbox`, `modelSelection`, `conversationContinuation`, `agentTeam`, `userQuestions`, `plan`, `goal`, `worktree`) declare `summary: false` and `SessionProjectionSummaryExcluded<...>`, cutting `session/list` wire payloads by ~65%, and `ProjectionValueStore` allocates per-key `channels` and notifiers lazily.
- **Compact `.session-catalog.json` subagent storage & verified-directory readdir skip (`packages/session/session-persistence-jsonl/src/{catalog,index}.ts`).** Subagent directories persist as a compact `subagentSegments: string[]` list instead of full `SessionCatalogEntry` objects (backwards-compatible v1 load migrates legacy `origin === 'subagent'` entries automatically, shrinking the 18.48 MB catalog to 1.23 MB). Filtered listings (`excludeSubagentSessions: true`) skip redundant `readdir(sessionDir)` for already-verified current-generation directories (`verifiedCurrentDirs`) with `ENOENT` fallback to `resolveGenerationInDirectory()`.
- **Non-blocking resume validation & pre-filtered projection listeners (`packages/core/session/src/surface.ts`, `packages/session/session-projection/src/index.ts`, `packages/api/session-controller/src/history/listener.ts`).** `windowResumeMismatchAsync()` audits large resident ranges in 8,192-event chunks yielding between slices so checkpoint validation in `session-projection-cache` does not freeze the Host event loop; `sessionProjections.onChange(..., { filter })` lets `ProjectionListener` filter by `(session, key)` before invoking callbacks or allocating change payloads for unrelated sessions or non-live keys.
- **Client startup paint responsiveness (`packages/client/ui-primitives/src/client/markdown/highlight.ts`, `packages/client/ui-brand-official/src/client/home-whale/renderer.ts`, `packages/client/ui-renderer/src/client/styles/document-styles.ts`).** Defers Shiki highlighter warmup and PixelWhale resize observer work off the initial paint path and batches document style-tag insertion via a `DocumentFragment`.
- **Stream auto-reconnect, Host-authoritative active-work badges, and fast forced-kill teardown (`packages/api/{session,job,terminal,workspace}-controller`, `packages/api/remote-access`, `packages/client/hmr`, `packages/client/ui-session-status`, `packages/client/ui-workspace`, `packages/subagent/subagent`, `packages/subprocess/subprocess-local/src/spawn.ts`).** Six long-lived client streams (`session-controller`, `job-controller`, `terminal-controller`, `workspace-controller`, `remote-access`, `hmr`) automatically reconnect with exponential backoff (1 s → 30 s) after unexpected drops; `ui-session-status/src/client/acknowledge.ts` reconciles unread completion acknowledgements across readiness transitions and reconnects. `SessionActiveWorkTracker` (`packages/api/session-controller/src/active-work.ts`) tracks running local descendants at any depth plus external subagent workers (`subagent/src/{index,manager}.ts`) and running/stopping background jobs, streaming `active-work` frames into workspace sidebar badges and attention filters. `job-controller/src/{observe,rows}.ts` mark job state transitions, settlement, and removal as `urgency.immediate` to bypass the `flushMs` coalescing sleep, and `subprocess-local/src/spawn.ts` closes inherited Windows stdio pipes promptly after forced termination so stopped jobs settle without waiting on lingering child handles.

**Preservation rule.** Keep `session_projcache_hints` strictly derived and identity-bound to source log size/mtime and unit `stateVersion` (never authoritative over `session_projcache` or live logs); keep the 8 detail-only projections marked both `summary: false` and `SessionProjectionSummaryExcluded<...>`; keep `verifiedCurrentDirs` gated on `excludeSubagentSessions: true` so full `list()` preserves exact directory-traversal semantics; keep `SessionCatalog` v1 backward-compatible when migrating legacy `origin === 'subagent'` rows; keep `windowResumeMismatchAsync()` semantically identical to `windowResumeMismatch()`; keep `urgency.immediate` bypassing `flushMs` only for state transitions/settlement/removal while keeping output bursts coalesced.

**Focused verification.** `pnpm exec vitest run packages/core/session/tests/surface.spec.ts packages/session/session-projection/tests packages/session/session-projection-cache/tests packages/session/session-persistence-jsonl/tests/catalog.spec.ts packages/session/session-persistence-jsonl/tests/listing-cost.spec.ts packages/session/session-persistence-jsonl/tests/jsonl.spec.ts packages/api/session-controller/tests/summary-list.host.spec.ts packages/api/session-controller/tests/summary-types.client.spec.ts packages/api/session-controller/tests/projection-store.client.spec.ts packages/api/session-controller/tests/active-work.host.spec.ts packages/api/session-controller/tests/list-scheduling.host.spec.ts packages/api/job-controller/tests packages/api/terminal-controller/tests/roster.client.spec.ts packages/api/workspace-controller/tests/transport.client.spec.ts packages/client/hmr/tests/transport.client.spec.ts packages/client/ui-session-status/tests/acknowledge.client.spec.ts packages/client/ui-workspace/tests packages/subprocess/subprocess-local/tests/windows-job.spec.ts packages/util/values/tests/lossless-parsed-json.spec.ts`, plus `pnpm run build`, `pnpm exec tsx scripts/verify-export-jsdoc.ts`, and `git diff --check`.

### Subscriptions overloaded capacity retry priority

In `fork-plugins/dsh-plugin-subscriptions` (`src/providers/claude-failure.ts`, `src/providers/claude.ts`, `src/claude-engine/stream.ts`), `overloaded_error` and HTTP 529 are classified as retryable (`SERVER`/allow/operation) ahead of both the `x-should-retry: false` refusal probe and the unified-status probe on both HTTP and in-band SSE paths, and raw in-band failures are recorded for diagnosis. Previously, a transient overload carrying `x-should-retry: false` was treated as a final account block.

**Preservation rule.** Keep overloaded capacity classified retryable before refusal/unified-status probes while leaving `rate_limit_error` and `api_error` refusal probes intact.

**Focused verification.** `pnpm --dir fork-plugins/dsh-plugin-subscriptions exec vitest run test/claude-reliability-failure.spec.ts test/translate.spec.ts`.

### Client panel/tab retention and forced-layout elimination

To keep warm panel and Session-tab transitions responsive on large Sessions without blocking input frames on synchronous style/layout thrashing:

- **Visited panel & view retention via React `<Activity>`.** `packages/client/ui-layout/src/client/AppFrame.tsx` retains up to `MAX_RETAINED_GLOBAL_PANELS = 4` visited main panels alongside `conversation` in `<Activity mode="visible" | "hidden">` panes with `contain: style`; `packages/client/ui-conversation/src/client/skeleton/DefaultConversationViews.tsx` retains visited Session views per `sessionId` in `<Activity>` panes and scopes `ConversationRoot.module.css` `:has(...)` selectors to `[data-conversation-view-active]` so hidden views cannot hijack scrollport or overlay rules.
- **Steady sending state and zero-thrash composer observation.** `packages/client/ui-conversation/src/client/skeleton/InputBar.tsx` keeps the sending spinner steady while `!running && empty && submissionPending` bridges Host acceptance to the control-stream running flag; `ConversationContent.tsx` batches all three `seatObserver` box reads before writing custom properties and preserves the last non-zero `--dsh-composer-height` while the seat is hidden (`display: none`).
- **Modal & Settings initial-open latency.** `packages/client/ui-primitives/src/client/useModalLayer.ts` passes `{ preventScroll: true }` to `focusWithoutRing`; `Modal.module.css` and `SettingsRoot.module.css` isolate modal layers with `contain: layout style`; `SettingsRoot.tsx` skips redundant `scrollIntoView` on automatic focus of the first row; `GeneralSection.module.css` applies `content-visibility: auto` to below-fold groups (`:nth-of-type(n + 4)`).
- **Trajectory initial mount & virtualization.** `packages/client/ui-trajectory/src/client/TrajectoryView.tsx` builds the search index lazily on first non-empty search query; `TrajectoryTable.tsx` uses custom `ResizeObserver`/`rAF`-driven virtualizer observers (with synchronous fallback when `ResizeObserver` is non-native), defers initial tail-scroll init to `rAF` in native browsers, and reduces `VIRTUAL_OVERSCAN_ROWS` to `4`; `trajectory-preview.ts` fast-paths plain text without Markdown syntax; `TrajectoryTable.module.css` unifies `.toolCallNameTypeface` onto `var(--ds-font-family-code)` and normalizes `font-weight: 650` to `600`.
- **`fork-plugins/dsh-context` forced-layout & DOM reductions.** `tip.tsx` (`useTipShift`) short-circuits before `getBoundingClientRect()` when `anchor === null`; `statsContext.tsx` (`ChipLane`) caps fitted candidates at `MAX_FITTED_CHIPS = 24` and buckets `+N more` gauge samples by digit length; `contextView.tsx` initializes `overview`/`adaptive` eagerly from `overviewAutoAt`, schedules `syncBrowserCap` in `rAF`, and saves scroll position from a passive listener without reading `scroller.scrollTop` during unmount; `useElementMetrics.ts`, `useRowWindow.ts`, `events.tsx`, `fleetView.tsx`, `timelineChart.tsx`, and `timelineOverview.tsx` avoid synchronous layout reads under native `ResizeObserver` via `hasNativeResizeObserver()`; `useConversationSurface.ts` coalesces `data-lc-surface` removal in a microtask across same-commit pane swaps; `base.css` and `pulse.css` apply `content-visibility: auto` to below-fold cards.

**Preservation rule.** Keep `[data-conversation-view-active]` scoping on `ConversationRoot.module.css` `:has(...)` rules whenever views stay mounted under `<Activity>`, keep `hasNativeResizeObserver()` synchronous fallbacks so jsdom/stubbed-`ResizeObserver` suites remain deterministic, and preserve `useTipShift`'s re-measurement when `anchor !== null`.

**Focused verification.** `pnpm --dir fork-plugins/dsh-context run test` (122/122 files, 100% coverage) + `typecheck` + `lint` + `build`; `pnpm vitest run` on `ui-conversation`, `ui-layout`, `ui-trajectory`, `ui-settings-general` (`SettingsRoot.tsx` 100% coverage), and `ui-primitives/tests/modal-layer.client.spec.tsx` (`useModalLayer.ts` 100% coverage); `run-oxlint.ts` on modified core files; `pnpm run build:artifacts` and `pnpm run build:check`.

### Formalized offline 4-layer Web interactive E2E benchmark suite

To catch real user-perceived latency (including HTTP/WebSocket settlement, main-thread freezes, and interactive control regressions) without touching user session data or making any external network connections, the fork adds a fast (<20 s) full-surface browser benchmark under `benchmarks/web-interaction-e2e/`:

- **Hard loopback-only network isolation (`benchmarks/web-interaction-e2e/network-guard.ts`).** Wraps Node Host `fetch`, `http`, `https`, and `net.Socket.prototype.connect` alongside Playwright `BrowserContext.route` so every non-loopback request is synchronously blocked before opening a socket; asserts zero unexpected external targets while logging known offline-suppressed plugin update/icon probes.
- **Ephemeral synthetic, stress-profile & read-only-clone corpus (`benchmarks/web-interaction-e2e/synthetic-corpus.ts`).** Seeds deterministic sessions (`fast` default: 19 sessions / 64 turns / 10 `subagent/catalog` children; `DSH_E2E_PROFILE=heavy`: 200 turns / 24 subagents including depth-2 children / 20 extra peers) plus deterministic offline replay stream chunks (`buildOfflineReplayReply`) into `launchWebScaffold`'s `tmpdir()` roots (`persistenceRoot`, `workspaceCwd`, `harnessHome`), plus a verified read-only `cloneReadOnlyCorpus()` path for optional `DSH_E2E_CORPUS_DIR` profiling.
- **True 4-layer probe, surface coverage auditor & 46-step full-surface driver (`benchmarks/web-interaction-e2e/{layered-probe,surface-audit,web-interaction-e2e.bench}.ts`, `package.json`, `scripts/run-bench-suite.ts`).** Measures `feedbackMs`, `readyMs`, `settledMs`, `maxFreezeMs`, `tbtMs`, HTTP/WS telemetry, and Host RSS across sidebar controls, Global Panels (strict Plugins card readiness), Account menu/Settings, SPA session switching, transcript code copy, history paging, Composer controls (`/` + `@` menus) & numeric Dock popovers (turns/steps, tokens/cache %, `ContextMeter` %), Session tabs cold/warm (`Trajectory` + Inspector + search, `Context` + lazy scroll + event filter, `Fleet` + filter, `Chat`), Subagents expand, Right Sidebar toggle, and live offline replay streaming with concurrent draft typing (`DSH_E2E_CPU_THROTTLE` optional). `surface-audit.ts` reports touched vs. uncovered visible interactive controls per region. Exposed via `pnpm run test:bench:e2e-interactive` and registered in `SERIAL_BENCH_FILES`.
- **New-agent discovery & skill (`.agents/skills/dsh-web-e2e-interactive/SKILL.md`, `AGENTS.md`, `benchmarks/AGENTS.md`, `.agents/skills/dsh-{speed-up-perf,pre-push-checks}/SKILL.md`).** Documents when to run the suite, how to interpret 4-layer metrics, how to write non-optimistic `readyExpr` predicates, and how to use `surfaceAudit`, `DSH_E2E_PROFILE=heavy`, `DSH_E2E_CPU_THROTTLE`, and `DSH_E2E_CORPUS_DIR`.

**Preservation rule.** Keep all scaffold roots (`persistenceRoot`, `workspaceCwd`, `harnessHome`) asserted inside `os.tmpdir()`, keep both Host and Browser loopback guards active around every run, and keep `benchmarks/web-interaction-e2e/web-interaction-e2e.bench.ts` listed in `SERIAL_BENCH_FILES` so `pnpm run test:bench` runs it serially.

**Focused verification.** `pnpm run test:bench:e2e-interactive`, `pnpm exec tsx scripts/run-oxlint.ts --disable-nested-config benchmarks/web-interaction-e2e`, `pnpm run build:check`, and `pnpm run test:docs`.

### Phase 1 Host latency elimination (`open-in-app`, `app-boot`, `plugin-inventory`, `plugin-manager`)

Eliminates two multi-second Host stalls exposed by the 4-layer E2E benchmark and real-corpus diagnostics by reducing redundant OS/ESM work first and running remaining I/O concurrently:

- **Two-stage parallel Windows registry probing (`packages/host/open-in-app/src/resolver.ts`).** Splits `RegistryViewOnce` into independent lazy `appPaths()` and `installRecords()` queries, runs the `App Paths` and `Uninstall` root queries in parallel, and scans `Uninstall` hives with `reg.exe query <root> /s /v DisplayName` first so `InstallLocation`/`DisplayIcon` are queried only for subkeys whose `DisplayName` matches a catalog `install-record` prefix (cutting real Windows `resolveOpenInAppApps` from `8,746–13,700 ms` to `~477 ms`, ~18–28× faster).
- **Direct plain-`exports` metadata resolution, package-dir caching, and shared async deduplication (`packages/boot/app-boot/src/{package-meta,index,profile-resolution/service}.ts`, `packages/host/plugin-inventory/src/index.ts`, `packages/boot/plugin-manager/src/index.ts`).** `PluginPackages` caches resolved package directories (`packageDirOf`) across `metaOf`/`metaOfAsync` and passes the pre-resolved manifest hint into `readPluginMeta`/`readPluginMetaAsync`, resolving plain string/null `exports` maps statically without calling `ModuleLoader.resolveSync` (cutting `resolveSync` calls during `listBundles()` from `3,500` to `3`) and skipping redundant `existsSync` checks for enumerated locale files. `PluginManager` shares one epoch-guarded `metasInflight` map across concurrent `listBundles()` and `listPlugins()` (`readPluginInventory`), caches by canonical package directory, and avoids O(N²) loader scans (cutting cold `Global: Plugins` `readyMs` from `2,829–4,577 ms` to `~710 ms`, ~4–6× faster, with zero Host event-loop freeze).

**Preservation rule.** Always fall back to `ModuleLoader.resolveSync` for missing, conditional, array, or unsafe `exports` targets so Node ESM semantics and error diagnostics remain exact; keep `PluginPackages.metaOf`/`metaOfAsync` stateless so `PluginManager.clearMetaCache()` remains the single invalidation owner; preserve `readWindowsRegistryView()` full-scan semantics for direct callers.

**Focused verification.** 100% per-file coverage on all 5 modified source files (`app-boot`, `open-in-app`, `plugin-inventory`, `plugin-manager`), `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `pnpm run test:bench:e2e-interactive`.

### Phase 2 protocol and `<Activity>` refetch deduplication (`dsh-context`, `session-reference`)

Eliminates redundant HTTP/RPC storms triggered by React `<Activity mode="hidden"> → "visible"` effect re-execution, background warming of hidden tabs, sequential subagent header stats, and per-keystroke session-list scans:

- **Connection-scoped capability caching and `<Activity>`-resilient `dsh-context` client stores (`fork-plugins/dsh-context/src/client/{dshFaces,detailStore,fleetModel,overviewSource}.ts`, `components/{contextView,overviewPanel,recomCard}.tsx`).** `canOpenPathsOf(ctx)` caches settled loopback RPC envelopes (`{ ok: true/false }`) per `connection.rpc` handle with in-flight deduplication and exposes synchronous `cachedCanOpenPathsOf(ctx)` (eliminating repeated 130–183 ms `/api/session/canOpenWorkspacePath` calls on every warm Context return). `useFleetDetails` and `useFleetModel` guard resets on actual `scopeKey`/`sessionId` changes so `<Activity>` show/hide preserves landed `Fleet` data (cutting `Tab: Fleet (warm)` from 2–8 HTTP requests / 177–1,750 ms to 0 HTTP / ~62 ms). `DetailStore.warm()` keeps inactive stores parked and defers `fetchWantedParts()` until a subscriber activates, eliminating background `/api/dsh-context/facts` part storms during Chat activity. `useOverviewPart` tracks a module-level invalidation epoch and `fetchedAt`, and `OverviewPanel` retains its skill catalog in a component ref (cutting `Global: Context Insights (warm)` from 8 HTTP / 78 ms to 0 HTTP / ~20 ms). `RecomCard` enforces a 60 s retry cooldown when degraded offline.
- **Parallel subagent header lookups (`fork-plugins/dsh-context/src/host/headsRoute.ts`).** Batches `headerOf(id)` reads across unresolved subagent ids with `Promise.all` (sharing one `listSessions()` promise when `persistence.stat` is absent) instead of awaiting each `stat(id)` serially.
- **Event-invalidated keystroke listing reuse (`packages/context/session-reference/src/index.ts`).** `SessionReferenceResolver.remoteExportCandidates` caches the `SessionRecord[]` listing from `sessionQuery.listSessions` on opening `@` (`query === ''`) and reuses it across non-empty keystroke refinements (`@a`, `@ab`, ...) while still reading live `projectedLabels` in memory; `session/created`, `session/disposed`, and plugin disposal invalidate the cache immediately with zero hardcoded TTL tunables.

**Preservation rule.** Keep `canOpenPathsOf` retryable on thrown transport errors; keep `SessionReferenceResolver.listCandidates` direct for in-process callers and refresh `remoteListing` on every empty-query `@` open; always rebuild `fork-plugins/dsh-context` (`pnpm run build` inside the plugin directory) when changing its source.

**Focused verification.** 100% per-file coverage on `packages/context/session-reference/src/index.ts`, `fork-plugins/dsh-context` client+host tests + `pnpm run build`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `pnpm run test:bench:e2e-interactive`.

### Phase 3 frontend `:has()` cascade elimination, CSS containment, and scroll state-machine tightening

Eliminates full-transcript (5,000+ DOM node) style recalculation freezes triggered on every composer keystroke, trigger-menu mount, and tab switch, and removes redundant layout reads in the Chat viewport and overlay measurement paths:

- **Eliminate ancestor/document `:has()` subtree invalidation (`packages/client/ui-conversation/src/client/skeleton/{ConversationContent.tsx,ConversationRoot.module.css}`, `packages/client/ui-dockkit/src/client/components/pointer.ts`, `packages/client/ui-sidebar-browser/src/client/view/Browser.module.css`, `packages/client/ui-sidebar/src/client/{SidebarRoot.tsx,SidebarRoot.module.css}`).** CDP `StyleRecalcInvalidationTracking` showed every `<p>`/`<span>` insertion inside the composer bubbling `Affected by :has()` up through `.scrollBody`, `.root`, `body`, and `html` with `subtree: true` style invalidations across all 5,000+ transcript nodes (~19–38 ms per forced layout). `ConversationContent` now mirrors the active View's four scrollport markers (`data-composer-overlay`, `data-overscroll-none`, `data-scroll-anchor-none`, `data-session-panel-moving`) onto `.scrollBody`/`.body` via a `MutationObserver` that ignores `[data-composer-seat]` and self-attribute writes; `ui-dockkit` mirrors `data-dockkit-pointer` onto `documentElement` (`html[data-dockkit-pointer] .webview`); `SidebarRoot` mirrors `data-windows-sidebar-collapsed` onto `documentElement` (`html[data-windows-titlebar][data-windows-sidebar-collapsed]`).
- **Per-keystroke render isolation and CSS containment (`ConversationContent.tsx`, `ConversationWidthControls.tsx`, `ConversationRoot.module.css`, `control-row-layout.ts`, `MenuView.{tsx,module.css}`, `useAnchoredMaxHeight.ts`, `ChatView.module.css`, `AppFrame.module.css`).** Isolates `useInput(s => s)` into a memoized `ConversationInputDock` child so typing never re-renders `ConversationContent` or `<Views />`; guards zero-size `<Activity>` reports and duplicate widths in `seatObserver` and `ConversationWidthControls`; adds `contain: layout style` to active `.composerSeat`, `.menu`, and `.turnSpacer` and `contain: style` (no stacking context) to `.flowItem` and `.rightbarCol`; narrows `MenuView` `useAnchoredMaxHeight` to `state.open`, ignores internal overlay scroll events in `useAnchoredMaxHeight`, and skips redundant initial `scrollIntoView` at index 0.
- **Scroll state-machine redundant-read removal (`packages/client/ui-chat/src/client/chat/{use-scroll-follow,use-chat-viewport}.ts`).** `ScrollFollow.jump` and `ChatViewport.write` skip reading back `scrollTop` when unchanged; `ChatViewport.reclaimBelow` returns whether the spacer changed so `scrollToBottom` reuses its initial `scrollMetrics` read; `ChatViewport`'s `ResizeObserver` skips hidden `[hidden]` view panes.

**Preservation rule.** Never reintroduce ancestor `:has(...)` selectors on `.scrollBody`, `.root`, or `html`; keep `.flowItem` at `contain: style` (not `contain: layout` or `content-visibility: auto`) so wide Markdown tables retain their stacking relationship with width resize handles; keep `ConversationContent`'s flag observer ignoring `[data-composer-seat]` and `scroller` self-attribute writes.

**Focused verification.** 100% per-file coverage on all gated modified files (`MenuView.tsx`, `useAnchoredMaxHeight.ts`, `pointer.ts`, `SidebarRoot.tsx`), unit suites across `ui-conversation`, `ui-chat`, `ui-input-trigger`, `ui-primitives`, `ui-dockkit`, `ui-sidebar`, and `ui-layout`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `pnpm run test:bench:e2e-interactive` (46/46 passed; `Composer: slash menu (/)` 141.5 ms / 142 ms freeze → 20.7 ms / 0 ms freeze; `Composer: type` 91.3 ms / 94 ms freeze → 21.9 ms / 0 ms freeze; `Composer: @ reference` 72 ms / 103 ms freeze → 17.6 ms / 0 ms freeze; `Add files` 68.5 ms / 71 ms freeze → 10.7 ms / 0 ms freeze; `Stream: concurrent draft typing` 62 ms freeze → 0 ms freeze).

### Phase 4 targeted rendering polish (`ui-primitives`, `ui-conversation`, `ui-chat`)

Addresses the remaining post-Phase-3 CDP hotspots without changing visual semantics or adding virtualizer complexity:

- **No-op input-modality write guard (`packages/client/ui-primitives/src/client/input-modality.ts`).** `publish()` skips `document.documentElement.setAttribute('data-input-modality', next)` when the attribute already carries `next`, preventing repeated pointer clicks and navigation keys from invalidating document-wide `:focus-visible` and menu-shortcut style rules.
- **Bounded Shiki highlight LRU cache & non-blocking viewport activation (`packages/client/ui-primitives/src/client/markdown/{highlight.ts,useViewportHighlighting.ts}`).** `highlightToHtml` and `highlightLines` cache results up to `256` entries (`<= 32 KiB` per snippet) keyed by `${resolved}\0${code}` to eliminate repeated `findNextMatchSync` tokenization on session switches, remounts, and repeated snippets; `useViewportHighlighting` wraps activation in `startTransition` so Shiki highlighting yields to urgent user input.
- **Coalesced control-row mutation measurement & same-geometry `ResizeObserver` short-circuit (`packages/client/ui-conversation/src/client/skeleton/control-row-layout.ts`, `packages/client/ui-chat/src/client/chat/use-chat-viewport.ts`).** `observeControlRow` coalesces `MutationObserver` deliveries onto the same `requestAnimationFrame` callback as `ResizeObserver` instead of forcing synchronous `getBoundingClientRect` inside click and session-switch commits; `ChatViewport`'s `ResizeObserver` preserves `historyHeight`/`settledContent` while skipping redundant `invalidate()` + `events.resize()` cascades when an already-committed landing matches the exact observed `clientHeight` and scroll `floor`.

**Preservation rule.** Keep `highlight.ts` LRU caches bounded and skip inputs above `32 KiB`; preserve `ChatViewport`'s invariant that `scroller.clientHeight` is not read for non-scroller resize entries before any landing commits; keep `observeControlRow`'s synchronous initial mount and `fonts.loadingdone` measurements intact.

**Focused verification.** 100% per-file coverage on `highlight.ts` and `useViewportHighlighting.ts` (and 100% branch coverage on `input-modality.ts`'s `publish()`), unit suites across `ui-primitives`, `ui-conversation`, and `ui-chat`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `pnpm run test:bench:e2e-interactive` (1x and 4x CPU throttle).

### Model catalog resilience, retry recovery, and Send→Stop / Stop→Cancel E2E coverage (`settings-controller`, `ui-model-selection`, `ui-settings-models`, `web-interaction-e2e`)

Prevents a single slow or hanging LLM provider from blocking the entire model list and fixes silent no-op retries when a catalog initially loads empty or partially failed, while expanding the 4-layer offline E2E benchmark to measure Send→Stop button readiness, Stop click→cancellation latency, and actual model-list rendering:

- **Per-provider timeout isolation in `models.catalog()` (`packages/api/settings-controller/src/{models.ts,index.ts}`).** Adds validated `ModelControllerConfigSchema` (`catalogProviderTimeoutMs`, default `10_000` ms, forwarded by `SettingsController`) and wraps each provider's `listModels()` + `resolveModelInfo()` in `withProviderTimeout`, passing an abort signal to `resolveModelInfo` and suppressing unhandled late rejections. A stalled provider now fails in isolation into `catalog.failures` instead of stalling `Promise.all` across all healthy providers.
- **Degraded/empty catalog retry recovery (`packages/client/ui-model-selection/src/client/catalog.ts`).** `ModelCatalogDirectory.load()` now serves the retained cache immediately only when `value !== null && value.groups.length > 0 && value.failures.length === 0`. When a startup race returns zero groups or a provider warning is present (`failures.length > 0`), reopening the picker or clicking Retry actually re-fetches `/api/models/catalog` (or joins an in-flight refresh) instead of returning the failed cache forever.
- **Parallel Settings → Models enrichment (`packages/client/ui-settings-models/src/client/store.ts`).** Runs the optional `deepseek-account` `models.catalog()` probe concurrently with `credentials.describe()` batches instead of sequentially.
- **New E2E benchmark gates (`benchmarks/web-interaction-e2e/{synthetic-corpus.ts,web-interaction-e2e.bench.ts}`).** Upgrades `Settings tab: Models (list ready)` to verify rendered provider rows without `aria-busy`, adds `Composer: model list ready` (drilling into the Model pane and asserting enabled `menuitemradio` options), and adds a 2nd offline replay turn measuring `Stream: Send -> Stop button ready`, `Stream: Stop click -> cancelled`, and asserting the cancelled turn never emits `CANCEL_DONE_MARKER` (49/49 steps).

**Preservation rule.** Keep per-provider timeout isolation configurable via `ModelControllerConfigSchema` (`catalogProviderTimeoutMs`) with late-rejection containment, keep `ModelCatalogDirectory.load()` retrying whenever `groups.length === 0 || failures.length > 0`, and preserve the `Composer: model list ready`, `Stream: Send -> Stop button ready`, and `Stream: Stop click -> cancelled` E2E steps and headline budgets.

**Focused verification.** 100% per-file coverage on `packages/api/settings-controller/src/models.ts`, `packages/client/ui-model-selection/src/client/catalog.ts`, and `packages/client/ui-settings-models/src/client/store.ts` (19 files / 652 tests passed), `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `pnpm run test:bench:e2e-interactive` (49/49 passed: `Settings tab: Models (list ready)` 11.2 ms, `Composer: model list ready` 109.4 ms, `Stream: Send -> Stop button ready` 60.9 ms, `Stream: Stop click -> cancelled` 37.9 ms, 0 ms freeze).

### Responsive Stop cancellation, zero-copy prompt receipt scan, and Queue action feedback (`agent-loop`, `session-controller`, `ui-conversation`, `web-interaction-e2e`)

Eliminates stalled LLM stream cancellation, removes an O(N) full-session array allocation on the first prompt to a long resumed session, adds immediate UI busy feedback on Stop and Queue actions, and expands the offline 4-layer E2E benchmark with Queue enqueue / delete / steer gates:

- **Abort-racing LLM stream consumption (`packages/core/agent-loop/src/agent.ts`).** Replaces bare `for await (const chunk of stream)` with `nextChunkWithAbort(iterator, signal)` racing `iterator.next()` against `signal` (suppressing late rejections) and detaching `iterator.return(undefined)` on non-exhausted exit. A hung or slow-closing adapter can no longer keep a cancelled turn in `running` state after Stop is clicked.
- **Zero-copy `hasPromptRequest` scan (`packages/api/session-controller/src/commands.ts`).** Replaces `session.snapshotEvents(receipts.offset)` with an index loop calling `session.eventAt(SessionSeq(seq))` from `Number(receipts.offset)` to `session.seq`, avoiding an up to 897K-element array copy and V8 Major GC trigger on the first prompt to a long resumed session while preserving `receipts.messages` tracking across inherited events.
- **Immediate Stop and QueueDock visual feedback (`packages/client/ui-conversation/src/client/skeleton/{InputBar.tsx,InputBar.module.css}`, `packages/client/ui-conversation/src/client/queue/{QueueDock.tsx,QueueDock.module.css}`).** `InputBar` enters a local `stopping` state immediately on Stop click (`aria-busy="true"`, `data-stopping=""`, `disabled`, spinner) and clears it when `!running`, `sessionId` changes, or `promptError?.op === 'stop'` arrives. `QueueDock` tracks `{ id, kind }` in `busy` and sets `aria-busy="true"` and `data-queue-busy={kind}` on the active row while preserving the invariant that the row remains visible until the authoritative `inbox` projection updates.
- **Queue E2E benchmark gates (`benchmarks/web-interaction-e2e/web-interaction-e2e.bench.ts`).** Adds `Queue: enqueue while streaming`, `Queue: delete item`, and `Queue: steer item` 4-layer steps (`queueActionReadyMs: 600` budget) and checks `[data-stopping]` on Stop click (52/52 steps).

**Preservation rule.** Keep `nextChunkWithAbort` detaching `iterator.return()` and swallowing late rejections so hung adapters cannot stall cancellation or emit unhandled rejections; keep `hasPromptRequest` recording `receipts.messages.add(message.id)` before the `event.seq < session.inheritedEventCount` guard so reinserted copied messages are not misclassified; keep `QueueDock` rows visible until the authoritative `inbox` projection updates; keep `InputBar` re-enabling Stop when `promptError?.op === 'stop'` arrives.

**Focused verification.** 100% per-file coverage on `packages/core/agent-loop/src/agent.ts` and all edited paths in `packages/api/session-controller/src/commands.ts`, unit suites across `agent-loop`, `session-controller`, `input-bar.client.spec.tsx`, and `queue-dock.client.spec.tsx`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, `git diff --check`, and `pnpm run test:bench:e2e-interactive` (52/52 passed: `Stream: Send -> Stop button ready` ready 58.6 ms, `Queue: enqueue while streaming` ready 45.5 ms, `Queue: delete item` ready 24.5 ms, `Queue: steer item` ready 28.2 ms, `Stream: Stop click -> cancelled` fb 8.6 ms / ready 28 ms, 0 ms freeze).

### Long-session V8 heap residency governance (`window-resume` preservation + live resident-window trimming)

Eliminates multi-GB V8 heap accumulation on long compacted Sessions (e.g. 902K-event / 2.71 GB JSONL sessions with 368 compactions) by removing all three `materializePrefix()` callers that invalidated `window-resume` on resume/turn 1 and by trimming dead pre-compaction events in-place from live Sessions once durable checkpoints and JSONL flushes cover them:

- **Checkpointed `runtimeContext` projection and surface-only scan (`packages/core/agent-loop/src/{runtime-context.ts,agent.ts,index.ts}`, `packages/session/session-data-persisted/src/index.ts`).** Registers host-only checkpointed `runtimeContextProjectionDefinition` (`key: 'runtimeContext'`, `stateVersion: 1`, `stateSchema: z.boolean()`) in `AgentLoop`, wires optional `runtimeContextSeen?: () => boolean` through `LoopProjections`, and walks only `session.surface.nodes` newest-first in `RuntimeContextProjection` instead of `session.events` (avoiding `materializePrefix()`). Restores the `accepted.some(event => event.type === 'turn/start')` guard in `PersistedSessionDataService.tryOpenWindow`.
- **Checkpointed `skillCatalog` projection and surface-only scan (`packages/skill/tool-skill/{package.json,src/index.ts}`).** Registers `skillCatalogProjectionDefinition` (`key: 'skillCatalog'`, `stateVersion: 1`, `stateSchema: zod.boolean()`) on `sessionProjections` while preserving synchronous `ctx.tools.register(skillTool)` registration, and rewrites `catalogHistory()` to walk only `agent.session.surface.nodes` newest-first and read `catalogPublishedHandle.stateOf(agent.session)` otherwise.
- **Checkpointed `sessionLogDeepSeekAccepted` projection and pre-window persistence reads (`packages/session/session-log-deepseek/{package.json,src/index.ts}`).** Registers host-only checkpointed `sessionLogDeepSeekAcceptedProjectionDefinition` (`key: 'sessionLogDeepSeekAccepted'`, `stateVersion: 1`) sharing `foldAcceptanceEvent()` with the upload path, and reads pre-window pending event slices transiently via `sessionPersistence` (`readPreWindowSlice`) in `prepare()` instead of calling `materializePrefix()` on the live `Session`.
- **Live in-place resident-window trimming (`packages/session/session-persistence/src/handle.ts`, `packages/session/session-persistence-jsonl/src/{storage.ts,window.ts,index.ts}`, `packages/core/session-data/src/{data.ts,data-array.ts}`, `packages/session/session-data-persisted/src/data.ts`, `packages/core/session/src/session.ts`, `packages/core/session-store/src/{surface.ts,index.ts}`, `packages/session/session-projection-cache/src/index.ts`, `packages/api/session-controller/src/commands.ts`).** Exposes `flushedEventCount` and `createPrefixReader(count)` on `SessionHandle`/`JsonlSessionHandle` (and clears `state.primed` on `JsonlSessionHandle.close()`), adds `trimResidentPrefix` across `SessionData` → `ReadonlyPersistedSessionData` → `SurfaceManager.rebase` → `Session`, invokes `maybeTrimLiveResidentPrefix` right after durable checkpoint `put()` in `SessionProjectionCache` under validated Config thresholds `liveTrimMinResidentEvents` (default `4096`, `0` disables) and `liveTrimMinReclaimEvents` (default `1024`), wires `onMaterializePrefix` unconditionally on `Session` so post-trim cold prefix reads remain transparent, and guards `SessionCommandController.hasPromptRequest` when `receipts.offset < session.firstResidentSeq`.

**Preservation rule.** Keep `runtimeContext`, `skillCatalog`, and `sessionLogDeepSeekAccepted` registered as checkpointed `sessionProjections` and never scan `session.events` backwards from `0` in per-turn hooks; keep `PersistedSessionDataService.tryOpenWindow` requiring a `turn/start` in the accepted tail; only allow `trimResidentPrefix` when `newBase` is already flushed (`flushedEventCount >= newBase`) and covered by durable projection checkpoints + `createPrefixReader(newBase)`; keep `data.onMaterializePrefix` attached unconditionally on `Session` so any caller requiring cold history after a live trim still materializes safely.

**Focused verification.** 100% per-file coverage on `packages/core/agent-loop/src/runtime-context.ts`, `packages/skill/tool-skill/src/index.ts`, and `packages/session/session-log-deepseek/src/index.ts`, unit suites across `agent-loop`, `tool-skill` (plus `tool-document`, `skill-office`, `creation-recommendations`), `session-log-deepseek`, `session-persistence-jsonl`, `session-data-persisted`, `session-store`, and `session-projection-cache`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, `git diff --check`, and `pnpm run test:bench:e2e-interactive` (52/52 passed: `Queue: enqueue` ready 33.2 ms, `Queue: delete` ready 25.7 ms, `Queue: steer` ready 28 ms, `Stream: Stop click -> cancelled` fb 7.3 ms / ready 29.4 ms, 0 ms freeze).

### Staged image/file upload survival across idle Session eviction and Host restarts

Fixes the bug where an uploaded image or file could be sent immediately after upload, but waiting before sending (past `idleSessionRetentionMs` = 60 s or across a Host restart) failed with `FILE_NOT_STAGED` (`文件尚未上传成功，请重新添加后再试`) and left the composer chip stuck in `ready` state requiring deletion and re-upload:

- **Residency-eviction receipt parking and in-flight upload protection (`packages/client/file-upload/src/index.ts`, `packages/api/session-controller/src/{agent.ts,index.ts}`).** Tracks active per-Session upload storage operations (`hasInFlightUpload`) so `ApiSessionAgentController.evictIdleAgent` defers and reschedules idle eviction while an upload is streaming/normalizing. Before a residency eviction disposes an idle Session, `evictIdleAgent` parks uncommitted staged receipts (~150 bytes of metadata; bytes remain durable in `ctx.attachments`) via `FileUploads.parkResidencyReceipts(session)` (restoring them if disposal throws) and `adoptHandle` reattaches them via `restoreResidencyReceipts(agent)` on resume. Non-residency disposals discard any parked receipts (`discardParkedReceipts`), and cross-Session object isolation for live Sessions remains unchanged.
- **Client-side automatic re-stage and single retry on `FILE_NOT_STAGED` (`packages/client/ui-conversation/src/client/service.ts`).** When `sendSession` receives `session/attachment-invalid` with `reason: 'FILE_NOT_STAGED'` (for example after a Host restart that cleared Host memory) while browser `File` drafts remain live, it automatically re-uploads those staged drafts via `restageDraftAttachments()` and retries the prompt once with fresh receipts; if re-upload fails, `fileUploads[id]` transitions to `status: 'error'` so the composer exposes one-click Retry instead of leaving a dead `ready` chip.

**Preservation rule.** Keep `FileUploads.stagedFiles` keyed by `WeakMap<Session, ...>` so concurrent or independently created `Session` instances with identical ids remain isolated; park only uncommitted receipts (`requestId === undefined`) on residency eviction and clear parked receipts on non-residency disposal and plugin teardown; retry `FILE_NOT_STAGED` at most once per `sendSession` call and never re-upload a draft that was already released or aborted.

**Focused verification.** 100% per-file coverage on `packages/client/file-upload/src/index.ts`, unit suites across `packages/client/file-upload/tests/`, `packages/api/session-controller/tests/{commands-upload-file,agent-residency,controller,list-scheduling}.host.spec.ts`, and `packages/client/ui-conversation/tests/{service-orchestration,input-bar}.client.spec.tsx`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, and `git diff --check`.

### Host-side millisecond model catalog cache, SWR, and per-provider timeout fallback

Keeps model-list opening at millisecond latency across page reloads, new tabs, Settings → Models, and transient upstream stalls without hiding explicit configuration changes:

- **Event-invalidated Host catalog cache, startup warm-up, SWR, and per-provider timeout fallback (`packages/api/settings-controller/src/{models.ts,index.ts}`).** Extends `ModelControllerConfigSchema` with validated `catalogCacheTtlMs` (default `300_000` ms, `0` disables caching) and `catalogStaleFallbackMs` (default `150` ms, `0` disables early fallback), forwarded by `SettingsController`. `ModelController` pre-warms the catalog on startup when providers are already registered, serves fresh hits synchronously with live `agentDefaultModel.currentSelection()` stamping, serves TTL-expired hits immediately via stale-while-revalidate while deduplicating one background refresh, listens to `llm/adapters-updated`, `llm/models-updated`, `settings/document-updated`, `credentials/record-updated`, and `credentials/reference-updated` to mark the cache dirty (returning live results when fast or falling back to the cached catalog after `catalogStaleFallbackMs` while finishing in the background), and substitutes a registered provider's last-known-good `ModelProviderGroup` when a previously healthy provider hits `ProviderCatalogTimeoutError` (pruning unregistered providers on every build).
- **Production Web launch tuning (`fork-runtime/web/perf.patch.yml`).** Configures `settings-controller` with `catalogProviderTimeoutMs: 3000`, `catalogCacheTtlMs: 300000`, and `catalogStaleFallbackMs: 150` so even a cold stalled provider settles within 3 s while warmed reads answer in milliseconds.

**Preservation rule.** Always stamp `catalog.default` from `ctx.agentDefaultModel.currentSelection()` on cached returns; only substitute `lastKnownGroups` on `ProviderCatalogTimeoutError` (never on non-timeout errors or unregistered providers); keep `initializeDefaultModel()` reading live; keep `catalogCacheTtlMs: 0` disabling all caching.

**Focused verification.** 100% per-file coverage on `packages/api/settings-controller/src/models.ts` (`models.host.spec.ts` 14/14), `run-oxlint.ts` (0 warnings, 0 errors), `verify-export-jsdoc.ts`, `pnpm run build:artifacts`, `pnpm run build:check`, `pnpm run test:bench:e2e-interactive`, and `git diff --check`.

### Launcher queue bridge plugin (`fork-plugins/dsh-plugin-launcher-bridge`)

Bridges queued external Launcher executions (build / test / arbitrary CLI commands coordinated over Blackboard V1) into native DSH `ctx.jobs` background jobs without letting an Agent spoof its session identity or waking the Agent while queued or executing:

- **Trusted `ctx.shellEnv` session ticket injection (`fork-plugins/dsh-plugin-launcher-bridge/src/index.js`).** Registers a `shellEnv` contributor injecting `DSH_LAUNCHER_CALLBACK_URL` and an HMAC-SHA256 signed `DSH_LAUNCHER_SESSION_TICKET` bound strictly to `execution.agent.session.header.id` (signed with a persisted `0600` secret file so tickets survive Host restarts). Because `dshEnv` is applied last and inherited `DSH_*` vars are scrubbed by subprocess execution, Agents cannot supply or spoof another session id.
- **Loopback `/start`, `/finish`, and `/health` ingress onto `ctx.jobs`.** `/start` verifies the ticket, resolves/resumes the owning Agent without waking it, and starts a `kind: 'launcher'` job on `ctx.jobs` that tails Launcher's log file (`JobOutputSource` + `spillPath`) and forwards `ctx.jobs.kill()` cancellations to Launcher's loopback `cancelUrl`. `/finish` settles that job idempotently (including restart-recovery when the Host restarted mid-execution) so `tool-jobs` wakes an idle Agent or injects into a busy Agent identically to native background jobs.
- **Profile build wiring (`scripts/fork-plugins-build.ts`, `scripts/fork-plugins-build.spec.ts`).** Registered as `launcher-bridge` (`builder: 'copy'`) so `build.cmd` automatically stages and links it into the Web profile alongside `simflow-relay`.

**Preservation rule.** Never accept an unsigned `sessionId` parameter on `/start` or `/finish`; enforce loopback-only remote addresses and loopback-only `cancelUrl` hosts; keep `/start` silent (no `agent.followup` or `agent.send`) so only `/finish` settlement via `ctx.jobs` wakes the owning Agent; pass the real `dsh-jobs` `JobSpec` fields (`owner: owner.id`, `output`, `run()`) and settle locally when `cancelUrl` forwarding fails so owner teardown never hangs.

**Focused verification.** `node --import ./test/register.mjs --test test/bridge.test.mjs` (4/4 passed against real `@deepseek-ai/dsh-jobs-local`), live cross-process Launcher `queue_worker.py` ↔ `launcher-bridge` E2E, `vitest run scripts/fork-plugins-build.spec.ts`, `pnpm run build:check`, and `git diff --check`.

### Antigravity ACP 512K subscription alignment & false/premature compaction fixes (`fork-plugins/dsh-llm-antigravity-acp`)

Vendors `dsh-llm-antigravity-acp` (based on upstream `0.4.0`, cohort-pinned to `0.3.0-rc.1` as `0.4.0-dsh030rc1.1`) into `fork-plugins/` so `build.cmd` stages and links it into the Web profile with compliant 512K subscription alignment and fixes for false and premature compaction:

- **512K subscription alignment & compliant defaults (`src/preflight.js`, `src/config.js`, `src/accounts.js`, `fork-runtime/web/portable-profile.patch.yml`).** Raises `LOCKED_CONTEXT_WINDOW` from `256_000` to `512_000` (matching Google Antigravity's official 512K subscription ceiling so DSH no longer compacts prematurely around ~204K), keeps `DEFAULT_SEEDED_CONTEXT_WINDOW = '512K'` and defaults `autoPatch: false` so the official `agy` binary is never modified, does not promote nominal ACP `usage_update.size` (1M) above the real 512K ceiling, and injects `AGY_CLI_AUTO_COMPACT_OVERRIDE=500K` (when not explicitly overridden per account) so `agy` does not silently auto-compact before DSH's 80% threshold (~409K).
- **False `CONTEXT_WINDOW_EXCEEDED` error-mapping fix (`src/runtime.js`).** Checks Go/RPC cancellation (`context canceled` -> retryable `TRANSPORT`) and timeouts (`context deadline exceeded` -> `TIMEOUT`) before context-overflow matching, and replaces the overly broad `/context/i` matcher with explicit context-window/length overflow patterns so transient timeouts and cancellations never trigger `compaction-basic`'s emergency `retainTokens = 0` compaction.
- **Prune-tolerant ACP prefix reuse (`src/acp-session.js`, `src/runtime.js`).** Keys `tool` messages in `knownIds` by stable `tool:<toolCallId>` (while staying backwards-compatible with legacy raw seq ids in `session-index.json`) so in-place `compaction/prune` replacements by `@deepseek-ai/dsh-compaction-tool-result-pruner` no longer invalidate a warm ACP session's KV cache or force a cold rebuild.
- **Lossless compaction replay & multi-chunk ACP feeding (`src/history.js`, `src/runtime.js`).** Pins the latest `compact-checkpoint` (`<compacted-summary>`) at the head of `<dsh_history>` so it is never dropped; progressively condenses older `<tool_result>` / `<tool_call>` payloads before ever evicting `<user>` or `<assistant>` prose; and when a rebuilt history (such as `purpose: 'compaction'` or a large retained post-compaction tail) exceeds the unmodified `agy` single-`USER_INPUT` ceiling (`LOCKED_REPLAY_BUDGET_BYTES = 160_000`), `replayPromptChunks()` splits it into ordered `<= 140 KB` prelude chunks (splitting single oversized segments on line/UTF-8 boundaries) fed silently via `feedReplayPreludes()` with permission rejection, abort handling, and cursor re-pinning before the final streamed turn.
- **OAuth client credentials removed from source (`src/cloudcode.js`).** The optional `quotaSource: 'cloudcode'` token refresh now reads OAuth client id/secret pairs from `DSH_ANTIGRAVITY_OAUTH_CLIENT_ID` / `DSH_ANTIGRAVITY_OAUTH_CLIENT_SECRET` (and `_2` variants) instead of embedding Google OAuth credentials in the repository.

**Preservation rule.** Keep `autoPatch: false` by default and never promote nominal ACP `usage_update.size` above the official 512K subscription ceiling; always classify `context deadline exceeded` as `TIMEOUT` and `context canceled` as `TRANSPORT` ahead of `CONTEXT_WINDOW_EXCEEDED`; never drop a `compact-checkpoint` message during replay truncation; keep each replay prompt chunk below `LOCKED_REPLAY_BUDGET_BYTES` when `agy` is unmodified; keep `conv.opening = true`, `conv.replayingPrelude = true`, and `conv.turn = undefined` during prelude chunks; and keep `AGY_CLI_AUTO_COMPACT_OVERRIDE` user-overridable via `accounts[].env`.

**Focused verification.** `node --import ./test/register.mjs --test test/compaction-replay.test.mjs`, `vitest run scripts/fork-plugins-build.spec.ts`, `run-oxlint.ts`, `verify-export-jsdoc.ts`, `pnpm run build:check`, and `git diff --check`.

### Large-session compaction stability & Antigravity multi-generation usage accuracy

Fixes three long-session failure modes observed in production sessions (`session-4c235ac8` and `session-542e4881`):

- **Overflow-safe prefix prepending (`packages/core/session-store/src/index.ts`).** Replaces `this.log.splice(0, 0, ...prefix)` in `materializePrefix()` with `const tail = this.log.splice(0)` and explicit `for` loops so materializing >100k events never hits V8's argument-count `Maximum call stack size exceeded`.
- **Early lock-boundary termination & futile lone-checkpoint guard (`packages/compaction/compaction-basic/src/{region.ts,index.ts}`).** `inspectCompactionEntryState()` / `assertCompactionInactive()` stop scanning backwards once both open-turn and compaction-entry states are known (treating `compaction/end` and `session/end-seed` as settled lock boundaries) instead of materializing huge trimmed prefixes. `isFutileCheckpointOnlyRange()` stops `compactPressure()` from repeatedly re-summarizing a lone `compact-checkpoint` node when even deleting it entirely cannot drop below threshold (`totalTokens - node.tokens >= thresholdTokens`), letting the next model call proceed and refresh the `token-meter` anchor.
- **Surviving-generation usage reporting (`fork-plugins/dsh-llm-antigravity-acp/src/runtime.js`).** In `summarizeStepBatchUsage()`, multi-generation batches take `lastStep.outputTokens`, `lastStep.thoughtTokens`, and `lastStep.streamSeconds` rather than summing discarded/aborted internal retries (which previously injected phantom 256K output tokens into `token-meter`).

**Preservation rule.** Never use variadic `splice(0, 0, ...prefix)` on unbounded session prefixes; keep `compaction/end` and `session/end-seed` as settled lock boundaries in `inspectCompactionEntryState()`; only treat a single-node `compact-checkpoint` range as futile when `measurement.totalTokens - node.tokens >= thresholdTokens` (never skip genuinely oversized checkpoints that can compress below threshold); and never sum discarded generation outputs into surviving step usage.

**Focused verification.** `node --import ./fork-plugins/dsh-llm-antigravity-acp/test/register.mjs --test ./fork-plugins/dsh-llm-antigravity-acp/test/*.test.mjs` (10/10), `vitest run packages/compaction/compaction-basic/tests packages/core/session-store/tests/session.spec.ts` (269/269, 100% coverage on modified files), `run-oxlint.ts`, `verify-export-jsdoc.ts`, `tsx scripts/build.ts --scope typecheck` (5/5), and `git diff --check`.

### Configurable initial visible Sessions per Workspace (`packages/client/ui-workspace`)

Replaces the hardcoded 5-row per-Workspace sidebar watermark with a live-synced Host preference (`initialVisibleSessions`, default `5`, `0` = expand all):

- **Host Config & General → Display setting (`src/{defaults.ts,types.ts,index.ts}`, `src/client/{SessionLimitSettingsRow.tsx,SessionLimitSettingsRow.module.css,index.ts,locales.ts}`).** Declares `initialVisibleSessions: z.natural().default(5).volatile()` on `ui-workspace` `Config` and registers `SessionLimitSettingsRow` into `settings.general.group.display.item` (all 8 locales) via `configForms`.
- **Sidebar watermark wiring (`src/client/rows/WorkspaceBrowser.tsx`, `src/client/contract/slots.ts`).** Maps `0` to `Infinity` (showing all Sessions with no overflow button), uses positive values for both the initial row count and **Show more** step size, and resets transient watermarks immediately when the setting changes.

**Preservation rule.** Keep `DEFAULT_INITIAL_VISIBLE_SESSIONS = 5` as the schema default and `0` mapped to `Infinity`; reset transient per-group watermarks when `baseWatermark` changes so live edits take effect immediately.

**Focused verification.** `vitest run packages/client/ui-workspace/tests` (613/613, 100% coverage on `defaults.ts`, `index.ts`, and `SessionLimitSettingsRow.tsx`), `run-oxlint.ts`, `verify-export-jsdoc.ts`, `verify-client-ui-i18n.ts`, `verify-package-dependencies.ts`, `verify-translation-pairing.ts`, `tsx scripts/build.ts --scope typecheck` (5/5), and `git diff --check`.

### Model selector loading stall & Host main-thread freeze fixes

Fixes two responsiveness issues observed in long-running Web sessions:

- **Model selector stuck on `正在加载模型…` (`fork-runtime/web/perf.patch.yml`, `packages/session/session-projection-cache/src/index.ts`, `packages/api/session-controller/src/control.ts`, `packages/client/ui-model-selection/src/client/{directory.ts,service.ts}`).** Removes `modelSelection` from `perf.patch.yml`'s `listProjectionExcludeKeys` and retains `'modelSelection'` (~100 bytes) in `LIST_HINT_KEYS` during retention compaction so cold and window-first opens carry the saved model immediately. Broadcasts summary projections on `session/created` for resumed non-empty Sessions in `SessionControlController` so already-lightened historical Sessions automatically push `modelSelection` once background activation completes. In `ModelDirectory`, newly mounted Sessions opened while `catalog.status === 'refreshing'` resolve their initial `current` from the retained catalog, and `opening-absent` / `unavailable` projections leave `'loading'` whenever a retained catalog exists (even during a refresh) and trigger `requestExactProjections()` on demand in `load()`.
- **10s+ stalls on queue enqueue/steer/delete & direct send/recall (`fork-runtime/web/perf.patch.yml`, `packages/session-query/session-query/src/index.ts`, `packages/subprocess/subprocess-local/src/{spawn.ts,windows-inspector.ts}`, `packages/feedback/message-feedback/src/message-feedback-projection.ts`, `fork-plugins/dsh-context/src/host/{index.ts,overview.ts,backfill.ts,overviewCache.ts}`).** Restates `idleSessionRetentionMs: 600000` under `session-controller.config` in `perf.patch.yml` (previously wiped back to 60 s, evicting and cold-resuming active large Sessions every minute). Switches `SessionQueryService.readWindow()` to `cachedSnapshotAsync()`. Moves normal-runtime Windows `taskkill` tree signalling in `subprocess-local` to non-blocking `spawn()` and bounds synchronous exit/inspector `spawnSync('taskkill')` with a 2 s timeout so hung process trees cannot freeze the Host main thread for 12–17 s. Stops `dsh-context`'s `onChange` from firing `overview.warm()` every 100 ms while a background backfill pass is running (coallescing at 2 s once idle/paused), stops `overview.ts` cold wake-ups from rewriting all unchanged cached shards (182 MB) during prune saves, enforces `coldFoldMaxLogBytes` in `backfill.ts`, avoids `coldSnapshot()` write-back into `session_projcache` when `ownCache` + `sliceFaces` are active, streams `overviewCache.probe()` at concurrency 2, raises `overviewCache` batching (`DEFAULT_DEBOUNCE_MS = 15_000`, `DEFAULT_MAX_PENDING_RECORDS = 1024`), prevents `overview.ts` / `overviewCache.ts` from clobbering `backfill`'s durable `identity` back to `null` (which caused an eternal 42k-session re-fold + 188 MB/min shard-rewrite GC storm), restricts `overview.ts` 64-shard `prune` scans to initial load or actual deletions instead of every 20 s idle wake-up, and replaces `messageFeedbackProjection`'s $O(N)$ `targets.includes()` scan with a `WeakMap`-backed `Set` index.

**Preservation rule.** Keep `idleSessionRetentionMs: 600000` restated in `fork-runtime/web/perf.patch.yml` and keep `modelSelection` out of `listProjectionExcludeKeys` and inside `LIST_HINT_KEYS`; keep `SessionControlController` broadcasting summary projections on resumed non-empty `session/created`; never revert `readWindow()` to synchronous `cachedSnapshot()` when `cachedSnapshotAsync` is present; keep runtime Windows `taskkill` non-blocking and sync `taskkill` timeout-bounded (`2_000` ms); keep `ModelDirectory.load()` as the on-demand trigger for `requestExactProjections()` (never on mount) and never bounce `opening-absent` sessions back into `loading` during a catalog `refreshing` cycle; keep `messageFeedbackProjection` using a `WeakMap<readonly string[], Set<string>>` index for O(1) duplicate checks; and keep `dsh-context` skipping `overview.warm()` while backfill is running, pruning only on initial cold load (`prunedOnce`) or actual deletions, saving only `dirty + rebuiltIds`, reloading `workerFolded`/ownCache-only sessions together with their durable `identity` and deleting them from `dirty`, never letting `overviewCache.writeShard()` overwrite an existing non-null `identity` with `null` at the same `asOfSeq` and `versions`, batching shard writes (`DEFAULT_DEBOUNCE_MS = 15_000`, `DEFAULT_MAX_PENDING_RECORDS = 1024`), enforcing `coldFoldMaxLogBytes` before `readColdLog()`, avoiding `coldSnapshot()` write-back into `session_projcache` when `ownCache` + `sliceFaces` are active, marking ownCache-only sliced folds with `viaWorker = true`, and streaming `overviewCache.probe()` at read concurrency 2.

- **Client frame coalescing, empty-draft reflow guard, and Host libuv threadpool sizing (`packages/api/session-controller/src/client/sessions/manager.ts`, `packages/client/ui-conversation/src/client/skeleton/InputBar.tsx`, `fork-runtime/web/host-process.mjs`).** Passes `frame = true` (`markFrameDirty()`) on Host-pushed `handleSessionAdded`/`Removed`/`Status`/`Activity` mutations in `SessionManager` (cutting 120-subagent burst React commits from 395 to 79 and main-thread JS time from 664 ms to 176 ms), skips `revealDraftSelection(scrollRef)` when `draft === ''` in `InputBar.tsx` to avoid a synchronous layout read on empty-composer session switches, and defaults `UV_THREADPOOL_SIZE` to `min(16, max(4, availableParallelism()))` in `host-process.mjs` so concurrent zstd/fs work does not starve interactive writes behind Node's 4-thread pool (without changing `run.cmd` byte offsets).

- **`dsh-context` `desktopFiles` RPC migration and `antigravity-acp` mid-stream `INVALID_ARGUMENT` / gRPC notice classification (`fork-plugins/dsh-context/src/client/dshFaces.ts`, `fork-plugins/dsh-llm-antigravity-acp/src/conversation.js`).** Updates `dshFaces.ts` from retired `session/canOpenWorkspacePath` / `session/openWorkspacePath` to `desktopFiles/canOpen` / `desktopFiles/open` (eliminating the browser F12 HTTP 404 on every Context tab open), and extends `classifyAgentNotice()` to convert `agy`-streamed `⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.`, `⚠ INTERNAL`, `⚠ UNAVAILABLE`, `⚠ DEADLINE_EXCEEDED`, and discarded-generation notices into retryable `LlmError` (`TRANSPORT`/`SERVER`/`TIMEOUT`) instead of committing the warning text as a completed assistant reply.

**Preservation rule (continued).** Keep Host-pushed `SessionManager` list events coalesced through `markFrameDirty()`, keep `InputBar.tsx` skipping `revealDraftSelection` on empty drafts, and keep `host-process.mjs` sizing `UV_THREADPOOL_SIZE` when unset while preserving explicit user overrides. - **Retiring-tenant MCP teardown grace, deferred Host/ACP disk hygiene, binary `FrameTables` backwards paging, and stable `dsh-agent-teams` polling targets (`fork-plugins/dsh-llm-antigravity-acp/src/{mcp-bridge,runtime,acp-logs}.js`, `fork-runtime/web/{temp-hygiene,host-process}.mjs`, `packages/session/session-persistence-jsonl/src/{frame-table,window,index}.ts`, `fork-plugins/dsh-agent-teams/src/client/{activity-monitor.ts,WorkspaceActivity.tsx,ActivityPanel.tsx}`).** Keeps closed ACP tenant credentials in a 15s notification-only grace map so `notifications/cancelled` and `DELETE` return 202/200 instead of 401; prunes expired dead-PID `%TEMP%/dsh-{subprocess,spill}-*`, `acp.log.<pid>`, excess `report.*.json`, >32 MiB ndjson diagnostics, and expired `memory-runs` asynchronously after Host startup; routes zstd `readWindow({ beforeSeq })` through binary `FrameTables.rangeOutcome()` before `.window-index.json` so active giant sessions avoid full-file rebuilds; and stabilizes per-session `dsh-agent-teams` monitor targets so unrelated-session updates do not abort in-flight `/state` polls.

Keep `dsh-context` targeting `desktopFiles/canOpen`/`desktopFiles/open`, and keep `antigravity-acp` intercepting transient `agy` `⚠` gRPC/generation notices into retryable `LlmError` without misclassifying unrelated `INVALID_ARGUMENT` details. Also keep `FrameTables.rangeOutcome()` ahead of `.window-index.json` for zstd backwards paging, keep the retiring-tenant notification-only grace window, keep deferred Host/ACP disk hygiene preserving live PIDs, keep `selectSessionMonitorTargets()` reference-stable, keep Chat history-prepend backup anchoring (`beginHistoryPrepend('reading')`, `preserveHistoryPrepend()`, `clearHistoryScrolling()`, and `headChanged || historyConsumed` gating) intact, keep `readJsonlPrefixFileSync()` streaming bounded chunks, keep `messageFeedback` v2 omitting unbounded `targets`, keep `storage-json` rename retry / orphan `.tmp` sweep and periodic write-gated `SessionProjectionCache` compaction, and keep disposed `Agent`/`Session` strong-map retention guards intact.

Also keep the DSH tool reliability fixes:
- `packages/subprocess/subprocess-local/src/output.ts`: `decodeUtf8Tail()` skips orphaned UTF-8 continuation bytes after head-trimming so `pwsh`/`job_output` tails never emit leading `U+FFFD`.
- `packages/schedule/tool-schedule/src/index.ts`: `schedule_list` previews prompts over 240 chars (`listPromptPreview()`) while keeping `schedule_view` full and `LIST_DESCRIPTION` schema-compatible.
- `packages/session-query/tool-session-list/src/list.ts`: passes `{ excludeSubagentSessions: true }` to `ctx.sessionQuery.listSessions()` to avoid scanning tens of thousands of subagent sessions.
- `packages/api/tool-session-message/src/{status,index}.ts`: offline `message_status` tries `ctx.sessionQuery.readWindow()` (`deriveSessionMessageStatusFromWindow()`) before falling back to full-log materialization.
- `packages/fs/tool-fs-search/src/{glob,index}.ts`: local `glob` omits single-threaded `rg --sort=modified` and sorts matched paths via bounded parallel `stat` (`sortLocalPathsByMtime()`), prunes Unicode/`**`/explicit-`path` literal prefixes within the 8 KiB budget, and skips `GLOB_HEAVY_EXCLUDES` unless explicitly named.
- `packages/fs/tool-fs-search/src/{search-core,glob,grep,index}.ts`: caps local ripgrep worker threads via configurable `ripgrepThreads` (`--threads=4` default) and caps local `stat` sorting at 16 concurrent calls so broad searches cannot saturate host CPU/disk; normalizes Windows `\` separators in `glob.pattern` and `grep.{include,exclude}`; scopes relative slash-containing `glob` patterns beneath explicit `path` (`scopePatternToPath`, anchoring relative paths with full subtree pruning and `**/`-scoping absolute/parent paths); appends resolved `workdir` to `SEARCH_FAILED` exit diagnostics; and adds optional `exclude`, `caseInsensitive`, `fixedStrings`, `hidden`, and `noIgnore` parameters to `grep` while preserving VCS excludes and heavy build-cache excludes.
- `packages/shell/tool-pwsh/src/{recursive-guard,index}.ts`: blocks unbounded recursive filesystem queries on drive roots or volume-verified high-volume artifact/cache trees (self or 1–2 level heavy dirs confirmed via bounded parallel `opendir` probe against configurable `heavyDirectoryEntryThreshold`, default 4000, with quote/comment masking, `(Join-Path ...)` resolution, `cmd /c dir /s` unwrapping, and `findstr /s` path extraction) unless explicitly overridden with `# dsh-allow-broad-recurse`, and disables timeout auto-background promotion for recursive search commands (`promoteSearchOnTimeout: false` default).
- `packages/jobs/tool-jobs/src/index.ts`: monitors running owned background jobs with configurable `longRunningWarnAfterMs` / `longRunningWarnRepeatMs` (both default 30 minutes) to wake/inject an activity-diagnosed check-in asking the owning agent whether to keep or `job_kill` the job.
- `fork-plugins/dsh-llm-antigravity-acp/src/{tool-bridge,runtime}.js`: `omissionMarker()` stops referencing unavailable `mcp_dsh_read`/`mcp_dsh_grep` in `native` `engineMode`, and `boundWebSearchText()` preserves all `web_search` URLs by water-filling per-source excerpts within `MAX_BRIDGE_RESULT_BYTES`.
- `fork-plugins/dsh-llm-antigravity-acp/src/markdown-normalize.js`: `MarkdownFileUriNormalizer` rewrites `file://` URIs to DSH `<local-path>` destinations and automatically promotes plain local image links (`[label](file:///.../shot.png)`, `[label](<D:/.../shot.png>)`, `[label](D:/.../shot.png)`, `[label](</.../shot.png>)`, without `#fragment`) to inline Markdown images (`![label](<path>)`) across arbitrary streaming chunk boundaries, while preserving already-`!` images, nested `[![img](...)](...)`, escaped `\[`, `#L` fragments (e.g. `icon.svg#L10`), non-image files, remote HTTP(S) URLs, and code spans/fences.
- `fork-plugins/dsh-llm-antigravity-acp/src/{conversation,runtime}.js`: `pumpStep()` buffers leading whitespace before opening a `text` block so whitespace-only `end_turn` responses (such as a lone `"\n"` after thinking) no longer bypass `EMPTY_RESPONSE` and end turns prematurely; instead, `runtime.js` sends one in-place warm continuation (`continueAfterEmptyEndTurn`, preserving the warm ACP session KV cache) and escalates to `EMPTY_RESPONSE` if the continuation still yields no non-whitespace text or tool calls.
- **Off-main-thread image acceleration (`packages/attachment/attachment/src/index.ts`, `packages/attachment/attachment-local/src/{preview-worker-pool.ts,index.ts}`, `packages/api/session-controller/src/{media-references.ts,index.ts,client/contract/session.ts,client/sessions/session.ts}`, `packages/host/webserver/src/index.ts`, `packages/util/workspace-path/src/index.ts`, `packages/client/ui-primitives/src/client/markdown/{MarkdownDelegate.tsx,render.tsx}`, `packages/client/ui-chat/src/client/chat/ChatView.tsx`, `packages/client/ui-conversation/src/client/conversation/historical-images.ts`, `packages/client/ui-attachment/src/MessageImage.tsx`).** Adds an authenticated immutable binary `GET|HEAD /api/attachment` route and optional `?preview=1&w=<width>` mode on `/api/file` backed by a `node:worker_threads` `ImagePreviewWorkerPool` (sharp with `cache(false)`, `concurrency(2)`, transferable `ArrayBuffer` replies, 48 MiB memory LRU, and disk `.webp` preview cache), skips Express gzip on `image/*`/`video/*`/`audio/*` and `/session/attachment`, wires `SessionFace.attachmentUrl()` so `HistoricalImageCache` resolves durable `sha256:` attachments directly into browser-cached HTTP URLs (bypassing `MAX_CONCURRENT_READS=3` + JSON/base64/gzip + main-thread `base64ToBytes`), renders downscaled WebP previews inline (`w=256/512` for `MessageImage`, `w=1200` for Markdown images and hover cards) with full lossless originals in `ImageLightbox` and automatic fallback/retry on error, and fixes `HistoricalImageCache`'s `Blob` subarray slice (`stored.data` instead of `stored.data.buffer`).
- **Host & Browser worker-pool offloading (`packages/client/ui-primitives/src/client/{diff-rows.ts,DiffBlock.tsx,ReadBlock.tsx,markdown/{CodeBlock.tsx,highlight.ts,code-worker.ts,code-worker-client.ts,asset-imports.d.ts}}`, `packages/client/ui-primitives/tsdown.config.ts`, `packages/attachment/attachment-local/src/{preview-worker-pool.ts,index.ts}`, `packages/session/session-persistence-jsonl/src/{decode-log.ts,decode-worker.ts,decode-worker-pool.ts,index.ts}`, `packages/session-query/session-query-sqlite/src/{sqlite-worker-ops.ts,sqlite-worker.ts,sqlite-worker-client.ts,index.ts}`, `packages/storage/storage-sqlite/src/{unit.ts,sqlite-worker-ops.ts,sqlite-worker.ts,sqlite-worker-client.ts,index.ts}`, `scripts/check-workspace-constraints.ts`).** Offloads five CPU/SQLite-heavy paths off main threads with transparent fallbacks: (1) a Rolldown-inlined 2-worker browser `CodeWorkerPool` running Shiki syntax highlighting (`>= 1 KiB`) and Myers `structuredPatch` diffs (`>= 2 KiB`) with LRU caching and per-worker grammar transfer; (2) `LocalAttachmentStore` image upload normalization / SHA-256 (`saveImage`/`saveImages`/`validateImage`) and model-request image transcoding (`readImageRequest`) for `>= 64 KiB` images via `ImagePreviewWorkerPool`; (3) `JsonlDecodeWorkerPool` (`lib/decode-worker.cjs`) offloading Zstandard decompression and JSONL `JSON.parse` cold reads (`256 KiB`–`2 MiB` zstd / `8 MiB` plain, `shouldOffloadFullDecode`) and tail windows (`256 KiB`–`32 MiB`, `shouldOffloadTailWindow`), keeping giant full-log reads on the cooperative 16 ms in-process decoder so V8 structured-clone transfer across `MessagePort` cannot spike native `ArrayBuffer` memory or stall the Host main thread; (4) `SqliteSearchWorkerClient` (`lib/sqlite-worker.cjs`) moving all file-backed `node:sqlite` FTS5 indexing transactions and `MATCH` queries off the Host event loop; and (5) `SqliteStorageWorkerClient` (`packages/storage/storage-sqlite/lib/sqlite-worker.cjs`) moving all file-backed SQLite KV storage transactions, writes, and `JSON.parse` reads off the Host event loop while preserving `StorageError`, `AggregateError`, SQLite `errcode`, and `__proto__` own-property keys.
- **Sidebar search autofill guard & subscriptions password-field isolation (`packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx`, `fork-plugins/dsh-plugin-subscriptions/src/client/SubscriptionsSection.tsx`).** Marks the collapsed sidebar search `<input>` `readOnly={!searchExpanded}` with `name="dsh-session-search"`, `autoComplete="off"`, `autoCorrect="off"`, `autoCapitalize="off"`, and `spellCheck={false}` (still focusable synchronously on click), and wraps the Qwen API key input and proxy settings modal in `SubscriptionsSection.tsx` inside `<form autoComplete="off">` with `autoComplete="new-password"` on password inputs so browser password managers cannot pair an unowned settings password input with the hidden sidebar search box and silently filter the session list to "No matching sessions".
- **Non-materializing live reads, GC/projection heap reduction, and end-to-end image responsiveness (`packages/core/session-data/src/data.ts`, `packages/session/session-data-persisted/src/data.ts`, `packages/session-query/session-query-sqlite/src/index.ts`, `packages/session-query/session-query/src/{index,corpus}.ts`, `packages/feedback/message-feedback/src/index.ts`, `packages/session/session-title/src/index.ts`, `fork-plugins/dsh-agent-teams/src/{members,harness-compat}.ts`, `fork-runtime/web/perf.patch.yml`, `packages/session/session-turn-outline/src/projection.ts`, `packages/session/session-projection/src/index.ts`, `packages/client/ui-primitives/src/client/{ImageLightbox.tsx,image-drag.ts,markdown/render.tsx}`, `packages/client/ui-attachment/src/MessageImage.tsx`, `fork-plugins/dsh-plugin-subscriptions/src/client/{ImageGenerateToolview.tsx,ImageGallery.tsx}`, `packages/attachment/attachment-local/src/{preview-worker-pool.ts,index.ts}`).** Overrides `ReadonlyPersistedSessionData.readEvents()` and `fork()` to read pre-window slices asynchronously from `handle.read()` without invoking `materializePrefix()` or inflating live `events`/`Session.log`; switches `session-query-sqlite` (`observeLive`), `session-query` (`_liveEventWindow`, `sourceLive`, `snapshotLive`), `message-feedback` (resident-tail first), and `session-title` (`runProvider`) to non-materializing `readEvents()`; short-circuits `dsh-agent-teams` `ownSubagentDescriptor()` for root sessions and folds from the `subagent` projection while clamping `findOwnSessionEvent()` to `firstResidentSeq`; caps `session-projection-cache.maxRetainedBytes` at 48 MiB in `perf.patch.yml`; adds per-entry `WeakMap` structural sharing in `session-turn-outline` and `viewedRawValues` WeakMap caching in `session-projection` so live reads avoid re-parsing unchanged immutable wire objects; adds progressive thumbnail-to-original loading with `decoding="async"` in `ImageLightbox`, `MessageImage`, `LoadedMarkdownImage`, and `dsh-plugin-subscriptions` `ImageGallery`; routes `image_generate` thumbnails through `/api/attachment?w=512|256` with automatic `/subscriptions-auth` RPC fallback; defers `useImageDrag` file preparation from passive `pointerenter` hover to primary `pointerdown`; and sets WebP preview encoding `effort: 0` with idle worker prewarming in `ImagePreviewWorkerPool`.
- **Passive quota extraction & manual-only usage refresh across all subscription providers (`fork-plugins/dsh-plugin-subscriptions/src/providers/{pool-usage,codex}.ts`, `fork-plugins/dsh-plugin-subscriptions/src/index.ts`, `fork-plugins/dsh-plugin-subscriptions/src/client/SubscriptionUsageBadge.tsx`).** Wires `ClaudeAdapter.usageObserverFor` (`anthropic-ratelimit-unified-*` headers) and `CodexAdapter.usageObserverFor` (`parseCodexRateLimitHeaders` reading `x-codex-{primary,secondary}-*` and `x-codex-credits-*` headers) into `PoolUsageTracker.observePassiveSnapshot()` and `WindowStore.observe()` so answered Claude and Codex inference responses passively update quota windows, credits, and plan while preserving model-scoped buckets (`Fable`/`Sonnet`), `resetCredits`, and active 429 cooldowns (`fetchCooldowns`); puts all `PROVIDER_IDS` in `passiveProviders` backed by `createFileUsageStore` (`usage-cache.json`) so startup, pool routing (`quotaFor`), and plain/cold UI reads (`force: false`) make zero upstream usage requests; removes the 15-minute `SubscriptionUsageBadge` background poller and removes pill-click broadcast `force: true, resetPoolHealth: false` across all logged-in providers, replacing it with a local cache sync on dialog open plus an explicit per-account Refresh button (`force: true` for that single account only).

**Focused verification.** `vitest run` across `ui-model-selection`, `session-projection-cache`, `session-query`, `session-controller`, `subprocess-local`, `message-feedback`, `ui-conversation` (`input-bar`, `editor-focus`, `editor-viewport`), `scripts/fork-windows-launchers.spec.ts`, and all 46 `dsh-context` host specs (1,072/1,072) with 100% coverage on modified files; `dsh-context` `typecheck`, `lint`, `build`; `run-oxlint.ts`, `verify-export-jsdoc.ts`, `verify-package-dependencies.ts`, `tsx scripts/build.ts --scope typecheck` (5/5), and `git diff --check`.
