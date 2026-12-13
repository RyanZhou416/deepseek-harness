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
## Compatibility

Existing records remain valid. The four message roots gain only optional fields: pending revisions keep edited text for display and contribute no model message until processed input replaces them, and the userInput projection is a version-1 projection rebuilt from the append-only log. The prepared-request `purpose` union is recorded again after the upstream `LlmRequestPurposeMap` generalization added the `auto-review` variant; `purpose` is model-hidden metadata with no reader discriminator, so a reader that already handles `compaction`, `session-title` and `conversation` treats the added variant as opaque data and interprets no existing record differently. Session format version 4 and committed generations are unchanged.

<a id="verification"></a>
## Verification

Integration stage executed the persistence gates: `pnpm run verify-persistence-changes`, `pnpm run verify-persistence-catalog` and `pnpm run verify-persistence-formats`; the focused Session and conversation regressions recorded in the original acknowledgement are unchanged by the merge and run in the next stage.

<a id="dev-note"></a>
## Dev Note

None.
