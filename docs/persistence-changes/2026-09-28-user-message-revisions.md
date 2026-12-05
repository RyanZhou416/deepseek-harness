---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-09-28-user-message-revisions

English | [中文](2026-09-28-user-message-revisions.zh.md)

## Summary

Records same-session human message revisions with optional replacement and pending-draft metadata, a bounded user-input projection, and the merge-time normalization of the prepared-request purpose union.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-09-28-user-message-revisions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-todo-reminder-source"
    after: "54d67cc93cfaaad4c5297ada2c7fe4ea43e11a8333d86142ac3c19cd26f8d728"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "5c7141680a932a4178523f28ee0eda8af3f038ce9ac1636bf0cf9297d386444a"
    decision: same-version
  - root: "event:llm/request-record"
    previous: "2026-10-15-claude-request-record-and-retry-disposition"
    after: "07a2d3cebb38b31956542cb5da3004c8ee5965bde94558a4a3b160882c753ea5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-todo-reminder-source"
    after: "01a819a06dfa377fc2f960add75fb7bf30d270906ac6e2a572d25914c63a86fb"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-todo-reminder-source"
    after: "71f1404c544be0de6c4250e0864637c0d03a6b2052b58ac1c24f1fb23dee556b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records remain valid. The four message roots gain only optional fields: pending revisions keep edited text for display and contribute no model message until processed input replaces them, and the userInput projection is a version-1 projection rebuilt from the append-only log. The prepared-request `purpose` union is recorded again after the upstream `LlmRequestPurposeMap` generalization added the `auto-review` variant; `purpose` is model-hidden metadata with no reader discriminator, so a reader that already handles `compaction`, `session-title` and `conversation` treats the added variant as opaque data and interprets no existing record differently. Session format version 4 and committed generations are unchanged.

<a id="verification"></a>
## Verification

Integration stage executed the persistence gates: `pnpm run verify-persistence-changes`, `pnpm run verify-persistence-catalog` and `pnpm run verify-persistence-formats`; the focused Session and conversation regressions recorded in the original acknowledgement are unchanged by the merge and run in the next stage.

<a id="dev-note"></a>
## Dev Note

None.
