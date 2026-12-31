# AGENTS.md — Lectio Engineering Handbook

Always-on handbook for agents and contributors. Architecture lives in `docs/architecture.md`. Every invariant below maps to an automated check in `docs/rules.md`.

## Identity

- Repository: `Alan79529/obsidian-margin` (MIT, public). Local path: `D:\workspace\oss\obsidian-margin`.
- Plugin ID: `lectio` (collision-free in official Obsidian `community-plugins.json`; `margin` / `Margin` are occupied).
- Display name: `Lectio` (Chinese subtitle: `Lectio · 页边伴读`).
- Platform: Obsidian Desktop only (`isDesktopOnly: true`). TypeScript + `esbuild` + `vitest`.
- Backends: Node `child_process` for local CLI; `fetch` SSE for OpenAI-compatible HTTP.
- Local test vault: `D:\notes\learning\`. Deploy dir: `D:\notes\learning\.obsidian\plugins\lectio\`.
- Philosophy: vendor-neutral `TutorBackend` + `BackendRegistry`. No single-vendor lock-in.
- UI: 100% Obsidian CSS variables (`--background-*`, `--text-*`, `--interactive-accent`, …) so Light/Dark and community themes work.
- v0.1 non-goals: web scraper/crawler, PDF translator, vector DB / heavy database, hard coupling to Kora. Reserve typed `CardExportHook` for v0.2.

## Module Map

| Path | Responsibility |
| :--- | :--- |
| `src/backends/` | `CursorCliBackend` (`cursor-cli`), `OpenAICompatibleBackend` (`openai-compatible`), NDJSON/SSE parsers, spawn/env helpers |
| `src/core/` | `TutorBackend`, `BackendRegistry`, learning modes, run lifecycle, `CardExportHook` |
| `src/ui/` | `LectioView` right sidebar, settings tab, `styles.css` (Obsidian variables only) |
| `src/storage/` | Plugin `data.json`, per-note `SessionRecord`, `cards/` writer, `.tmp/` sweep |
| `scripts/` | `deploy:local` and Replay Fixture capture helpers |
| `tests/` | Unit tests, Replay Fixture contract tests, mocked `child_process` / `fetch` |

Suggested file ownership inside those trees:

- `src/backends/cursor/` — resolver, argv, env, NDJSON parser, process-tree abort
- `src/backends/openai/` — DeepSeek preset, SSE parser, `AbortController`, error map
- `src/core/registry.ts` — `BackendRegistry` only; no UI imports
- `src/ui/LectioView.ts` — sidebar; consumes `TutorStreamEvent` only
- `src/storage/sessions.ts` — persist + `vault.on('rename')` migration
- `tests/fixtures/` — Replay Fixtures; treat as contract, not scratch output

Do not invent extra top-level source trees without updating this map and `docs/architecture.md`.

## Commands

```bash
npm run dev           # esbuild watch
npm run build         # production bundle
npm run typecheck     # tsc --noEmit
npm run test          # vitest
npm run lint          # lint
npm run deploy:local  # copy build into D:\notes\learning\.obsidian\plugins\lectio\
```

Run `typecheck`, `test`, and `build` before claiming a slice is done. Deploy only after those three pass. `deploy:local` is a developer command; CI must not publish or copy into a personal vault.

## Non-Negotiable Invariants

Cross-reference: `docs/rules.md`. Do not weaken these in code, settings, or docs.

1. **Read-only CLI lock.** `CursorCliBackend` always hardcodes `['--mode', 'ask']` in argv. `--print` otherwise has write + shell tool access. Never pass `--force`, `--yolo`, or `--sandbox disabled`.
2. **Windows direct launch + process-tree abort.** Prefer `<cursorAgentRoot>\versions\<latest>\node.exe` + `index.js` with `shell: false`, `windowsHide: true`, and `NODE_COMPILE_CACHE=%LOCALAPPDATA%\cursor-compile-cache`. Fall back to configured `agent` / `agent.cmd` only if direct resolution fails. On abort, kill the tree (`taskkill /PID <pid> /T /F` on Windows).
3. **Proxy isolation.** Direct connection by default: clear `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`; set `NO_PROXY=127.0.0.1,localhost,::1`. Opt-in `useSystemProxy` sets `CURSOR_USE_PROXY=1` and preserves proxy env vars.
4. **`.tmp/` cleanup.** Write note/selection context to `<vault>/.obsidian/plugins/lectio/.tmp/<runId>.md`. Pass a short single-line prompt that references the file (Windows 8191-char argv limit). Always delete the temp file in `finally`. Sweep stale `.tmp/` files on plugin load. Reject path traversal.
5. **Secret redaction.** API keys live only in Obsidian local `data.json`, masked in UI, never written to logs, error banners, or `.tmp/` files.
6. **CSS-variable-only UI.** `styles.css` uses Obsidian CSS variables. Zero hardcoded hex colors.
7. **Replay Fixture contract tests.** `stream-json` NDJSON and OpenAI/DeepSeek SSE parsers are pure incremental state machines, verified with Replay Fixtures captured from real output.

Also required: dynamic model discovery via `agent models` (`--list-models` fallback) with ANSI and zero-width sanitization; session continuity via `create-chat` + `--resume <chatId>` persisted per note path and migrated on `vault.on('rename')`; optional `--add-dir` is opt-in with README + Settings disclosure.

## Built-in Backends (v0.1)

1. **`CursorCliBackend`** (`id: "cursor-cli"`): local Cursor CLI (`agent`, empirically verified `2026.12.29-c9d2c23`). Streaming: `--print --output-format stream-json --stream-partial-output`. Direct `node.exe` resolution must match the `cursor-agent.ps1` version regex and date sort documented in `docs/architecture.md`.
2. **`OpenAICompatibleBackend`** (`id: "openai-compatible"`, default preset DeepSeek): `https://api.deepseek.com/v1`, `deepseek-chat`, `deepseek-reasoner`, plus custom `baseUrl` and model list. True SSE streaming, `AbortController` cancel, `reasoning_content` in a collapsible thinking section. Friendly errors for 401/402/429/timeout/offline.

New backends implement `TutorBackend` and register on `BackendRegistry`. Do not special-case UI to one vendor. Capability flags (`streaming`, `reasoning`, `sessionResume`, `modelDiscovery`, `localProcess`, `addDir`) are the only UI branches.

## Learning Modes and UI

`LectioView` is a right-sidebar view. Built-in modes:

| Mode id | Label | Intent |
| :--- | :--- | :--- |
| `plain` | `白话讲透` | Explain the note/selection in plain language |
| `socratic` | `反问考我` | Quiz the reader with follow-up questions |
| `guard-break` | `删守卫会崩哪` | Show what fails if a guard/condition is removed |

Context chips for the active note and selection must survive editor focus loss. Transcript rendering uses throttled native `MarkdownRenderer`. Stop always calls `TutorRunHandle.abort()`. Distilled cards write Markdown under vault `cards/`.

## Iron Triangle & Narrow PRs

| Role | Owner | Scope |
| :--- | :--- | :--- |
| Architecture / Apple HIG UI / triage | Neon | Design, layout, issue slicing, acceptance criteria |
| Bounded implementation | Cursor CLI | One slice from an approved spec; no drive-by refactors |
| Read-only review | `dsh-reviewer` | Diff review only; no writes |

PR size tiers:

| Tier | Scope | Expectation |
| :--- | :--- | :--- |
| S | Single invariant, parser, or UI control | Tests in the same PR |
| M | One backend path or one view region | Contract fixtures + unit tests |
| L | Cross-module feature still inside v0.1 | Split if review cannot finish in one pass |
| XL | Multi-backend or storage migration | Must be split before implementation |

Narrow PR rules:

- One concern per PR. Do not mix spawn hygiene, SSE parsing, and sidebar layout.
- Implementation follows `docs/architecture.md` and `docs/rules.md`. If the spec is wrong, stop and update docs in a docs-only PR.
- Zero `_cursor_*` temp files committed. Do not commit `.tmp/`, `data.json`, secrets, `node_modules/`, or local vault copies.
- `dsh-reviewer` comments are blocking until resolved or explicitly waived by Neon.
- Cursor CLI implements; Neon owns architecture and Apple HIG UI triage; `dsh-reviewer` stays read-only.

## Testing Expectations

- Parser changes require Replay Fixture updates or a new fixture; do not “fix” a parser against live CLI in CI.
- Spawn/env changes require mocked `child_process` assertions for argv, `windowsHide`, proxy env, and abort.
- HTTP changes require mocked `fetch` for SSE, cancel, and 401/402/429 mapping.
- UI changes that touch chips, Stop, reasoning fold, or error banners need a focused unit/DOM test.
- After `npm run deploy:local`, run the desktop smoke checklist in `docs/architecture.md` against `D:\notes\learning\`.

## Working Rules for Agents

- Read this file, `docs/rules.md`, and `docs/architecture.md` before editing.
- Prefer Replay Fixtures and mocked process/fetch tests over live CLI/network in CI.
- Keep `TutorStreamEvent` as the only UI-facing stream contract.
- User-facing errors stay friendly; never echo API keys or raw proxy credentials.
- Do not add telemetry, auto-download CLI binaries, or a Kora runtime dependency in v0.1.
- Desktop smoke checks run against `D:\notes\learning\` after `npm run deploy:local`.
- If a change cannot be checked by a row in `docs/rules.md`, add the check in the same PR or do not land the change.
