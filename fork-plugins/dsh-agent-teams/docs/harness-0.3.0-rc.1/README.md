# Harness 0.3.0-rc.1 适配

目标宿主为 merge 后的 `dsh-v0.3.0-rc.1` 工作树（根 `package.json` 版本 `0.3.0-rc.1`，vendor Cordis `4.2.0`，Schemastery `3.20.0`，cosmokit `1.10.0`，React `19.3.1`，zod `4.6.6`）。插件起点为本 fork 的 `0.1.31-dsh023a3.1`（上游 `v0.1.31`），适配版本为 `0.1.31-dsh030rc1.1`，发布渠道 npm `dsh030rc1`。

## 已核实的变化及处理

- **Subagent provider 的 continuable 声明**（`packages/subagent/subagent/src/types.ts`、`index.ts`）：`SubagentProvider.prepareContinuable?()` 被移除，改为声明式 `readonly continuable?: true`；`SubagentRuntime.startActivation` 对 `continuable === true` 的 provider 走本地续接管理器（身份预留、历史选择、组合、投递、冷恢复、释放全归宿主），否则走 `start()` 外部执行且子代理不再接受后续消息。`src/members.ts` 的 `spawnMember` 先判 `provider.continuable === true`，并保留旧宿主的 `prepareContinuable` 探测，因此在没有 `continuable` 字段的 0.2.x 宿主上仍按旧行为校验。这是本插件源码在 0.3.0-rc.1 下唯一必须修改的生产代码。
- **Session data 服务与投影注入**（`packages/core/session-data`、`packages/session/session-projection`、`packages/core/system-prompt`、`packages/core/session-store`）：`SessionStore` 的实现移入新包 `@deepseek-ai/dsh-session-store`（`dsh-session` 保留 `SessionStore`/`Context.sessions` 声明与全部日志校验），新增 `ctx.sessionData`（`dsh-session-data` 定义、`dsh-session-data-persisted` 提供持久实现），`SessionProjectionRegistry` 现在 `inject = ['sessionData']`，`SystemPrompt` 现在 `inject = ['sessionProjections']`。插件产品代码不注册也不读取宿主投影（团队状态自持）并用本文件的结构化 `SessionStoreView` 读 `ctx.sessions.get()`，因此 `src/` 无需改动；受影响的是装配套件：`scripts/capabilities.test.mjs` 与 `scripts/issue-234.test.mjs` 会挂载真实 `SystemPrompt` + 投影注册表 + `ToolRuntime`，现改为先挂载 `PersistedSessionDataService`（经 `dsh-base` 闭包解析，与既有的 `session-projection`/`scope` 解析方式一致），否则三者的 fiber 全部停在 `PENDING`，`ctx.tools` 不发布。
- **投影快照的 `meta`**：投影读取返回的 `ProjectionSnapshot` 现在必带 `meta`（含停止单元与错误）。插件不读取宿主投影快照，本项无改动。
- **模型目录改走 `remote.models`**（`packages/client/ui-model-selection/src/client/catalog.ts`、`service.ts`）：客户端 `ModelDirectoryResolver` 现在 `inject` `remote.models` 并通过 `ctx.remote.models.catalog()` 取宿主代际模型目录，取代 `remote.session.modelCatalog()`；目录相关类型移到 `dsh-api-settings-controller/types` 与 `dsh-api-remotes/client`。插件客户端只 `inject` `modelDirectories` 并调用 `ModelDirectoryResolver.directoryFor(...)`，不触碰 `ctx.remote`，本项无改动。
- **npm 开发闭包**：`devDependencies` 全部 DSH 包锁到 `0.3.0-rc.1`，Cordis `4.2.0`（peer 收紧为 `^4.2.0`）、Schemastery `3.20.0`（peer 收紧为 `^3.20.0`），`pnpm-workspace.yaml` 的 override 按 merge 后工作树重新生成（455 个 DSH 包，含新增的 `dsh-session-store`、`dsh-session-data`、`dsh-session-data-persisted`、`dsh-exec-host*` 等，移除已改名的 `dsh-environment*`、`dsh-experimental-agent-team*` 等）。该宿主 checkout 的 vendor 版本为 Cordis `4.2.0`、Schemastery `3.20.0`、cosmokit `1.10.0`、loader/include/group/hmr/logger-console `1.2.0`、http `1.6.1`、timer `1.3.0`、element `0.3.1`、fetch-file `1.0.4`；插件的安装闭包只解析出 cordis、schemastery、cosmokit、loader/include、`timer` `1.3.0` 与由 override 固定的 `cordis-plugin-group` `1.2.0`，其余 vendor 包属于同一 checkout 的其他组合，不进入本插件的依赖图。`compatibility.json` 把 `0.3.0-rc.1` 设为 recommended（rc 可以作为推荐宿主），`0.2.2-rc.1` 降为 legacy，`0.2.3-alpha.3` / `0.2.3-alpha.2` 仍是 preview；peer 范围逐条枚举同一组目标。
- **宿主 seam 复查**：`SubagentRuntime.getProvider`、`startActivation`、`prompt`、`rootOf`、`capacityOf` 与树管理器（`rootOf`、`manager.deliverToMember`、`manager.dispose`、`manager.resident`）名称与语义在 0.3.0-rc.1 未变，`dsh-tools` 仍导出 `ToolRuntime`/`ToolStep` 与 `./pipeline` 子路径，`tool-registry-native`/`tool-registry-ptc` 未再改名，`installModelSelection(ctx)` 仍是单参签名。

## 宿主前提

与 `0.2.3-alpha.2`/`0.2.3-alpha.3` 相同，仍依赖 fork 在 `packages/subagent/subagent/src/internal.ts` 中恢复的 `Symbol.for('dsh.subagent.deliverPrompt')`（durable mailbox 投递）与 `Symbol.for('dsh.subagent.startAgentTeamsMember')`（不套用用户全局子代理模型覆盖的成员创建入口）。上游 `dsh-v0.3.0-rc.1` 没有 `internal.ts`，也没有成员创建入口，只有管理器上的私有 `deliverPrompt`；插件在未经 fork 重建的上游 0.3.0-rc.1 宿主上会在挂载时显式失败（`unsupported Harness subagent contract (missing continuable setup and modern host queue)`），不会把成员投递降级为模型侧 steering。详见 [0.2.3-alpha.2 适配记录](../harness-0.2.3-alpha.2/README.md)。

## 验证与边界

在 `fork-plugins/dsh-agent-teams` 内执行 `pnpm typecheck`、`pnpm build`、`pnpm verify`（含 compatibility/doctor/capabilities/harness-contract/lifecycle/stress/quality-gates 等全部子项）。`doctor.mjs` 在隔离副本中通过，检查 379 个 DSH 包为单一解析身份且全部等于宿主 `0.3.0-rc.1`；在本仓库内直接运行会因插件目录位于工作区根之下、向上解析到工作区的 `link:` 副本而报告重复身份，这是目录布局的既有现象（见 `FORK_MAINTENANCE.md`）。

未在本次执行：真实模型服务、交互式浏览器、Electron 桌面安装、其他操作系统，以及 `scripts/harness-runtime-verify.mjs` 的打包产物 × 多宿主 CLI 矩阵（需真实宿主 CLI 与隔离 profile）。更早宿主仍保留兼容分支，结论以其各自的迁移记录为准（[0.2.3-alpha.3](../harness-0.2.3-alpha.3/README.md)、[0.2.2-rc.1](../harness-0.2.2-rc.1/README.md)）。

`lib/` 由版本管理，已用适配后源码重新构建并提交。
