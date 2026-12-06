---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-llm` stops exporting five stream-visibility helpers; use the token/chunk accessors or a local predicate."
---

# `@deepseek-ai/dsh-llm` drops five stream-visibility exports

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-llm` no longer exports `isVisibleChunk`, `chunkHasVisibleText`,
`runFirstVisibleTime`, `assistantStreamHasVisibleContent`, and `assistantStreamHasVisibleText` from
the package root or the `./assistant-stream` entry. They had no first-party caller; their behaviour
was a thin predicate over the stream chunks that remain exported.

Out-of-tree plugins that imported any of them stop building with a missing-export error. Nothing
else changes: the chunk types, the accumulator, the token accessors, and both adapters' extension
APIs keep their current shape.

## Migration

1. Replace `assistantStreamHasVisibleContent(chunks)` / `assistantStreamHasVisibleText(text)` with a
   local fold over `assistantStreamChunks(chunks)` (or the accumulated stream you already hold).
2. Replace `isVisibleChunk(chunk)` / `chunkHasVisibleText(chunk)` with a local predicate. The old
   rule was: a `text-delta` or `reasoning-delta` with non-whitespace text, a `block-start` whose
   `blockType` is not `text` / `reasoning` / `tool-call`, or a `block-end` whose block carries
   non-whitespace text.
3. Replace `runFirstVisibleTime(...)` with `runFirstTokenTime(...)` when "first token" is the metric
   you need; otherwise time the first chunk your local predicate accepts.
4. Confirm the migration: your package builds (`pnpm run build`) and
   `grep -R "isVisibleChunk\|chunkHasVisibleText\|runFirstVisibleTime\|assistantStreamHasVisible" <your-package>/src`
   returns nothing.
