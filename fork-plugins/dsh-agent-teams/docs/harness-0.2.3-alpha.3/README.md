# Harness 0.2.3-alpha.3 适配

目标宿主为 merge 后的 `dsh-v0.2.3-alpha.3` 工作树（`apps/cli` 版本 `0.2.3-alpha.3`，vendor Cordis `4.2.0-alpha.2`，Schemastery `3.20.0-alpha.2`，React `19.3.1`，zod `4.6.6`）。插件起点为本 fork 的 `0.1.31-dsh023a2.1`（上游 `v0.1.31`），适配版本为 `0.1.31-dsh023a3.1`，发布渠道 npm `dsh023a3`。

## 相对 0.2.3-alpha.2 的新增变化

- **工具执行器包重命名**：`0.2.3-alpha.3` 将 `@deepseek-ai/dsh-tool-executor-native` 与 `@deepseek-ai/dsh-tool-executor-ptc` 重命名为 `@deepseek-ai/dsh-tool-registry-native` 与 `@deepseek-ai/dsh-tool-registry-ptc`，插件导出结构仍为 Cordis 插件（`apply` / `inject` / `name` / `Config`）。`scripts/capabilities.test.mjs`、`scripts/issue-234.test.mjs` 和 `scripts/fixtures/harness-runtime-protocol.mjs` 优先解析新的 `tool-registry-*` 包名，并保留对旧版 `tool-executor-*` 包名的回退以覆盖既有宿主矩阵。
- **React 19 与 client 模块解析**：宿主前端升级至 React `19.3.1`；`package.json` 将 `react` peer 放宽为 `^18.2.0 || ^19.0.0`，开发依赖升级至 React 19。`0.2.3-alpha.3` 将 `dsh-client-ui-primitives` / `dsh-client-ui-slots` 源码移入 `src/client/` 并在浏览器模块表中保留裸包名（同时兼容 `/client` 后缀），本插件客户端包保持裸模块名声明以同时兼容 0.2.2 及更早宿主与 0.2.3-alpha.3。
- **npm 开发闭包与兼容矩阵**：`compatibility.json` 新增 `0.2.3-alpha.3` 为 preview 目标（保留 `0.2.3-alpha.2` 与 `0.2.2-rc.1` recommended），全部 `@deepseek-ai/dsh-*` peer 范围枚举 `0.2.3-alpha.3`，开发依赖与 `pnpm-workspace.yaml` 全部同步到 `0.2.3-alpha.3`、Cordis `4.2.0-alpha.2`、Schemastery `3.20.0-alpha.2` 及 `cordis-plugin-group` `1.2.0-alpha.2`。

## 宿主前提

与 `0.2.3-alpha.2` 相同，仍依赖 fork 在 `packages/subagent/subagent/src/internal.ts` 中恢复的 `Symbol.for('dsh.subagent.deliverPrompt')` 与 `Symbol.for('dsh.subagent.startAgentTeamsMember')`。详见 [0.2.3-alpha.2 适配记录](../harness-0.2.3-alpha.2/README.md)。
