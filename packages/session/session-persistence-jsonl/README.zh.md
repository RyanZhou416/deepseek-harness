---
description: "面向部署方与维护者的随产品交付 JSONL 会话持久化后端说明，用于选择、配置或排查带可选 Zstandard 压缩的逐会话持久日志。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-persistence-jsonl

[English](README.md) | 中文

## 概述

`dsh-session-persistence-jsonl` 把每个会话存为当前的仅追加 JSONL 日志，并保留不可变的历史格式 generation——默认以带校验和的 Zstandard 帧存储，禁用压缩时以换行分隔的原始文本行存储。它通过持久化句柄提供当前逻辑 `SessionEvent` 流，因此格式迁移、压缩、历史解码与崩溃恢复仍是存储内部细节。当消费方需要按会话的磁盘文件时选择它；选择 `compression: 'none'` 后日志可作为纯文本按行读取。根目录是唯一必填配置；持久性、延迟实体化、[受支持的历史格式迁移](../session-format-catalog/README.zh.md)与撕裂尾部崩溃恢复都随后端提供。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当组合需要由按会话文件支撑的持久会话时挂载此后端。常用路径是显式的：加载会话服务、挂载后端，然后给出根目录。

### 何时选择

当消费方受益于每会话一份产物——导航、外部工具或可逐行读取的原始日志——时选择此后端。内置 profile 默认使用此提供者。[SQLite 提供者](../session-persistence-sqlite/README.zh.md) 是独立插件，在首次打开时导入现有 JSONL 历史。后端把会话保存在部署控制的根下：项目本地、共享、临时或集中式。

### 最小配置

```yaml
- name: '@deepseek-ai/dsh-session-store'
- name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: /absolute/path/to/session-logs
```

`root` 必填且无默认值：`process.cwd()` 默认值会随进程 cwd 变更而分散会话文件。现有根必须是可读目录；缺失根在第一次实体化时创建。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `root` | 必填 | 所有会话文件的根目录 |
| `compression` | `'zstd'` | 物理编码：`'zstd'` 带校验和帧，或 `'none'` 换行分隔 UTF-8 文本 |
| `listConcurrency` | `3` | 每个列举队列同时进行的目录、header 与 stat 读取上限：完整列举共用一个队列，跳过被排除 Session 目录的列举（普通 Session 列表）共用另一个，因此后者不会排在完整列举之后 |

JSONL fork 创建会把提供的子会话历史复制到子文件，再返回写句柄；它不读取父会话文件。读取打开会等待本进程中正在关闭的写者排空后，再读取该会话历史；排空失败会停止打开。

实时事件的写入批处理不是配置：批处理窗口是该 seam 在每个写句柄内部的调度策略。

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-session-persistence-jsonl)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 磁盘布局

每个会话在可读项目目录下获得一个会话自有目录。每个规范 generation 都以版本与文件名一致的物理 header 开始。当前格式为每个持久事件存储一行；冻结的 v0 与 v1 reader 也能理解其历史 packed Assistant delta 行。当前格式在 header 中存储 `isSeeded`，并从最后一个带标记的 `session/end-seed` 推导 inherited cut；历史 codec 则转换其数字 `seedLength`。格式 catalog 会在句柄暴露当前逻辑值之前完成该转换。当前存储记录使用下文所述的无损来源序列表示。根目录还保存 `.session-catalog.json`，这是以会话目录名为键的 header 缓存：每条记录包含 header、其格式状态，以及观察到时的日志大小与修改时间；只有当两者仍然匹配时列表才信任该条目，否则重新解码 header。缺失、损坏或过期的 catalog 会通过这条回退路径重建；删除它是安全的，但会让下一次列表读取每个 header。generation 旁可能在一次向后窗口读取之后出现 `<generation>.window-index.json` 伴随文件：它记录该 generation 按行对齐的解码段，运行时 generation 选择会忽略它，删除它是安全的，因为下一次向后读取会重建它。

```text
<root>/
  --<normalized-cwd>--/          # readable project directory (or _no-cwd/)
    <encoded-id>/                # session-owned directory
      session.jsonl.zstd         # released v0, compressed root
      session.v1.jsonl.zstd      # released v1, compressed root
      session.v2.jsonl.zstd      # released v2, compressed root
      session.v3.jsonl.zstd      # released v3/current, compressed root
      session.jsonl              # released v0, raw root
      session.v1.jsonl           # released v1, raw root
      session.v2.jsonl           # released v2, raw root
      session.v3.jsonl           # released v3/current, raw root; later versions use vN
```

会话 id 在使用前被单射转义为一个安全路径段（无遍历、无冲突）。规范化 cwd 让项目目录保持可读、便于导航；规范化相同的 cwd 字符串共享项目目录，而会话 id 仍选择不同会话目录。运行时操作选择数值最高的规范 generation，格式拒绝诊断会点名该绝对路径，让操作者能找到构建拒绝解读的原始日志。

### 持久性与崩溃语义

会话延迟实体化：`create(header)` 不写入任何内容并返回持有的写句柄，句柄的第一次 `append` 通过无覆盖发布写入并 `fsync` 编码后的 header 与第一批——因此已创建但从未 append 的会话不留下任何磁盘内容，除非其所有者调用 `handle.flush()`，以无事件的单个 header 帧发布它。后续每个批次追加行或一个压缩帧，并在 append 完成前 `fsync`；捕获到写入或同步失败时把文件回滚到之前的字节长度。已提交事件绝不重写。崩溃后，已存储日志保留被中断的最终轮次——已提交前缀中的每条记录都保留下来，由执行恢复的读方通过其写句柄追加合成 closer。不完整的最终原始行会被丢弃。撕裂的最终 Zstandard 帧只贡献其中完整解码出的 JSONL 记录；写句柄会截掉撕裂字节，并在第一次新批次之前持久重写这些恢复出的记录。完整已提交帧中的校验和、解压或结构失败以损坏拒绝。

当前代际扫描器在处理可恢复尾部之前，执行当前编解码器所有者的结构准入检查。已退役的必需 PTC 标签与 `request/header.header.system` 即使出现在较早的畸形行之后也会导致文件被拒绝；恢复绝不将它们作为普通损坏尾部数据截断。

卸载后端时，会先等待经由 `sessionPersistence` 注入所触发的消费者卸载，再移除实时事件监听器、排空并关闭剩余句柄。消费者必须在该注入作用域中注册清理；无依赖关系的作用域，以及显式关闭的 Session 或句柄，各自遵循其生命周期。通过代码挂载时，使用插件命名空间（`import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'`）调用 `ctx.plugin`，并通过 `ctx.sessionPersistence` 访问存储。

### 读取日志

已实体化的 `stat`、`list` 与 `listHeaders` 快照在转换后的逻辑 `header` 之外，通过 `formatStatus` 保留格式 catalog 的头部分类。已实体化的 `stat` 与 `list` 快照还包含选中物理 generation 的 `location: { kind: 'jsonl', path }`。只读准备不会改变所选历史版本；发布后继之后，状态才变为 `current`。尚未实体化的待定 Session 省略 `formatStatus` 与 `location`。

`open(id, 'read'|'write')` 选择最高规范 generation。当前格式输入走普通快速路径。对于历史输入，只读 open 会单遍解码并迁移源、校验当前逻辑结果，然后在不发布后继的情况下返回。写 open 会在可用时复用按 revision 为键的 preparation，否则执行同一套 preparation，再按有界分片编码同目录临时文件、在 Worker Thread 中校验、复查源修订，并在返回前以不覆盖方式发布当前后继。源保持逐字节不变。如果源在 preparation 后发生变化，该次写 open 会失败，已经返回给读方的逻辑历史不会被替换；后续写 open 会针对新的 revision 重新执行 preparation。后端在 memo 化前冻结已解码的 event graph，并在此时将其标记为 `shared-frozen`；每个嵌套对象和数组都会冻结，句柄读取和 slice 即使为空也保留该状态。只有尚未实体化的 pending 空日志报告 `detached`。`stat(id)` 与 `list()` 只选择并转换最高 generation 的 header，不读取事件行，也不启动迁移；快照携带所选文件的 `sizeBytes` 与尽力而为的修订号。当前格式修订号标识该文件；历史格式修订号还包含持久化根目录中所选文件的指纹，因此子日志变化会使缓存的逻辑事件失效。指纹只读取文件系统元数据；无关变化也会保守地使历史修订号失效。一次 `list()` 为其历史条目共用一个全库指纹。后续 `list()` 在文件修订号未变时复用上一次完整列举的 header，因此只读取已变化日志的 header。`listHeaders()` 从同一次元数据扫描中选出相同的 Session，但不返回修订号，因此绝不会为指纹去读取或 stat 被跳过的目录，只取头部的调用方也就不必承担全库成本。选择 `compression: 'none'` 后，日志是外部读取方可直接消费的换行分隔文本；压缩默认值必须经后端读取。

后端还实现可选的有界窗口能力。`readWindow(id, request)` 返回当前 generation 最新的连续事件，而无需解码被省略的前缀：对于 Zstandard 存储，它扫描完整帧边界，只解压覆盖所请求事件上限所需的尾部帧，在第一条所选行的序号上播种当前 codec，并且只解码这些行；对于 `compression: 'none'`，它以同样方式选择尾部换行分隔行。`beforeSeq` 请求通过持久 generation 索引向后分页。该索引记录按行对齐的解码段——Zstandard 每个完整帧一段，纯文本每 256 行一段——包含每段的字节范围、首行与首序号、事件数，以及 generation 的大小与修改时间。缺失、过期、损坏或不一致的索引会用一次对 generation 的完整帧遍历重建，并通过同步临时文件与原子重命名持久化；只读 generation 目录会提供已校验的构建结果而不保存它，且重建通过一次同步多帧解码器遍历解压整个 generation——绝不逐帧 await 一次解压——并按帧统计换行分隔的记录数，而不是逐事件解码；服务窗口所用的播种严格解码器仍会证明所选行，而计数的行无法一一解码为事件的 generation 会回退到完整读取。向后读取选择覆盖所请求行的尾部段，只读取这些段的字节范围，在读取后复查 generation 的大小与修改时间，通过一次批量帧解码器遍历只解压所选段，在最早的所选段处播种 codec，并丢弃所请求切点以下的行。结构有效但与字节不符的索引会触发一次重建与重试。一个有界的进程内 memo 按所选 generation 的精确路径、字节大小与修改时间保留每个被接受的解析结果，并以伴随文件自身的文件身份作为附加守卫：预热页复用该解析而不再读取伴随文件，并发读取方共享一次解析，generation 变化或伴随文件被替换、截断或删除时，会像未缓存路径一样重新读取并重建；generation 消失时会释放其条目并保留完整读取回退，且后端卸载时释放该 memo。请求默认 2,000 个事件，上限为 10,000。当仅存在历史 generation、header 为 seeded（其继承切点位于被省略的前缀中）、日志带有撕裂尾部或某帧未结束于记录边界、所选行未解码为正好所请求的序号、索引无法构建或校验、或 `beforeSeq`/`maxEvents` 不是有效边界时，后端返回 `undefined`——绝不返回部分或猜测的窗口；调用方随后读取完整日志。返回的 `SessionWindow` 携带存储的 header、最后一个事件的 `cursor`，以及窗口从 seq 0 之上开始时的 `hasMore`；其继承数量为零，因为 seeded 头部走完整读取。在一份实测 161 MB（182,347 事件）压缩日志上，读取最新 2,000 个事件约需 0.21–0.34 秒，预热后的 2,000 事件 `beforeSeq` 页约需 156–183 毫秒，完整读取约需 3.20 秒；所有尾部、预热及抽样的旧页窗口（92 页）都与完整读取切片逐事件相等。首个向后页仍需先同步构建索引才能应答。逐事件解码的旧构建在该日志上端到端 2.17 秒（其中建索引约 2.01 秒，解压阶段单独为 447.5 毫秒）；按记录计数的遍历执行同一次帧遍历而不解码每个事件，因此成本更低；进程已保留约 1.3 GB 时该首次页可慢到约 3.28 秒。持久化的 sidecar 与旧逐帧构建产生的 sidecar 逐字节相同。

`openWindow()` 获取写租约，通过同一个尾部窗口读取器读取尾部事件（日志超过 `endHint` 时最多扩大三次窗口），并以此预载句柄；该句柄上更早位置的读取改读存储日志。对于 seeded 或历史 generation、撕裂尾部、在 `fromSeq` 之前就结束的日志，以及任何无法校验的窗口，它都会拒绝并释放写声明与租约。`readPrefix()` 同步读取文件并从头解码行，直到拿到所需数量，忽略撕裂的最后一帧或最后一行。

完整读取——或在表文件尚不存在时对未建表日志执行 `readWindow`/`openWindow`——不小于 `frameTableMinBytes`（默认 4 MiB，`0` 表示任意大小）的非 seeded Zstandard generation 时，会在旁边写入 `<generation>.frames`（窗口读取在后台协作构建，绝不覆盖既有或未知格式的表）：一个只追加的表，每个物理帧一条固定 24 字节的记录，保存该帧的字节范围、首行与行数。最新的 `readWindow` 与 `openWindow` 在该表上二分查找，只读取表写入后追加的字节来扩展它，并且只读取窗口需要的帧；带种子的严格解码器仍会校验每一条返回的行。表的头帧、最后一帧或范围与 generation 不一致时会被删除，其他任何失败都回退到读取整个文件。在 752 MB 的会话上，最新 2000 个事件的窗口从 514 ms 降到 50 ms。

打包后的校验器向 Worker 传入绝对路径字符串，由单文件运行时通过内嵌文件系统解析。校验只有在 Worker 自然以退出码 0 结束后，才接受其成功响应。并发配额一直保留到该次退出；取消或 Worker 错误会先终止并等待 Worker 退出，再使校验失败。

历史正文准备通过 [V3→V4](../session-format-v3-to-v4/README.zh.md) 补齐父目录：从 header 找到候选直属子 Session，通过历史编解码器逐个读取其自身 descriptor，保留紧凑证据与来源修订。此过程不准备子目录，也不发布子后继。不可读或不支持的 header（包括损坏的 Zstandard header 帧）不参与发现，也不出现在 `list()` 中。直接访问损坏的压缩 header 仍会失败；header 的 I/O 错误与取消错误继续传播。子日志解码或 descriptor 字段失败会产生带子路径的警告；父目录没有完整条目时，通过 `subagent/catalog` 保留 header 身份信息。健康子项和已有父目录项仍可使用。打开损坏子 Session 时仍报告该子会话的错误。缺失、不支持或多个 descriptor 同样生成模式未知的目录项，不编造标签。已发布的未知条目仍可浏览；读取子历史时会重试实际日志，并从有效 descriptor 确定模式。准备返回、复用与发布前会重新检查成员集合及已检查来源的修订，也包括读取失败的子日志，使修复后的子日志能够使旧准备缓存失效。来源变化时只读打开重试一次，写打开拒绝发布。取消仍会中止操作。当前 V4 打开跳过发现，并在暴露事件前校验目录字段、唯一性及当前投递归属。

历史格式的 `stat` 与 `list` 修订号需要与根目录 Session 数量成正比的元数据工作。首次正文准备扫描所有所选 header 并解码直属子正文；复用准备缓存仍扫描成员集合并检查修订。只读访问从不发布升级，因此冷进程与被淘汰的准备缓存会重复这些工作。当前 V4 正文读取和修订号避开历史全库扫描，`listHeaders()` 则让只取头部的调用方也避开它。见[实测成本与诊断命令](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md#catalog-scan-measurements)。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节说明物理编码与写入路径；可观察约定已在[使用本包](#use-this-package)中说明。

### 设计理念

该后端拥有自己完整的存储运行时（`src/storage.ts`）：`JsonlSessionHandle` 承载逐句柄修改链、带固定批处理窗口与 single-flight 排空的已路由实时事件缓冲、单调读取与幂等 close；一个 tracker 持有进程内单写者认领、teardown 清扫所遍历的打开句柄集合，以及后端自己的会话监听器所路由进的已创建但未实体化待定会话。历史正文读取共享每个 Session 唯一的一次 Decode/Migrate preparation，按 revision 为键的有界 memo 让紧接的观察到恢复交接复用该解析；第二个有界 memo 为预热向后页保留每个被接受的窗口索引，以 generation 身份与伴随文件自身的文件身份为键；backend 在 memo 化前只对每个 event graph 深度冻结一次，因此后续 handle read 无需复制或再次冻结。只有写 open 才发布准备好的后继。本包暴露插件导出与配置类型——具体类是私有的，因此消费方只耦合 `ctx.sessionPersistence`，其可观察行为由共享 seam 测试套件（`runPersistenceContract`/`runLiveWritePathContract`）钉住。物理修订号组合 device、inode、size 与纳秒时间戳，供准备缓存、稳定读取重试及发布检查使用。历史格式的公开修订号还加入所选路径排序后及其物理修订号的 SHA-256 指纹；锁文件与保留但未被选中的代际不参与计算。

### 物理编码

默认产物是独立 Zstandard 帧 的标准拼接：一个仅包含 header 行的带校验和帧，后跟每个持久 append 批次一个带校验和帧，使用 Node 内置 Zstandard API 的默认压缩级别（无级别开关）。当前格式为每个事件写一行；`sourceEventSeqs` 使用无损存储形式：至少包含三个序列号的连续段会变成 `[start, end]` 区间对，其他列表原样保留；读取时会展开回精确的内存数组。历史迁移会复用一个 Zstandard decoder，让已解析行流经有状态格式 Stage，并通过一个压缩 context 以约 1 MiB 主线程分片流式写入当前记录，同时只保留最终当前事件、有界 decoder 状态与必需的序号重映射表。列表只读取并验证 header 帧。`compression: 'none'` 保留相同的存储形式逻辑行，但不使用帧压缩。一个根只属于一种编码：完整列举会拒绝任何被访问到、却持有另一后缀的 Session 目录，定向查找会拒绝它所访问的 Session 目录；因此混合根会在发现阶段以及每次访问受影响的 Session 时失败，而首次访问不会启动单独的全库预扫描；写入只校验它要发布进的目录。格式迁移保留已配置编码，而压缩转换、混合根回退与双写仍不受支持。冻结的 v0 与 v1 codec 仅为历史 generation 保留 packed-row decoder。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` schema、后端服务类与文件存储原语 |
| [`src/storage.ts`](src/storage.ts) | JSONL 句柄、已路由实时事件缓冲、进程内写入者记账、监听器、teardown |
| [`src/format.ts`](src/format.ts) | 日志路径派生、header 编码与当前记录扫描 |
| [`src/window.ts`](src/window.ts) | 为 `readWindow` 执行无索引尾部与索引化 `beforeSeq` 窗口选择、播种行解码以及所选范围读取 |
| [`src/window-index.ts`](src/window-index.ts) | 版本化 generation 索引 schema、结构校验、原子持久化与单次遍历重建 |
| [`src/window-index-memo.ts`](src/window-index-memo.ts) | 以身份为键、供预热向后页共享的已解析窗口索引有界 memo |
| [`src/generation.ts`](src/generation.ts) | 单遍历史还原、有界 stage 编码、源 revision 检查与排他后继发布 |
| [`src/migration-verifier.ts`](src/migration-verifier.ts) | stage 与竞争 generation 校验的 Worker 生命周期 |
| [`src/zstd.ts`](src/zstd.ts) | Zstandard 帧压缩、解码与帧扫描 |
| [`src/win32.ts`](src/win32.ts) | Windows write-through 发布与目录创建 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享持久化模型逐步进入同级后端与物理格式决策。

- [会话持久化子系统](../../../docs/subsystems/persistence.zh.md)——后端无关的服务语义与提供方关系。
- [会话持久化 seam](../session-persistence/README.zh.md)——本后端实现的服务约定。
- [已发布 Session 格式迁移](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md)——不可变 generation、相邻迁移边与发布规则。

-----

<a id="model-experience"></a>
## 模型体验

### 恢复的对话历史

#### 模型看到什么

JSONL 存储不会向实时请求提供提示词或 schema。加载会恢复已存储的表层历史，并保留之前的请求 header 用于重建；新 loop 组合当前 envelope。恢复会用 `TOOL_NOT_STARTED` 平衡没有持久调用的 assistant 请求；持久调用无结果时则变为 `TOOL_OUTCOME_UNKNOWN`，它要求模型只重试只读或幂等工作，并验证可能的副作用或询问用户。嵌入式 Assistant stream 与仅日志 attempt 不会重复生成消息。

#### Token 影响

实时请求不新增 token。恢复后的 agent（智能体）会因保留的历史、当前 envelope，以及每个中断调用中以引用形式加入的修复结果文本而消耗 token。

#### KV Cache 影响

JSONL 存储不修改实时请求前缀。只有重建历史、当前 envelope 与模型路由匹配时，恢复 loop 才能重用提供方缓存；崩溃修复结果仅追加。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明本后端何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是任务积压。

- **格式迁移保留已配置编码，且只支持 catalog 中的链**——本 build 把受支持的历史代迁移到当前格式；更改压缩需要独立根，保留的旧版本不提供自动 fallback 或 downgrade 支持。
- **错误的 `compression` 值由发现阶段报告，而不是由新的写入报告**——后端在首次访问时不运行全库扫描：完整列举会拒绝持有另一编码的 Session 目录，定向访问会拒绝它读取的目录，写入只校验自己的目录，因此在冲突的根下创建的新会话会在下一次完整列举时暴露，而不是在创建时。
- **平铺文件存储布局不加载**——加载前使用独立根，或将预发布产物移入项目/会话目录布局。
- **压缩文件不能直接按行读取**——使用后端加载；或在写入新根前选择 `compression: 'none'`，供外部行读取方使用。
- **向后窗口分页依赖可重建的伴随文件**——最新窗口保持无索引：它仍会读取完整文件字节并扫描每个帧边界，只解压尾部帧。在小型或中型日志上，逐帧解压这些尾部帧可能使最新窗口比一次完整读取更慢，因此消费方可以对小型存储来源改用完整读取。大日志上的第一个 `beforeSeq` 页要付出一次对 generation 的完整帧遍历来构建 `<generation>.window-index.json`，该构建在读取进程内同步完成，没有后台或并行预建；在实测 161 MB 日志上该首次页约为一次完整读取的 0.68 倍，此后同一进程内的每页都会复用该伴随文件的有界进程内解析结果，缺失、过期、损坏或不一致时会重复重建。seeded 头部与历史 generation 保留完整读取路径。
- **不删除会话文件**——日志在 `root` 下累积，直到外部移除；seam 无删除接口。
- **每会话一个活动写入方**——写句柄认领在所属后端实例内排除第二个写入方，内核锁（`session.lock` 上的非阻塞 `flock(2)`；Windows 上为由该路径派生的命名内核信号量，零文件系统足迹）排除其他所有实例与进程；锁在以写模式打开既有产物时立即获取，新建会话则仅在首次实体化写入之前获取，因此未实体化的会话不留任何文件系统足迹。崩溃持有者的锁随其进程消亡，会话立即可再写入，而活着但卡死的持有者会阻塞写入方直到其进程退出（POSIX 上删除锁文件即放弃该排他；释放本身从不删除它）。咨询式 `flock` 在部分网络文件系统（NFSv3）上不可靠，Windows 信号量名按登录会话隔离。
- **根作用域的并发卸载不保证顺序**——Cordis 可能在提供者等待消费者清理前，已将正在卸载的消费者移出注册表。此处的依赖顺序仅覆盖移除该提供者所触发的消费者卸载。
- **POSIX 实体化需要硬链接支持**——第一次 append 使用 `link()`，使同 id 竞态失败而不覆盖已提交日志；Windows 使用无替换 write-through rename。
- **POSIX 写入需要匹配的预编译系统 addon**——[`node-addon-system`](../../../native/system/README.zh.md) 提供异步 flock，无须在用户侧编译。addon 缺失时拒绝写入所有权；Windows 保留其信号量实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
