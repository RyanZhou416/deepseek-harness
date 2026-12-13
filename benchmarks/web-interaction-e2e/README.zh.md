# 全表面 Web 交互端到端基准测试

[English](README.md) | 中文

[web-interaction-e2e.bench.ts](web-interaction-e2e.bench.ts) 中的离线 Chromium 流程针对构建后的 Web 产物端到端演练所有主要交互控件，并按真实四层用户体感口径报告延迟（`feedback` 首帧反馈、`ready` 真实内容与数值就绪、`settled` 全链路静默、`maxFreeze` / `TBT` 主线程卡死与总阻塞时间），同时采集 CDP HTTP、WebSocket 与 Host RSS 遥测。

## 运行方式

构建 Web 产物后（`pnpm run build:artifacts`，可选同时构建 `fork-plugins/dsh-context`），执行 `pnpm run test:bench:e2e-interactive`。完整 46 步交互套件典型总耗时在 20 秒以内（新 agent 操作指南见 [dsh-web-e2e-interactive](../../.agents/skills/dsh-web-e2e-interactive/SKILL.md)）；该套件同时登记在 `pnpm run test:bench` 的串行阶段中。

如需进行更重规模压力测试或低配设备模拟，可传入 `DSH_E2E_PROFILE=heavy`（200 轮主会话、含 depth-2 嵌套的 24 个子智能体、20 个额外会话）与/或 `DSH_E2E_CPU_THROTTLE=4`（Chromium CDP CPU 节流）。如需在不修改本地会话目录的前提下分析指定语料，可传入 `DSH_E2E_CORPUS_DIR=/path/to/sessions`：运行器会将其只读克隆到临时 `mkdtemp` 持久化目录中，绝不写入源目录。

## 隔离保证

每次运行都通过 `launchWebScaffold` 在 `os.tmpdir()` 内创建隔离的 `persistenceRoot`、`workspaceCwd` 和 `harnessHome` 并先断言路径边界，再写入确定性的 19 会话合成语料（64 轮主会话 + 10 个关联子智能体 + 对照切换会话 + 7 个侧栏溢出测试会话）。测试绝不读取或修改真实用户会话数据。

[network-guard.ts](network-guard.ts) 同时在 Node Host 层（拦截 `fetch`、`http`、`https` 与 `net.Socket.prototype.connect`）和 Chromium 浏览器层（`context.route`）启用仅回环（loopback-only）网络防护。任何非回环目标都会在建立连接前被同步阻断，保证零实际外网出入栈；套件会记录被离线拦截的已知更新检查或图标探针，并在出现任何未预期外网目标时直接失败。

## 四层指标与覆盖范围

[layered-probe.ts](layered-probe.ts) 为每次交互记录四层互补指标：`feedbackMs`（首次视觉反馈 + `rAF` 绘制）、`readyMs`（真实内容与非零数值渲染完成且无骨架屏 + `rAF` 绘制）、`settledMs`（60 ms 静默窗口前最后一次 DOM 变更、LongTask 或 CDP HTTP/WS 活动）以及 `maxFreezeMs` / `tbtMs`（最大单帧卡死时长与总阻塞时间）。

46 步覆盖范围包括：冷启动加载、侧栏溢出展开与折叠/展开、全局面板（插件等待真实卡片渲染、自动化任务、上下文洞察冷/暖切）、账号菜单与设置弹窗及页签、真实 SPA 侧栏会话切换、消息代码块复制与“加载更早”历史翻页、输入框键入使能、`/` 斜杠菜单、`@` 引用菜单、输入栏各按钮弹出菜单、Composer Dock 数值展示与弹窗（轮次/步数、token/缓存命中率、上下文占用环百分比）、大 Session 页签冷/暖切换（`轨迹` + 详情抽屉 + 搜索过滤、`上下文` + 懒加载滚动 + 事件过滤、`编队` + 过滤切换、`对话`）、子智能体列表展开、右侧边栏开关以及离线 replay 流式回复期间并发输入草稿。[surface-audit.ts](surface-audit.ts) 会在访问过的视图上自动盘点可见可交互控件，并将分区域覆盖率与未覆盖控件样本连同原始 JSON 报告一并写入 `benchmarks/.dsh-report/web-interaction-e2e.json`。
