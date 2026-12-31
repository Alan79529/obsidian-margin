# Lectio · 页边伴读

Obsidian Desktop 上的供应商中立阅读伴学侧边栏。

[English](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Obsidian Desktop Only](https://img.shields.io/badge/Obsidian-Desktop%20Only-7c3aed.svg)](https://obsidian.md)
[![Node 22+](https://img.shields.io/badge/Node-22%2B-339933.svg)](https://nodejs.org)

**状态：** v0.1 仓库脚手架已就位；侧边栏视图、存储与后端将在后续窄 PR 中落地。

## 概述与供应商中立架构

Lectio 是面向本地笔记库的右侧栏阅读伴学插件。每个模型提供方实现 `TutorBackend` 并注册到 `BackendRegistry`，界面保持供应商中立。

v0.1 内置两个后端：

- **`CursorCliBackend`**（`cursor-cli`）：调用本地 Cursor CLI（`agent`），Windows 上直接启动 `node.exe`，以写死的 `--mode ask` 保持只读，并用 Replay Fixture 校验 NDJSON 解析。
- **`OpenAICompatibleBackend`**（`openai-compatible`）：默认 DeepSeek 预设（`https://api.deepseek.com/v1`、`deepseek-chat`、`deepseek-reasoner`），并支持自定义 `baseUrl` 与模型列表；SSE 流式输出，思考内容可折叠。

## 学习模式

| 模式 id | 标签 | 意图 |
| :--- | :--- | :--- |
| `plain` | `白话讲透` | 用白话讲清当前笔记或选区 |
| `socratic` | `反问考我` | 用追问检验阅读理解 |
| `guard-break` | `删守卫会崩哪` | 说明去掉守卫或条件后会在何处失败 |

## 隐私、网络与权限披露

### 网络访问

`OpenAICompatibleBackend` 通过 HTTPS 将当前笔记/选区上下文发往用户配置的端点（默认 DeepSeek `https://api.deepseek.com/v1`）。

`CursorCliBackend` 调用本地已安装的 Cursor CLI。默认直连：清空 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 并设置 `NO_PROXY=127.0.0.1,localhost,::1`；可按需显式开启 `useSystemProxy`。

API Key 仅保存在本地 `data.json` 中，UI 脱敏显示且绝不写入日志。

### 仓库外 `--add-dir` 只读访问

`--add-dir` 默认关闭、仅用户主动开启后生效。开启后 CLI 可能读取用户指定的仓库外目录中的文件，并通过写死的 `--mode ask` 保持严格只读。

### 临时上下文文件

笔记与选区上下文写入 `<vault>/.obsidian/plugins/lectio/.tmp/<runId>.md`，结束时在 `finally` 中删除，并在插件加载时清理残留文件。

### 无遥测 / 不自动下载

不收集任何遥测数据，不自动下载外部 CLI 二进制文件。v0.1 不与外部笔记应用硬耦合。

## 开发命令

需要 Node 22+。

```bash
npm ci
npm run typecheck
npm run lint
npm run test
npm run build
npm run dev
npm run deploy:local
```

`npm run deploy:local` 默认将构建产物复制到 `D:\notes\learning\.obsidian\plugins\lectio\`。可用 `LECTIO_VAULT_PLUGIN_DIR` 覆盖目标目录。

## 文档

- [AGENTS.md](AGENTS.md) — 工程手册
- [docs/architecture.md](docs/architecture.md) — v0.1 架构
- [docs/rules.md](docs/rules.md) — 自动化检查

## 许可

MIT — 见 [LICENSE](LICENSE)。
