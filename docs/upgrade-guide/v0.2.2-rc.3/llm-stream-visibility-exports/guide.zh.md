---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-llm` 不再导出五个流可见性 helper；请改用 token/chunk 取值函数或本地判定。"
---

# `@deepseek-ai/dsh-llm` 移除五个流可见性导出

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-llm` 不再从包根或 `./assistant-stream` 入口导出 `isVisibleChunk`、
`chunkHasVisibleText`、`runFirstVisibleTime`、`assistantStreamHasVisibleContent`、
`assistantStreamHasVisibleText`。它们没有第一方调用方，行为只是对仍然导出的流 chunk 做一层薄判定。

导入过其中任意一个的外部插件会在构建期报缺少导出。其余不变：chunk 类型、累加器、token 取值函数
与两个适配器的扩展 API 保持现有形状。

## 迁移

1. `assistantStreamHasVisibleContent(chunks)` / `assistantStreamHasVisibleText(text)` 改为对
   `assistantStreamChunks(chunks)`（或你已持有的累积流）做本地折叠。
2. `isVisibleChunk(chunk)` / `chunkHasVisibleText(chunk)` 改为本地判定。旧规则是：
   `text-delta` 或 `reasoning-delta` 且文本非空白；`block-start` 且 `blockType` 不是
   `text` / `reasoning` / `tool-call`；或 `block-end` 且块内文本非空白。
3. `runFirstVisibleTime(...)` 若你要的是"首个 token"，改用 `runFirstTokenTime(...)`；
   否则用你的本地判定给第一个命中的 chunk 计时。
4. 确认迁移完成：你的包能构建（`pnpm run build`），且
   `grep -R "isVisibleChunk\|chunkHasVisibleText\|runFirstVisibleTime\|assistantStreamHasVisible" <your-package>/src`
   无输出。
