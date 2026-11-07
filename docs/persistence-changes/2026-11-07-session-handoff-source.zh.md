---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-07-session-handoff-source

[English](2026-11-07-session-handoff-source.md) | 中文

## 概述

新增 `session-handoff` 消息来源变体，让后继会话记录某次接力正文来自哪个源会话、覆盖的源事件序号以及正文的 SHA-256 摘要。`user/message` 的 source 联合因此多一个变体。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

已有记录两个方向都仍然有效。读取方只投影消息的角色与内容，对不认识的来源类型直接跳过，因此早于此变体的构建会保留该记录、仅忽略它的来源类型；接力正文本身仍是普通的模型可见内容。既有来源的写入方不变，缺失 `session-handoff` 来源也不会被当成任何事实。同版本解释是安全的：一个未被识别的来源变体不会改变消息其余部分或整段日志的读法。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/api/session-controller/tests/session-handoff.host.spec.ts：13 个测试通过。pnpm exec vitest run packages/core/session：27 个文件通过。pnpm run typecheck：5 项门禁通过。pnpm run lint：0 个错误。

<a id="dev-note"></a>
## 开发备注

无。
