---
kind: upgrade-guide
description: "`@deepseek-ai/dsh-app-boot` 不再导出 `resolveConfigPath` 与 `loadEnv`；改用 `path.resolve`、`loadLayeredEnv` 或 fixture 内的 `.env` 读取。"
---

# `@deepseek-ai/dsh-app-boot` 移除两个 helper 导出

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-app-boot` 不再导出 `resolveConfigPath(configPath, snapshotMode)` 与 `loadEnv(dir)`。
它们的唯一调用者是测试装置；生产入口已经走 `loadLayeredEnv` 与调用方给出的绝对路径。

对使用方的行为后果：`boot()` 不再解析或重定基传入的配置路径，也不再导出通用的单目录 `.env` 读取器。

## 迁移

1. `resolveConfigPath(path, mode)` 改为 `node:path` 的 `resolve(path)`。快照回放的选择现在属于
   调用方（由 session-snapshot 装置负责），传入你真正要启动的那个文件。
2. `loadEnv(dir)` 改为：
   - 生产入口用 `loadLayeredEnv(...)` —— 唯一受支持的环境加载入口；
   - 测试装置显式读一个目录：
     `try { process.loadEnvFile(resolve(dir, '.env')) } catch (error) { if (error?.code !== 'ENOENT') throw error }`。
3. 确认迁移完成：`pnpm run build` 通过，且 `grep -R "resolveConfigPath\|loadEnv(" <your-package>/src` 无输出。
