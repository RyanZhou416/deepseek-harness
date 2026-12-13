---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-09-28-user-message-revisions

[English](2026-09-28-user-message-revisions.md) | 中文

## 概述

记录同会话人类消息修订（可选替换与待处理草稿元数据）、有界的 userInput 投影，以及合并时对已准备请求 purpose 联合的归一化。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-09-28-user-message-revisions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "46d5cf9bb9d393cf132009c5b88a13300597c577ed7a74a29afd73713e578437"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "0374ffb654e21a303d07330a7ce2b2b4c393af01cecc669eee83f78858266e26"
    decision: same-version
  - root: "event:llm/request-record"
    previous: "2026-10-15-claude-request-record-and-retry-disposition"
    after: "07a2d3cebb38b31956542cb5da3004c8ee5965bde94558a4a3b160882c753ea5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "dc2adc37de7c33454b8a8e6d737b485857b4e2d497f36f7f81faed89903407b1"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "aaaa44ccd414bc2e406fe0b8303637fd82857b31e1afd764ce48f1665252fa91"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效。四个消息根只增加可选字段：待处理修订保留编辑文本用于显示，在处理后的输入替换草稿前不贡献模型消息；userInput 是从仅追加日志重建的版本 1 投影。上游将 `GenerateOptions.purpose` 泛化为 `LlmRequestPurposeMap` 后新增了 `auto-review` 变体，因此已准备请求的 `purpose` 联合被重新记录；`purpose` 是模型不可见的元数据，读取方不以它作判别，已经处理 `compaction`、`session-title` 与 `conversation` 的读取方会把新增变体当作不透明数据处理，不会以不同方式解释任何已有记录。Session 格式版本 4 与已提交历史代保持不变。

<a id="verification"></a>
## 验证

本集成阶段执行了持久化门禁：`pnpm run verify-persistence-changes`、`pnpm run verify-persistence-catalog` 与 `pnpm run verify-persistence-formats`；原确认记录中的聚焦 Session 与对话回归不受本次合并影响，将在下一阶段运行。

<a id="dev-note"></a>
## 开发备注

无。
