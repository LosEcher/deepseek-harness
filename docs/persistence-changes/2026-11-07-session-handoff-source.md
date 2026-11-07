---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-07-session-handoff-source

English | [中文](2026-11-07-session-handoff-source.zh.md)

## Summary

Adds a `session-handoff` message-source variant so a successor Session records which source Session a handoff body came from, the covered source event seq, and the body's SHA-256 digest. The `user/message` source union therefore gains one variant.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-07-session-handoff-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "99887437d646d6a7974e79e81085104d53c2689eff992ca5e3176a391027b95e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "baccc20e394ea182b01d8184bfc7c6d66953393697425817e5d4203bcd7932be"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "45d6c8b7e7c54658250879c1cb45e6281a4e8a6bd4d14984fea6dd2ebce56042"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-10-13-liveshare-share-viewer-principal"
    after: "7e2c5e38adca58327a2b7948f816ffe2d6fba2b39d9ceb83b68e2ad18f607e0a"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records remain valid in both directions. Readers project a message's role and content and fall through message sources they do not know, so a build that predates this variant keeps the record and ignores only its source kind; the handoff text itself stays ordinary model-visible content. Writers of existing sources are unchanged, and nothing reads a missing `session-handoff` source as a fact. Same-version interpretation is safe: an unrecognized source variant cannot change how the rest of a message or log is read.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/api/session-controller/tests/session-handoff.host.spec.ts: 13 tests passed. pnpm exec vitest run packages/core/session: 27 files passed. pnpm run typecheck: 5 gates passed. pnpm run lint: 0 errors.

<a id="dev-note"></a>
## Dev Note

None.
