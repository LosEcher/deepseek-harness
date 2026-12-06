---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-app-boot` stops exporting `resolveConfigPath` and `loadEnv`; use `path.resolve`, `loadLayeredEnv`, or a fixture-local `.env` read."
---

# `@deepseek-ai/dsh-app-boot` drops two helper exports

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-app-boot` no longer exports `resolveConfigPath(configPath, snapshotMode)` or
`loadEnv(dir)`. Their only callers were test fixtures; production already goes through
`loadLayeredEnv` and an absolute path chosen by the caller.

Behavioural consequence for a consumer: `boot()` no longer resolves or re-bases the config path it
is given, and no generic single-directory `.env` loader is exported.

## Migration

1. Replace `resolveConfigPath(path, mode)` with `resolve(path)` from `node:path`. Snapshot replay
   selection is the caller's job now (the session-snapshot harness owns it), so pass the exact file
   you mean to boot.
2. Replace `loadEnv(dir)`:
   - in a production entry, call `loadLayeredEnv(...)` — the single supported environment loader;
   - in a fixture, read one directory explicitly:
     `try { process.loadEnvFile(resolve(dir, '.env')) } catch (error) { if (error?.code !== 'ENOENT') throw error }`.
3. Confirm: `pnpm run build` succeeds, and
   `grep -R "resolveConfigPath\|loadEnv(" <your-package>/src` returns nothing.
