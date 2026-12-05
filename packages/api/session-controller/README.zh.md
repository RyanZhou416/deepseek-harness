---
description: "Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。"
kind: "package-reference"
---
# Session Controller

[English](README.md) | 中文

桌面埋点遵循[产品采集策略](../../client/product-analytics/README.zh.md)及其启动时开关，不包含 Web 使用情况。

## 概述

`@deepseek-ai/dsh-api-session-controller` 拥有 Host 的 `ctx.sessionController` 服务，以及生成的 Client `session`、`skills` 和 `fileReferences` Remote namespace。它提供 Session 生命周期与历史、Host generation 模型目录、人工后台任务终止、工作区路径打开、用户可调用 skill（技能）发现和 Agent（智能体）范围的文件引用。当 Client 需要按 Session 寻址的操作时，请通过 API Gateway 使用它。

## 目录

- [使用本包](#use-this-package)
- [Client 引用](#client-references)
- [会话媒体引用](#session-media-references)
- [配置](#configuration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`session.editLastMessage({ sessionId, seq, text, requestId })` 在同一个空闲且无待处理输入的 Session 内修改当前最后一条纯文本人工提示词。持久化 inbox 凭证使重试保持幂等，包括请求准备尚未完成时。修改后的文本仍经过普通 pre-step 处理器。在上下文组装前，待处理修改替换旧提示词及其上下文后缀；处理后的输入在请求准入时替换草稿，后续模型请求只包含此前历史和修改后的消息。原事件仍保留在仅追加日志中，用于回放和费用统计。不会复制 Session 或 Agent，也不会撤销文件系统副作用。

fork 保留包含截点的 `atSeq` 请求字段，并默认选择已完成轮次的截点。命令把观察到的历史作为 fork 来源传递：截至 `persistedEventCount` 的已存储父前缀，其后是子会话的标记和冷读取修复事件。工厂用实时父会话的 log 替换该前缀，共享前缀的后端在引用前先排空父写者；父会话已存储历史短于截点时不会创建子会话。创建参数见 [fork 升级指南](../../../docs/upgrade-guide/v0.2.2-rc.3/session-fork-source/guide.zh.md)。

提示重试按首次已提交入队记录中的请求标识去重，消息被领取或删除后仍然有效。异步附件准备结束后再次检查，因此并发重试只接受一条输入。接受确认入队，不代表执行或完成。

控制器通过可选服务方法 `agentPresets.presetForSession(session)` 读取 Session 已记录的预设。null 结果表示未记录预设；服务缺席表示控制器无法获知预设身份。

历史页与 follow opening 快照为每个持久 Session 事件携带一条 `{ type: 'event', event: SessionWireEvent }` record。Client 把每条已接受 record 保留为一个持久 `SessionEventLikeEntry`；Assistant token 边界保留在 `assistant/message` 或 `assistant/attempt` 的紧凑流内。工具参数、结果内容、失败信息和 `tool/result.data.meta` 原样通过；控制器不解析工具定义、不运行展示转换器，也不附加 UI 数据。

Client journal 在发布 follow 快照、live entry 或历史页之前验证当前 Session 事件 envelope。它复用浏览器安全的 Session validator，检查必需的 surface marker、精确的 replacement endpoint、更早且唯一的 source seq、内嵌 Assistant 提供方元数据、request header 可选字段的省略规则以及工具错误一致性。无效 record 直接失败，不删除字段或归一化；范围成员与来源存在性仍由 Host 的持久日志检查。

每个 endpoint 都声明自己的激活策略。列表读取持久化 header 与 projection cache row；对于 cache 未提供 `title` 的冷行，最多读取一份 2 MiB 的已存储工件以折叠其 title（每次列表有界，新行优先，结果作为 title 事件 seq 处的缓存 hint 携带），不会打开更大的冷 Session body，也不会激活 Agent。已接入 Session 从其内存日志生成摘要。当前格式 cache identity 可以提供全部列表 hint；生命周期匹配的 predecessor cache 只能提供版本兼容的 title，作为可能过时的展示事实，绝不能作为权威 fold seed。搜索、附件、历史页、日志跟随、skill 发现和工作区路径打开可以在不激活 Agent 的情况下检查 persistence；`canOpenWorkspacePath()` 无需指定 Session 即可报告原生打开能力。取消要求 live 状态；queue 变更、模型、重命名、prompt 和文件引用操作可以解析或恢复普通 Session。提示词会在解析 Agent 或追加 Session 事件前，拒绝既没有非空白文本也没有附件的 content；queue edit 只接受非空文本 content。prompt 准入从注入的 [`fileUploads`](../../client/file-upload/README.zh.md) Host 服务取得不透明凭证，在把完整有序内容列表交给 `ctx.attachments` 前解析每个属于同一 Agent 的凭证。回执要么指向暂存文件、要么指向暂存图片；图片回执会让该 prompt 接受与编码图片相同的图片输入检查。`requestId` 已进入 queue 或日志时，prompt 重试直接返回原来的接受结果，不会重复插入消息。只有 create 与 fork 会直接创建新 Agent。该服务把同一套感知 preset 的恢复策略和由 `origin: 'subagent'` 确定的 subagent ownership fence 同时用于自身方法，以及其他 Remote namespace 使用的 Typert Agent 与 Session lookup。Queue 变更只有一个狭窄例外：当前 projection identity 为 continuable 且来自自身非 seed suffix 的在线 child，可以在两个 inbox 目标上使用普通 Edit、Remove 与 QueueDock Steer action。One-shot、缺失、未知、损坏、仅含 seed identity 或冷 child 继续被拒绝，且不会恢复。skill 目录优先使用已有 live Agent 的有效工作目录与限定范围内的注册表。冷态列表只读取持久化元数据：当前目录取自 projection 值，缺失时回退到记录的起始目录，再回退到配置的目录默认值；这些值来自存储的 header 与保留的 projection cache row。它绝不物化已存储日志，因此大体量历史不会产生冷态完整日志读取，同时保留 preset 常驻 scope，不会激活 Agent。经过鉴权的文件交付路由通过 `workspaceDesktop()` 获取提供服务的 Host 名称和文件管理器行为。`openWorkspacePath({ path, action: "reveal" })` 将文件管理器导航委托给原生适配器；省略 `action` 时按文件类型关联打开，包括 HTML 和 SVG。两种操作都要求当前文件系统将请求的 Host 路径映射到同一个规范进程路径；无法映射的远端路径会在执行原生命令之前被拒绝。 `session.projections` 正常读取准确基线，包括当前格式的冷日志，返回 `kind: sequenced`。只有需要迁移时才返回不带 `asOfSeq` 的 `kind: migration-required` 提示，缺少的键保持缺席。Session 不存在时返回 null。每一种 Client 载荷（包括这个读取）对分页键（单元声明了 `wire.hintView` 的键，例如 `subagentCatalog` 与 `turnOutline`）只携带最新的条目；`session.projectionPage({ sessionId, key, end?, limit })` 返回完整数组的 `[start, end)` 条目及其 `total`，`limit` 为 1 到 `SESSION_PROJECTION_PAGE_MAX`（500），且不激活 Session。已存储 Session 的分页等到没有进行中的 Session 打开时才开始；检查点含有该键时从检查点读取，否则只对存储日志折叠该键，同时进行的此类折叠最多 `projectionPageFoldConcurrency` 个。Client 的 `loadProjectionPage(sessionId, key, limit)` 读取下一页更早的条目，并合并到 `projectionsBySession` 中推送窗口之下，其 `unread[key]` 统计尚未读取的更早条目数。Fork 调用者可设置 `allowMigration: false`，在源历史需要迁移时收到 `session/migration-required`；省略则保持自动迁移。Fork 调用方也可以设置 `origin: 'side'`，把子 Session header 记录为侧边对话；Client 占位行带有相同的 origin。Client 通过 `projectionsBySession` 暴露共享值和显式读取状态，由领域选择自身的 key。Session 列表摘要携带 `agentAvailable`，通过已有摘要与状态事件更新，与持久化 projection 相互独立。有序读取与实时 projection 帧使用相同的序号排序规则；缓存读取只补充提示，不替换有序值。默认 `session.list` 省略归档 Session 和所有子智能体来源的 Session，因此既不扫描归档日志，也不列出通过母会话目录访问的子会话记录；带 `includeArchived: true` 的请求才会为归档视图返回归档的普通 Session。

每个 Remote 端点都受访问控制：principal 不是 owner 的 Peer 只有在本次调用访问的每个资源上，该 principal kind 在 [`dsh-api-remote-access`](../remote-access/README.zh.md) 中的 policy 都有某个 binding 授予列出该 action 的 role 时，才能调用该端点（[Peer 身份属性 Agent Note](../../../.agents/notes/implemented/architecture/2026-10-12-peer-principal-and-remote-access.zh.md)）。控制器注入 `remoteAccess`，并经 `typert.resources` 为 `session` 资源种类登记默认 resolver。它读取具名 `sessionId` 参数，否则读取第一个对象参数的 `sessionId` 或 `address`；无关字符串参数不指明 Session。对象同时包含 `sessionId` 和 `address` 时无效，即使两者指向同一 Session。`session/events`、已弃用的 `session/page`、`session/observeEvent` 与 `session/follow` 使用该 resolver：对普通 Session 地址读 `address.sessionId`，对 subagent 地址读 `address.childSessionId`；父会话的访问权是否覆盖其子会话由 policy 决定。`session/projections`、`session/observeProjections`、`session/state`、`session/observeState` 与 `session/wait` 从 `request.sessionId` 读取会话资源，因此每次调用与订阅都只点名它可读的会话。`session/list`、`session/search` 与 `session/control` 不读取资源，其调用访问 `global` 资源，需要 `global` role；对非 owner 调用方，`session/list` 只返回其 Session 被 `ctx.remoteAccess.allows()` 按同一 action 允许的行，`session/search` 只返回这类 Session 的命中，`session/control` 也只返回这类 Session 的 baseline projection 与 projection 帧，因此该 action 也要列在 `session` role 中；owner 的结果不过滤。`session/prompt` 在其 Remote 方法内构造持久的 `user-rpc` 消息 source，且只为非 owner 调用方记录经 `principalOf(this.ctx.invocation)` 读取的 `principal`；不带 `principal` 的 source 属于 owner。

`events` 从一个持久切点读取一页时间正序的记录，返回记录、`hasMore` 和包含末项的 `cursor`；省略 `throughSeq` 时选取观察到的日志末尾，兼容的 `page` 方法提供同样的读取，但入口已弃用。`events`、`observeEvent` 和 `follow` 接收 Address，投影和状态操作接收 Session ID。分页读取与 Follow 开场会校验传入的 Address。纯 `observeEvent` 和 `observeProjections` 订阅既不获取 Observation，也不确认实体存在：其 `ready` 帧不携带快照游标。

列表行在状态可用时携带 `formatStatus`，Client 无需请求其投影即可识别需要迁移的 Session。

Host 仅在配置的工作时间片耗尽时，于完整条目之间让出事件循环；剩余工作较少时直接返回，不强制让出。投影缓存提供 `cachedSnapshotAsync` 时，冷条目先以 `listCacheReadConcurrency` 的并发度从磁盘异步读取缓存记录，不占用事件循环，每次读取前检查取消。每行及每次让出之后检查请求取消，取消时拒绝返回部分结果。每行同步计算；列表不承诺跨 Session 的统一快照。已经进入冷态队列的 Session 若在让出期间接入，仍返回缓存行：Client 对进行中请求的变更重放会纠正其可用性，带序号的投影会覆盖缓存提示。已接入 Session 的摘要通过[`sessionQuery.getListMetadata`](../../session-query/session-query/README.zh.md#session-list-metadata)读取是否为空和最后一次提示词的最近活动时间，其投影提示携带通过 `snapshot` 计算的每个摘要 key。已接入 Session 的首次摘要在其完整内存日志上计算这些投影，之后的摘要增量推进；这次计算在单行的同步工作内进行，`listWorkSliceMs` 无法切分它。

`listProjectionExcludeKeys` 默认为 `[]`，保留所有可用目录提示，包括其他插件贡献的 key。部署可以从 `session.list` 和 Session-added 摘要中排除 `contextHeaders`、`turnOutline` 等详情专用 key。配置校验拒绝排除 `sessionListMetadata`，因为空白状态和最近活动时间的推导依赖它。排除发生在投影视图构造与校验之前；其他提示继续提供冷标题、日程、子目录、用量及 Context 概览卡片所需的数据。排除规则也适用于 predecessor-title 回退。control stream 的 baseline 与更新携带同一摘要 key 集合，并应用同样的排除。follow `projection` frame 与显式 `session.projections` 读取仍然完整；follow opening 除声明有界推送形式的单元外也保持完整。列表提示是部分数据，不会清除从这些完整来源获得的投影 key。单元还可以声明有界的推送形式（`wire.hintView`）：Session 列表提示、control baseline 与 follow opening block 只携带该有界值，而显式读取与 live control/projection 更新帧仍保持完整。`subagentCatalog` 以这种方式只发布最新 32 条，因此拥有上万子智能体的 Session 不再把整份目录序列化进每个列表行与打开帧；子智能体面板与面包屑切换器在显示时通过 `session.projections` 读取完整目录。

Client 列表行和驻留 Session 使用当前 `sessionListMetadata` 投影纠正过期的空白会话提示；最近活动时间取摘要时间戳与投影中最后一次用户提示词时间的较晚值。当 SessionManager 在列表行到达前创建实例时，会使用已保留的该 Session 元数据对账空白状态。因此，即使旧列表响应仍将已有对话标为空白，新会话操作也不会复用已经打开过的对话。

`session.create` 返回一个用于新对话的 Session，响应指明实际使用的 Session。请求指明的 `sessionId` 在满足以下条件时被复用：仍为空白（尚未开始任何轮次）、属于请求的目录、是请求的工作区中未归档的成员，且未被其他写者占用；活动 Session 原地复用，持久化 Session 被恢复并持续持有其写锁。被复用的 Session 运行请求的 `agentPreset`，请求未指明时运行配置的默认 preset：不解析它记录的 preset，变更在 Agent 发布前记录为 `agent-preset/selected`。指明的 Session 若已开始、不满足工作区归属，或被其他写者占用，则保持不变，改为新建 Session。没有对应已存储 Session 的 `sessionId` 成为新 Session 的标识。指明其他目录中的 Session 返回 `session/conflict`，指明由 subagent 路由拥有的 Session 返回 `session/agent-busy`；这两项检查先于 preset 解析。记录目录的符号链接写法指向同一目录。指明同一标识的创建请求按到达顺序执行，preset 解析也包含在内，每个响应报告其自身请求完成时该 Session 运行的 preset。`session.list` 根据缓存元数据列出持久化空白会话，不打开冷日志正文。

Client 列表刷新保留未变化的 manager 条目和 Client 目录行，并在顺序相同时复用成员数组。每个 `projectionsBySession` 条目在值、加载状态和错误均未变化时保持引用；仅元数据变化时也复用投影映射。未改变任何行的过期 control 帧和 baseline 不安排目录通知。已接受的投影值仍可通过键级投影面同步读取，键级投影面与结构通知仍在微任务中批处理。由于每个收到的帧都是独立任务，实时 control 帧驱动的目录刷新每个动画帧最多发布一次；没有 `requestAnimationFrame` 时退回微任务。每行的 `retainedBy` 包含正数的本地引用来源计数，Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。Host 摘要更新会替换运行状态与 Agent 可用性；本地 create/fork 响应只补充已有行缺失的元数据。普通 Session 被移除后，仅在目录仍有子项时保留其投影 store。

目录行派生复用每行当前的摘要、投影、空白状态和展示标题输入。只有 Host 成员、输入顺序或父节点关系变化时，才重新计算 lineage 顺序和深度。Client 基础行根据 manager entry 与本地引用计数复用，然后再应用子目录覆盖；撤销覆盖会恢复基础行。输入缓存不保留历史版本，基础行的弱键也不会保活已移除的 manager entry。不可变目录映射仍需线性构造索引。

后台 job 的名册行与观测流属于 [`dsh-api-job-controller`](../job-controller/README.zh.md)；控制流只承载投影。

投影读取独立于其值保留加载与失败状态。重连会取消上一连接的读取，并重新加载已请求的投影；实时成员更新通过 control stream 到达。control stream 只携带 Session 摘要 key，因此明细 key（声明 `summary: false` 的单元，例如 `turnOutline`、`sessionStats` 与 `contextPressure`）只通过客户端已打开 Session 的 follow stream 到达：Client 请求 `projectionChanges` 后，Host 对每个改变了 `sessionProjections.liveKeys()` 中任一客户端可见 key 的已提交 event 发送一个 `projection` frame。声明 `wire.live: false` 的单元（例如 `turnOutline`）只随 opening 与显式读取到达，control stream 同样只携带实时摘要 key。因此 control block 不是全日志切面：它不会让 store 变为 exact，也不会清除它没有携带的 key。Session 的 follow stream 结束，或之后的 opening 没有投影块时，exact 状态随之失效，因为此时没有任何 stream 保持其明细 key 为最新；这些值仍可读取，之后的 opening 或显式请求会重新读取。父 Agent 可用性来自 Host 摘要，在收到对应摘要或成功的列表 baseline 前保持未知。地址查找直接解析投影中的子项，不会选择它们或创建 scope。

已受理的提示词与已观察到的运行，会使客户端展示转换跨列表刷新、重连及 Session 对象替换保留。Manager 按 Session id 保留这些观察；它们不证明持久历史已经产生。草稿、投影存储和侧边栏展示规则保留原有行为。[blank 回退修复决策](../../../.agents/notes/implemented/bug-fix/2026-09-15-client-session-blank-reconciliation.zh.md) 定义保留期限及迟到响应处理。

Client 适配器提供 `SessionEventStream`，即绑定到一个普通 Session 或 direct subagent address 的 Gateway `RemoteJournalStream`。它在读取首个 page 前打开 follow，发布有序的 `replace`、`prepend`、`append`、`insert-assistant` 与 `settle-assistant` 变更，并通过 tail page 修复重连或 seq 缺口。向后分页有两个动词：`loadOlder()` 拉一页按轮次开头对齐的历史，而 `loadThrough(seq)`——轮次跳转加载器——按轮次开头对齐页面循环拉取直到窗口覆盖目标 seq，重复调用会下调共享目标，遇到无进展的页即停止，忙碌状态复用同一个 `loadingOlder` 快照位。Web 适配器显式选择接收无 cursor 的 Assistant frame：每个 opening 携带活跃 attempt 的 `startedAfterSeq`、`nextIndex` 与紧凑 stream，每个 stream member 都成为排在持久 cursor 之间的 Client-only `assistant/live-chunk` 条目。Host 会随该 baseline 捕获 follower 本地到达序号，并抑制该 cut 及之前的 buffered frame；replacement Agent 可以从 revision 一重新开始。活跃 opening 之后到达的持久 `assistant/message` 或 `assistant/attempt` 只有在其 seq 晚于 `startedAfterSeq` 且轮次与步骤匹配时才会保持暂存；匹配的 end type、seq 与 index 会发布持久条目。成功消息根据事件源已发布末尾（包括临时条目）通过追加或有序插入提交。其瞬态 row 保留到所属 `step/end` 或 `turn/end`，让待派发工具的身份持续可用；若该边界已到达，则原子完成提交与清理。失败或中断的 settlement 立即移除对应 row，同一步骤中更早的 retry 仍然保留。已知 attempt 的 revision、密集 index 或 settlement 缺口会重新打开 follow；若 controller 错过 start，则忽略 unknown-attempt frame，并正常发布其持久 settlement。Abandoned end 会发布不含持久条目的 settlement delta，使瞬态 row 立即退出。持久缺口修复 page 不携带 Assistant baseline，因此 held notification 会重新打开 follow 一次，以取得配对的 page 与 baseline。每条历史 record 只覆盖自身的事件 seq。业务、persistence 或无法恢复的连续性错误会终止 stream，只有物理载体断开才触发自动恢复。`SessionControlStream` 是 Gateway `RemoteSnapshotStream`；每代都以完整的进程本地 baseline 开始，因此重连会替换 projection 状态，而不会把瞬态值当作 durable event。每次 Host generation 就绪时，同步的 Client 订阅会先清除保留的投影值及其水位，再刷新查询，其中也包括 control baseline 中没有列出的 Session。列表行仅把上一代标题保留为展示文本，直到当前 control 或成功的 list baseline 作答；该回退不携带 projection value 或 watermark，并在权威缺失、Session 移除或 list 成功协调时丢弃。若 control 载体恢复仍在等待 baseline，则由该恢复提供新 baseline，无需再次重启；已接受的 baseline 则在 generation 变化后重新获取。Control 的 terminal failure 仍会报告；后续 Connection generation 会打开新的 control reader，而业务或协议失败不会在其他方面健康的同一 generation 内无限重试。首次 control stream 会等待 generation 就绪，确保其 opening 值不会先于旧状态清理到达。上一代尚未完成的 list 响应无法重新发布这些值。同一 generation 内，延迟到达的 control baseline 不能覆盖或清除较新的 sequenced 值，无论它们来自活 Session 的 list block、history page 还是 frame；冷 Session 从 projection cache 看出来的 cached list block 则不论水位都让位于建连 Session 的 baseline。持久 `inbox` 投影通过与其他投影相同的冷读取和重连路径传输两份待处理列表。Client Agent 上下文提供独立 [`fileUpload`](../../client/file-upload/README.zh.md) 服务使用的身份；Session 对象提供生命周期、prompt、queue 与历史操作，不提供文件传输。

Session 对象还承载本地提交回显：`session.beginSubmission` 在调用方序列化与发送提示词之前登记一条回显，Host 接收该提示词后，Session 才把它公开在 `SessionSnapshot.pendingSubmissions` 中；`prompt` 的回执和带有该请求 id 的 `inbox` 行都能表明已接收，以先到者为准。因此会话 UI 从接收起显示消息，直到它的持久条目渲染出来，Chat 和 QueueDock 也从对应的 Inbox 行到达起就把它排除。新会话从空白进入 engaging 也发生在这次接收时。回显按顺序存放图片预览与持久文件引用。Session 根据当前运行状态与请求的投递模式推导其 `transcript`、`queued` 或 `steering` 位置，并保留该位置直到展示接管。提示词的 `requestId` 是关联标识：Host 把它回显为 durable user source 的 `rpcId`，`inbox` 投影中的待处理消息也保留同一 source。排队回显在队列接受后延迟一个动画帧退休；Chat 回显遵循下述入档规则。尚未入档的回显在带标识的提示词失败或被放弃时立即退休。销毁时保留已观察到的入档结果，其余未结算提交按 failed 退休。接收时触发一次 `onAccept`，与公开回显处于同一次更新，让发送方与回显同时结算输入框。每次退休恰好触发一次 `onRetire`；observed 退休还会携带有序的持久附件引用，让发送方释放或移交已发送的附件。回显只存在于 Client 内存；刷新与重连只从持久事件重建会话。


正常在线时，transcript 与 steering 回显在 Inbox 接受与领取期间留在 Chat，直到持久消息到达。本地 Chat 消息入档后，其身份保留到 Inbox 水位覆盖 next-turn 或 next-step 领取序号：Chat 已显示真实 Node，而 Chat 与 QueueDock 排除匹配的旧 Inbox 行。其他排队消息照常显示。新的 follow 基线会将已有接收回执的回显按 observed 撤去，使用已接受的附件引用完成结算；尚未确认接收的提交继续保留。待处理或已入档的消息随后由 Host 数据呈现。在领取与入档之间重连时，气泡可能短暂消失；撤去回显只确认接收，不代表执行或失败。

面向用户调用的 `skills/list` 元数据包含胜出提供方可选的指令文件 `path`。输入框可据此预览文件，无需加载每个 skill 的正文或激活冷态 Agent。

Fork 将 `atSeq` 选定的含边界事件前缀（包括开放轮次内的截点）复制到独立 Session；只有 `side` 子会话把源会话记录为 `parentSession`，其客户端占位项带有对应的 `parentSessionId`。列表缩进仅适用于 subagent 来源的行，side 子会话和保留父 ID 的历史普通 fork 都不缩进。工作区绑定及可选标题递增使用本次操作选定的源会话；递增时会跳过其他由 Host 列出的标题已使用的编号。子会话在合成的 fork 结果和结束事件之前记录继承标记。省略 `atSeq` 时选择最近已结束轮次及其独立尾部，在下一轮次或排队输入之前停止；不存在的事件会被拒绝。聊天操作选择已结束轮次。

恢复会话时若已有写句柄占用，返回 `session/writer-held`，并携带会话 id；其他恢复失败仍返回 `gateway/internal`。

`loadThrough(seq)` 在共享目标被覆盖或加载结束前私下保留较早页面，随后把成功取得的页面按顺序作为一次前插发布。历史加载期间实时事件仍然可见。后续页面失败时保留已成功取得的部分；历史窗口被替换时丢弃被替换窗口的暂存页面。普通 `loadOlder()` 准备并消费 Host 选取的一页；传入 `{ deferConsumption: true }` 时保留这一页，直到 `consumeOlder()` 同步发布。暂存页阻止重复普通请求，但不阻止实时事件。`historyLoadStatus` 区分 `idle`、`loading`、`pendingConsumption` 和 `error`；`loadingOlder` 从 `loading` 派生，包含 Turn 跳转。失败和无进展页面允许明确重试，不伪装成历史耗尽。`historyWasPartial` 在客户端 Session 生命周期内记住可见窗口曾不完整，重连保留，但不持久化呈现状态。

Client 的首次 `follow`、重连首屏与 `loadOlder()` 至少请求 50 条以 append 方式追加的 `user/message` 和 `assistant/message` 事件，并向前跨过至少两个 `turn/start`，其中包含已加载窗口开头尚未补齐的轮次。Host 在首次同时满足两个下限的轮次开头停止；若先达到 500 条计数消息或历史已耗尽，则立即返回。Steering 不增加轮次分界。区间内的其他事件随页返回，但不计入消息预算。分页和 follow 请求可选的 `turnWindow` 在 `maxMessages` 上限内指定这两个下限。`loadThrough()` 复用相同规则，仅将每页消息数下限设为 200；500 条上限不限制整次跳转。不带 `turnWindow` 的请求保留按消息对齐的分页方式。

可选的 `historyPageMaxBytes` 部署策略把一页限制为该数量的记录序列化 UTF-8 字节。Host 仍先按消息/轮次对齐选出页面，再把页起点前移到符合上限的最新消息组边界；即使最新一条消息单独超出上限也保留它。因此该上限优先于消息与轮次下限；`hasMore`、页尾与 follow cursor 不变，且每页始终向前推进。预算只统计页记录，不包含帧封套。配置该预算时，有界存储窗口读取先请求 `historyWindowFirstEvents` 个事件（默认 256），再把上界乘以 4 逐步扩大到原有对齐上界（2,000 至 10,000 个事件），在首个已确定的页上停止：消息/轮次对齐已解析、已到达历史开头，或尾部记录已超出预算（此时裁剪起点即最终起点）。follow opening 还会继续扩大，直到窗口仍显示日志最后一个轮次分界，从而与完整观察得到相同的合成 interrupted 轮次收尾事件。始终无法确定页的窗口仍回退到完整读取；预算为默认 `0` 时仍只请求一次对齐上界。它适用于实时 Session、向后 `page(beforeSeq)` 请求和 follow 首帧。

`follow` 或 `page` 请求带 `elideDetails: true` 时，返回同样的事件，但清空 Chat 视图不渲染的细节字段：`assistant/message` 的 `stream` 变为 `[]` 并移除其 `message.source.replayState`，移除 `request/header` 的 `header.tools`，`llm/request-record` 的 `systemBlocks` 变为 `[]`；每条被改动的记录带 `elided: true`。页切点先按完整记录选定，因此该页覆盖相同的事件；follow 只对其 opening 快照应用。没有消费者持有 `SessionFace.requireEventDetails()` 时，Web Client 在 opening 与更早页上请求该选项；持有者会用完整页读取重新读取窗口中被省略的条目。在真实数据目录的六个会话上测得，0.77 至 1.95 MB 的 opening 帧缩小到 0.30 至 1.37 MB：多数缩小 55% 至 65%，历史以工具结果为主的会话缩小 30%。

打开或分页非实时普通 Session 的历史时，会先向 `sessionQuery.readWindow` 请求一个有界存储窗口，再读取完整日志。在发起该请求之前，它通过 `sessionPersistence.stat` 探测存储来源：报告的 `sizeBytes` 低于 2 MiB 时，Host 跳过窗口并从完整来源服务该页，因为在此类日志上无索引尾部扫描可能比一次完整读取更贵。stat 缺失、无大小或失败时保留窗口路径；实时 Session 与历史缺口修复不进行该探测。follow opening 会为该页请求足够的尾部事件（至少 2,000 个，`maxMessages` 加轮次余量，上限 10,000），窗口携带完整检查点投影块时附带该块（以更大窗口上限重试时，在相同游标下复用首次读取的块），否则省略该块——window-first 打开的首帧不提供精确切点，客户端缓存提示保持非精确，直到按需精确读取完成——像完整观察一样校验窗口 header 与地址，并使用相同的分页规则构建帧；绝不实体化 prepared 历史 Session。由于这种打开不加载完整日志，带 `activate` 的 follow 只在首帧送达、且 follow 保持打开 `windowActivationDelayMs`（默认 2,000 毫秒）之后，才在后台恢复该 Session 的 Agent；在此之前离开的读者不会恢复任何东西，因此只是浏览经过某个会话不会加载其日志。第一条提示词因此只需等待恢复的剩余部分：在真实数据副本上，打开 121 MB 会话 4.5 秒后发送的提示词在 1.7 至 2.5 秒内被接收，此前为 3.2 秒；恢复 731 MB 会话仍需约 15 秒。历史页只用一个尾部窗口校验空尾部切点，并用结束于该页自身切点的 `beforeSeq` 窗口服务旧页，因此一页只解码自己需要回看的那一段，而不是切点与调用方 cursor 之间的全部存储行；该窗口只读取后端选中的索引段，因此重复 `loadOlder()` 页不会重读完整日志，但第一个向后页会一次性构建 generation 索引：在实测 161 MB Session 上含构建共 2.17 秒，而预热页为 156–183 毫秒、完整读取为 3.20 秒。预热页通过一次批量帧解码器遍历解码所选段：2,000 行页实测 5.2 毫秒，而此前逐帧 await 解码为 111.9 毫秒。窗口校验所选行，而非完整日志的跨事件关系。若窗口不可用、未覆盖所请求切点，或后端无法服务 `beforeSeq`（包括 seeded 与历史日志），Host 会读取完整来源并返回相同结果。实时 Session、subagent 地址以及历史缺口修复保留来源路径，不增加窗口请求。cursor、`hasMore`、页对齐与投影 `asOfSeq` 语义保持不变。

恢复存储的 Session 时，若日志恰好结束于检查点 `$resume` 行的切点（用一次只读一个事件的尾部读取确认），则不读取日志，直接从投影检查点读取其 header 与 Agent preset；否则照旧观察完整 Session。提示词去重对窗口恢复的 Session 从第一个常驻事件开始扫描，并同时检查其收件箱中待处理的消息：更早接收的请求在设定窗口的那次压缩之前就已被消费，不会再有客户端重试它。

队列编辑仅允许用非空文本替换待处理内容。

`session.attachment` 接收 `{ sessionId, attachment: ImageAttachmentRef }`，并把完整引用交给 `AttachmentStore.readImage()`，不读取或遍历 Session 历史。Client 通过 `session.readAttachment(ref)` 传入消息中的引用。连接身份认证和 Gateway 权限检查仍然适用；`sessionId` 为该接口的权限检查指定 Session 资源。授权通过后，处理函数不检查该 Session 是否存在，也不会仅因其不存在而返回 `session/not-found`。获准调用的身份可以读取同一存储中的任意图片，包括仅被其他 Session 引用或未被任何 Session 引用的图片。响应在把 ID、媒体类型、字节数、宽度和高度与存储字节校验后，保留传入的引用。可选的 `name` 和 `originalDimensions` 作为调用方提交的显示信息原样返回，不根据文件校验。对象缺失或无效时返回明确的附件失败。Client 的历史图片缓存按 Session 和附件 ID 保留一份结果与浏览器 URL。

本控制器通过 `ctx.plugin` 组合 `ArchivedSessionGate`：在 Agent 注册表、Session store 与 Workspace 注册表就绪后加载，随控制器一起释放。它的 `agent/pre-step` 监听器会拒绝为已归档会话或其子代理子孙——沿可用的 Session header 读取，从不包括 fork——提出的步骤，因此迟到的唤醒投递会让该回合以 `blocked` 收口而不发出模型请求；取消归档即为整条血缘解除门禁。Subagent runtime 另行检查保留的创建祖先，覆盖中间创建者已离线的托管后代。已归档会话仍在跑的工作由各自的 owner 通过 Workspace 注册表的归档准入（[接缝](../../workspace/workspace/README.zh.md)）报告与停止：运行中的回合由 [Agent 注册表](../../core/agent/README.zh.md)负责，所属任务由[任务注册表接缝](../../jobs/jobs/README.zh.md)负责，子代理子孙由 [Subagent](../../subagent/subagent/README.zh.md) runtime 负责，提醒由 [Schedule](../../schedule/schedule/README.zh.md) 插件负责；本控制器自己不报告任何内容。

<a id="client-references"></a>
## Client 引用

`sessions.retain(target, { source, connection?, facets?, signal? })` 立即获取一个精确 Client generation 的引用，并启动其共享的首次历史打开。目标是已知 Session id 或持久的直接父子 subagent 地址；Host 在打开历史时校验显式地址。返回引用支持幂等的 `release()` 和 `Symbol.dispose`；其 `ready` Promise 跟随共享的 `Session.open()` 结果，并在该次尝试结算时解析为确切 binding，包括 Remote failure 以 `openState: 'error'` 表示的情况。仅当 `Session.open()` 拒绝、等待方取消或引用提前释放时，`ready` 才拒绝。取消一个等待方不会取消其他 owner 的打开。`sessions.using(target, options, operation)` 等待该次结算，持有引用直到回调结束，并传播被拒绝的就绪与回调失败。

引用保活本地会话数据、作用域 Context 和历史流，不保活 Host Agent。普通 Session 不因保留引用而添加目录行。已保留且具有明确直接父子地址的 subagent 即使尚未收到父目录，也会保留兜底行并通知列表读取方；这些行不加入 Host 列表成员集合。Fork 标题设置直接发送 rename 并应用返回的标题投影，不 retain 子会话，也不打开其历史。最后一个引用释放时，generation 先退出可访问映射，再执行清理；后续获取可以为同一 id 创建新 generation。`binding(id)` 和 `scope(id)` 只借用已有 generation。`retainInfo(id)` 独立于目录成员关系观察稳定的只读来源计数，不执行历史 I/O。消费方来源键可通过声明合并扩展；导航和完成确认属于 UI 消费方，不属于本控制器。每个引用都保活 Session 对象及其作用域。`connection` 默认为 `true`，同时保活 Session 自己的事件连接及其维持最新的事件窗口；没有引用保留连接时，Session 断开连接、清空窗口并保留发送回显等本地状态，下一个保留连接的引用按首次打开的流程重新连接。`connection: false` 的引用在 binding 建好时即就绪。`facets` 指明由 owner 声明、基于这些数据的计算，例如 `conversation`。连接仍在而最后一个子要素被释放时，Session 只让按 Turn 对齐的最后一页可见，更早的条目由其事件流留在内存里，读页时先从本地返回、不发请求，用完后再走 Host 分页。owner 通过声明合并扩展 `SessionRetainFacetMap`；只有值为 `true` 的键才被保留，该集合在引用生命周期内固定，`retainInfo(id)` 在 `retainedFacets` 中报告各子要素的正计数，在 `connectionCount` 中报告保留连接的引用数，为零时字段不存在。控制器只计数，不解释子要素含义或其依赖。所有权与清理规则见 [Client 会话引用](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.zh.md)。 模式未知的子代理地址允许读取历史，但仍校验直接父级的一致性；访问权单独按子 Session 检查。成功恢复 descriptor 后确定展示模式；失败只影响该子会话。控制请求仅携带目标 id，由 Host 检查是否支持继续执行。Client 快照仅保留子代理地址；是否能接收续接输入由运行时校验。

`@deepseek-ai/dsh-api-session-controller/client/directories` 导出无运行时导入的目录读取函数，客户端插件内联它们而不是导入本插件的 bundle：`selectSessionDirectory(state, sessionId)` 从列表快照选出 Session 的目录（投影的 `workingDirectory`，否则为该行的 header 目录），供 `useSessions` 选择器使用；`sessionDirectory(sessions, sessionId)` 在手势发生时先读已连接 Session 的投影面、再读列表快照。文件视图、地址基准、在应用中打开操作和相对路径都使用这个目录。

<a id="session-media-references"></a>
## 会话媒体引用

当 `connection`、`fs` 与 `attachments` 均被组合时，`SessionMediaReferences` 在鉴权 `connection.fetch` 通道上挂载 `GET|HEAD /api/file?path=<绝对路径>`。它通过 `ctx.fs` 读取普通文件，包括已注册工作区之外的临时路径与远程提供方中的文件。目录包含关系与 MIME 类别均不限制访问；`mime-types` 提供响应类型，未知扩展名使用 `application/octet-stream`。GET 复用 `readBytes` 执行读取前及读取中的字节限制；HEAD 只读取元数据。所有文件均使用 `ctx.attachments.imageLimits.maxImageBytes`（通常为 50 MiB）；超过此上限返回 413。`v` 参数与文件当前 `ctx.fs` 版本不同（包括没有该参数）的请求，会收到 `private, no-store` 的 302，跳转到只含 `path` 与当前 `v` 的同一路由；版本化响应为 `private, max-age=31536000, immutable`，因此浏览器在文件变化前复用缓存内容，私有文件内容可能进入浏览器磁盘缓存。响应包含完整文件，忽略 Range，并携带 `nosniff` 与沙箱 CSP，使直接打开的 HTML/SVG 无法以 API 源身份执行脚本。客户端重写位于 `ui-chat`（`AssistantMarkdown`）；音视频文件响应已可用，Markdown 音视频播放器节点仍是独立工作。

GUI 模型选择要求确切提供方／模型对出现在可用目录中；不可用的选择以 `session/model-unavailable` 拒绝。提示词准入保留已保存的路由，不按目录可用性阻断发送，由请求执行报告凭据缺失或模型不可用。`initializeDefaultModel()` 在账号登录后、其他提供方均未配置 API key 时，将第一个可用账号模型保存为默认模型，已保存的默认模型若是账号目录仍列出的模型，则连同其推理强度一并保留；凭据检查使用已配置的引用，不依赖模型是否可用。提供方没有可用模型时，初始化以 `session/provider-models-unavailable` 拒绝。一次性选择会传入 `saveDefault: false`，使 `session_create` 可以为新 Session 指定路由而不修改默认 profile。可用性变化不会替换模型或改写会话选择。

`selectModel` 成功返回表示会话模型选择已记录，不等待默认 profile 设置保存。循环注册该投影；变更从下一个步骤开始生效，已准备的步骤保留捕获的选择。默认设置在后台按提交顺序保存；保存失败会记录警告，并保留会话选择。尚未记录选择或请求的会话通过 `AgentOptions` 的动态访问器读取最近一次成功保存的默认值。显式选择即使与默认值相同也会记录。省略推理强度会清除显式强度，让每次请求使用适配器默认值。

-----

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `idleSessionRetentionMs` | `60000` | Controller 自己持有、已持久化的空闲 Agent 保持驻留的毫秒数；`0` 禁用淘汰 |
| `nativeOpen` | 平台探测 | 是否能把 Session 工作区路径交给原生桌面打开器 |
| `listWorkSliceMs` | `16` | 列表工作时间片，单位为毫秒，取正整数；在完整条目之间检查 |
| `listCacheReadConcurrency` | `16` | 列表通过 `cachedSnapshotAsync` 同时读取投影缓存记录的冷条目数，取正整数；没有该接口的缓存逐条读取 |
| `projectionPageFoldConcurrency` | `1` | `session.projectionPage` 为检查点缺少分页键的 Session 同时进行的存储日志折叠数，取正整数；其余读取排队等待 |
| `historyPageMaxBytes` | `0` | 一页可携带的记录序列化 UTF-8 字节数，超过即在消息组边界停止；`0` 关闭上限 |
| `historyWindowFirstEvents` | `256` | 设置了 `historyPageMaxBytes` 时，一页或一次 opening 的首次有界存储窗口读取请求的事件数，取正整数；上界不足以到达日志最后一个轮次分界时，要再读一次同一段尾部 |
| `windowActivationDelayMs` | `2000` | 带 `activate` 的 window-first 打开在后台恢复 Agent 之前需保持 follow 的毫秒数；`0` 表示首帧送达后立即恢复 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-session-controller)是所有受支持字段及其 JSDoc 的完整来源。

Controller 自己持有的 Agent 在空闲且没有待处理收件箱输入、存活子 Agent 或运行中／停止中的任务时可被淘汰。历史 follower 仅在开场帧交付前保留 Agent；之后它释放完整 Session 观察，同时保持事件监听器工作。到期后，Controller 会刷新 Session、通过持久层确认它，再只释放自己持有的实时句柄；Session 列表项、已打开的 follow 和持久历史仍然保留，下一个会激活 Session 的操作会冷恢复它。没有持久层时，Agent 保持驻留。

-----

Blockquote 作为普通 prompt 文本传递，不携带 quote 元数据。本地提交回显与持久消息使用同一文本渲染规则；队列编辑替换 content，同时保留 prompt 关联信息。

空的 `prompt.content` 数组仅在普通 Session 空闲、最新失败符合继续条件且使用 queue 模式时请求新轮次。待消费的用户输入阻止准入，非唤醒的注入上下文保留。`conversationContinuation` 提供共用的六码手动策略，独立于提供方重试配置。输入遵循普通 inbox 和 Loop 准入，记录带 `source.kind: 'retry'` 的空 `user/message`；输入身份与调用方元数据用于去重和恢复。仅含空白的文本块仍无效。

<a id="model-experience"></a>
## 模型体验

无；任何模型可见效果都由被调用的 Agent 命令负责。

#### KV Cache 影响

无直接影响；模型请求仍由 Agent 和 LLM（大语言模型）包拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 单个摘要、查询提供方自身的枚举、最终排序和响应序列化都可能超出列表时间片目标；它不是 Host 延迟的硬上限。
- 图片字节上限不校验解码后的尺寸或像素数。
- follow 恢复失败会对调用方可见，而不会无限重试。
- `historyPageMaxBytes` 只在消息组边界裁剪，因此单个轮次若携带超大工具结果，该页仍可能超出上限。
- 冷的非实时历史打开不依赖投影检查点：有界窗口以缺失的投影块提供首个快照，整会话数值在按需的精确 `session/projections` 读取完成前保持不可用。早于新注册客户端可见键的检查点仍会被省略，附加的基线也可能落后于窗口 cursor。第一个向后页通过在读取进程内按帧统计行数（而不是解码每个事件）同步构建后端的 generation 索引；预热页复用每个进程一个有界的已解析伴随文件 memo，而缺失、过期或不一致的伴随文件仍会重建。
- 浏览器原始字节上传使用一次不带断点续传偏移的流式 HTTP 请求；重试会从第零字节重新传输整个文件。
- Fork 标题递增会在 Host 规范化候选标题之前，先将其与客户端列表比较：同一来源的并发 Fork，或被 Host 按字节上限截断的标题，仍可能产生重复标题。
- 文件引用补全使用共享 Agent lookup，因此可能恢复冷 Session；`skills/list` 目录是不激活 Agent 的 skill 元数据读取路径。
- 受理/运行的展示记忆只存在于客户端内存，页面重载后即丢失。
- 该记忆不在 tab 之间共享：同一会话可能在一个 tab 中已转正，在另一个 tab 中仍显示为 `New Session`。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
