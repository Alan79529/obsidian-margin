# Lectio

Lectio · 页边伴读 — Vendor-neutral reading tutor sidebar for Obsidian Desktop

[简体中文](README_zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Obsidian Desktop Only](https://img.shields.io/badge/Obsidian-Desktop%20Only-7c3aed.svg)](https://obsidian.md)
[![Node 22+](https://img.shields.io/badge/Node-22%2B-339933.svg)](https://nodejs.org)

**Status:** v0.1 repository scaffold is in place; sidebar view, storage, and backends are landing in follow-up narrow PRs.

## Overview & Vendor-Neutral Architecture

Lectio is a right-sidebar reading tutor for Obsidian Desktop. Every model provider implements `TutorBackend` and registers on `BackendRegistry`, so the UI stays vendor-neutral.

v0.1 ships two built-in backends:

- **`CursorCliBackend`** (`cursor-cli`): local Cursor CLI (`agent`), direct `node.exe` launch on Windows, `--mode ask` read-only lock, Replay Fixture NDJSON parser.
- **`OpenAICompatibleBackend`** (`openai-compatible`): default DeepSeek preset (`https://api.deepseek.com/v1`, `deepseek-chat`, `deepseek-reasoner`) plus custom `baseUrl` and model list, SSE streaming, collapsible reasoning.

## Learning Modes

| Mode id | Label | Intent |
| :--- | :--- | :--- |
| `plain` | `白话讲透` | Explain the note or selection in plain language |
| `socratic` | `反问考我` | Quiz the reader with follow-up questions |
| `guard-break` | `删守卫会崩哪` | Show what fails if a guard or condition is removed |

## Privacy, Network & Permissions Disclosure

### Network access

`OpenAICompatibleBackend` sends note/selection context over HTTPS to the configured endpoint (DeepSeek by default: `https://api.deepseek.com/v1`).

`CursorCliBackend` runs the user-installed local CLI. Direct connection is the default: `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` are cleared, and `NO_PROXY=127.0.0.1,localhost,::1` is set. Optional opt-in system proxy is available via `useSystemProxy`.

API keys live only in local Obsidian `data.json`, are masked in Settings, and are never logged.

### Vault-external `--add-dir` read-only access

`--add-dir` is **opt-in and disabled by default**. When enabled, the CLI may read vault-external files inside the configured directories, and hardcoded `--mode ask` keeps that access strictly read-only.

### Temporary context files

Note and selection context is written to `<vault>/.obsidian/plugins/lectio/.tmp/<runId>.md`, deleted in `finally`, and swept on plugin load.

### No telemetry & no auto-downloads

Lectio collects zero analytics/beacons, never auto-downloads CLI binaries, and has no hard coupling to external note apps in v0.1.

## Development Commands

Requires Node 22+.

```bash
npm ci
npm run typecheck
npm run lint
npm run test
npm run build
npm run dev
npm run deploy:local
```

`npm run deploy:local` copies the built plugin into `D:\notes\learning\.obsidian\plugins\lectio\` by default. Override the target with `LECTIO_VAULT_PLUGIN_DIR`.

## Documentation

- [AGENTS.md](AGENTS.md) — engineering handbook
- [docs/architecture.md](docs/architecture.md) — v0.1 architecture
- [docs/rules.md](docs/rules.md) — automated checks

## License

MIT — see [LICENSE](LICENSE).
