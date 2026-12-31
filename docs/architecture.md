# Lectio Architecture (v0.1)

Technical design for the Obsidian Desktop plugin **Lectio** (`lectio`, subtitle `Lectio · 页边伴读`). Invariants and automated checks: `docs/rules.md`. Contributor workflow: `AGENTS.md`.

## Product Positioning

Lectio is a right-sidebar reading tutor for a local vault. The user keeps an active note (and optional selection); Lectio streams an explanation, a Socratic quiz, or a guard-removal failure analysis from a pluggable backend.

Vendor neutrality is the core constraint: every model provider implements `TutorBackend` and registers on `BackendRegistry`. The UI talks only to that registry. v0.1 ships two backends: local Cursor CLI and OpenAI-compatible HTTP (DeepSeek preset).

Native Obsidian aesthetics: `styles.css` uses 100% Obsidian CSS variables so Light/Dark and community themes apply without a Lectio skin.

**v0.1 scope:** desktop-only tutor view, two backends, three learning modes, session resume, card distillation into `cards/`, Replay Fixture tests.

**v0.1 non-goals:** web scraper/crawler, PDF translator, vector DB / heavy database, hard coupling to Kora.

**v0.2 boundary:** keep a typed `CardExportHook` so an external card sink can subscribe later. v0.1 writes Markdown cards locally and does not import or call Kora.

## System Diagram

```mermaid
flowchart LR
  User["User"] --> View["LectioView"]
  View --> Registry["BackendRegistry"]
  Registry --> CursorBE["CursorCliBackend"]
  Registry --> HttpBE["OpenAICompatibleBackend"]
  CursorBE --> Resolver["node.exe resolver"]
  Resolver --> CliProc["Cursor CLI process"]
  CursorBE --> Tmp["plugin .tmp context file"]
  HttpBE --> Sse["fetch SSE"]
  View --> Sessions["SessionRecord store"]
  View --> Cards["cards writer"]
  Cards -.-> Hook["CardExportHook v0.2"]
  CliProc --> Ndjson["stream-json NDJSON parser"]
  Sse --> SseParser["SSE parser"]
  Ndjson --> Events["TutorStreamEvent"]
  SseParser --> Events
  Events --> View
```

## Core TypeScript Interfaces

```typescript
export type LearningModeId = "plain" | "socratic" | "guard-break";

export interface BackendCapabilities {
  streaming: boolean;
  reasoning: boolean;
  sessionResume: boolean;
  modelDiscovery: boolean;
  localProcess: boolean;
  addDir: boolean;
}

export interface TutorModel {
  id: string;
  label: string;
  backendId: string;
}

export interface TutorMessage {
  role: "user" | "assistant";
  content: string;
}

export interface TutorRequest {
  runId: string;
  notePath: string;
  noteBody: string;
  selection?: string;
  mode: LearningModeId;
  userPrompt: string;
  modelId: string;
  sessionId?: string;
  history?: TutorMessage[];
  extraDirs?: string[];
}

export type TutorStreamEvent =
  | { type: "status"; message: string }
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "error"; code: TutorErrorCode; message: string }
  | { type: "done"; sessionId?: string };

export type TutorErrorCode =
  | "auth" | "quota" | "rate-limit" | "timeout" | "offline"
  | "cli-missing" | "cancelled" | "protocol" | "unknown";

export interface TutorRunHandle {
  runId: string;
  events: AsyncIterable<TutorStreamEvent>;
  abort(): Promise<void>;
}

export interface TutorBackend {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: BackendCapabilities;
  listModels(): Promise<TutorModel[]>;
  start(request: TutorRequest): Promise<TutorRunHandle>;
}

export interface BackendRegistry {
  register(backend: TutorBackend): void;
  get(id: string): TutorBackend | undefined;
  list(): TutorBackend[];
  getDefault(): TutorBackend;
}

export interface SessionRecord {
  notePath: string;
  backendId: string;
  chatId: string;
  updatedAt: number;
}

export interface DistilledCard {
  title: string;
  body: string;
  sourcePath: string;
  mode: LearningModeId;
  createdAt: number;
}

export interface CardExportHook {
  readonly id: string;
  exportCard(card: DistilledCard): Promise<void>;
}
```

`BackendRegistry.getDefault()` returns `openai-compatible` when a DeepSeek/custom key is configured, otherwise `cursor-cli` when the local CLI resolves. UI never branches on vendor beyond capability flags.

## CursorCliBackend Contract

`id: "cursor-cli"`. Spawns the local Cursor CLI (`agent`, empirically verified `2026.12.29-c9d2c23`).

### Direct `node.exe` resolution

Match `cursor-agent.ps1`:

1. Resolve `cursorAgentRoot` in order: (a) explicit user setting if provided, (b) parent directory discovered by tracing `cursor-agent.cmd` / `agent.cmd` on `PATH` (following a one-hop `.cmd` wrapper if it invokes another `agent.cmd`), (c) default `%LOCALAPPDATA%\cursor-agent`.
2. If `<root>\node.exe` and `<root>\index.js` exist, use that pair (script-dir layout).
3. Else list `<root>\versions\` directories whose names match  
   `^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$`.
4. Sort by the launcher’s date key: take `name.split("-")[0]`, split on `.`, pad month/day to 2 digits, compare `YYYYMMDD` as an integer, descending. Pick the first.
5. Require `<root>\versions\<latest>\node.exe` and `index.js`. Launch those two paths with `shell: false`, `windowsHide: true`, and `NODE_COMPILE_CACHE=%LOCALAPPDATA%\cursor-compile-cache` when unset.
6. Fallback chain if any step fails: configured CLI path → `agent` → `agent.cmd`. Fallback may use a shell wrapper; abort must still kill the process tree.

Direct launch avoids the `cmd.exe → powershell.exe → node.exe` orphan trap and cuts measured startup from ~1500ms to ~887ms.

### Argv construction

Always include, in this order of authority:

- Hardcoded `['--mode', 'ask']` (P0). `--print` without ask has write + shell tools.
- `--print --output-format stream-json --stream-partial-output --trust` — `--trust` avoids the interactive Workspace Trust prompt on new vaults; `--mode ask` keeps the run strictly read-only.
- `--resume <chatId>` when a `SessionRecord` exists for the note path
- `--add-dir <path>` only when the opt-in setting is enabled
- A short single-line prompt that references the `.tmp/<runId>.md` file

Never forward `--force`, `--yolo`, or `--sandbox disabled`. Never place the note body on argv (Windows 8191-char limit).

### `.tmp/` context handoff

Write note + selection + mode instructions to `<vault>/.obsidian/plugins/lectio/.tmp/<runId>.md`. Prompt example (single line): `Read the context file at <absolute-tmp-path> and follow the learning mode.` Delete the file in `finally`. Sweep stale `.tmp/*.md` on plugin load. Reject paths that escape the `.tmp/` directory.

### `stream-json` NDJSON mapping

Pure incremental parser: buffer incomplete trailing lines; parse one JSON object per line.

| CLI NDJSON | `TutorStreamEvent` |
| :--- | :--- |
| session / init with chat id | store id; optional `status` |
| assistant text delta / partial | `text-delta` |
| reasoning / thinking delta | `reasoning-delta` |
| error object | `error` (`protocol` or mapped code) |
| result / success end | `done` with `sessionId` |

Unknown event types are ignored after a debug log that contains no secrets. Replay Fixtures captured from real CLI stdout are the contract.

### Session lifecycle

First turn on a note: run `create-chat` (or capture the chat id from stream init), persist `SessionRecord` keyed by note path. Later turns: `--resume <chatId>`. `vault.on('rename')` rewrites the key from old path to new path. Delete of a note drops the record.

### Abort and proxy

`abort()` terminates the child tree. On Windows, both direct `node.exe` (which spawns an internal `worker-server` child) and fallback wrapper paths execute `taskkill /PID <pid> /T /F` before `child.kill()` so the entire process tree is reaped atomically. Parser enters `cancelled` and drops late tokens.

Proxy default: delete `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`; set `NO_PROXY=127.0.0.1,localhost,::1`. Opt-in `useSystemProxy`: set `CURSOR_USE_PROXY=1` and leave proxy env vars intact.

### Model discovery

Run `agent models`, fall back to `--list-models`. Strip ANSI CSI sequences and zero-width characters (`\u200B`, `\uFEFF`, and other Cf marks) before parsing ids. Empirically required for `grok-4.7-*-fast` lines.

### `--add-dir` disclosure

Opt-in only. Settings UI and README must state that the CLI may read vault-external files and that `--mode ask` keeps that access read-only.

## OpenAICompatibleBackend Contract

`id: "openai-compatible"`. Default preset: DeepSeek.

| Field | DeepSeek preset | Custom |
| :--- | :--- | :--- |
| `baseUrl` | `https://api.deepseek.com/v1` | user `baseUrl` |
| models | `deepseek-chat`, `deepseek-reasoner` | user model list |
| auth | API key in `data.json` | same |

`start()` POSTs `/chat/completions` with `stream: true` via `fetch`, sending the system learning-mode prompt, prior note `history` turns (if present), and the current note/selection user message. An `AbortController` is stored on the run handle; Stop aborts immediately.

SSE parser: incremental, Replay Fixture tested. Concatenate `data:` payloads until a blank line; ignore comments; stop on `[DONE]`. `choices[0].delta.content` → `text-delta`. `choices[0].delta.reasoning_content` → `reasoning-delta`.

API key: stored only in Obsidian local `data.json`, masked in Settings, omitted from logs, error banners, and `.tmp/` files. Request headers may carry `Authorization`; error translation never echoes that header.

| HTTP / network | User-facing code |
| :--- | :--- |
| 401 | `auth` — key missing or rejected |
| 402 | `quota` — billing or balance |
| 429 | `rate-limit` — retry later |
| timeout | `timeout` |
| fetch failed / offline | `offline` |

## UI Design Specification

`LectioView` is a right-sidebar `ItemView`. Layout, top to bottom:

1. **Header:** title `Lectio`, backend/model pill switcher (registry list + discovered models).
2. **Context chips:** active note path and current selection. Chips snapshot on change and survive editor focus loss so clicking the sidebar does not clear context.
3. **Mode row:** three built-in learning modes — `白话讲透`, `反问考我`, `删守卫会崩哪`.
4. **Transcript:** throttled native `MarkdownRenderer` (Obsidian renderer, not a custom HTML pipeline). Code blocks get 1-click copy.
5. **Reasoning:** collapsible thinking section bound to `reasoning-delta`; collapsed by default after `done`.
6. **Composer:** prompt field, Send, Stop (calls `TutorRunHandle.abort()`).
7. **Distillation:** inline card preview; confirm writes Markdown under vault `cards/`. v0.1 does not call `CardExportHook`.
8. **Errors:** friendly taxonomy from `TutorErrorCode`; no raw stack traces or secrets.

CSS: plugin class names plus Obsidian variables only (`--background-primary`, `--background-secondary`, `--text-normal`, `--text-muted`, `--interactive-accent`, `--background-modifier-border`, …). No hardcoded hex.

Learning-mode prompts are constructed in `src/core/` and written into the `.tmp/` file (CLI) or the HTTP messages (OpenAI-compatible). The sidebar does not embed vendor-specific flags.

## Testing & Verification Strategy

| Layer | What it proves |
| :--- | :--- |
| Replay Fixtures | NDJSON and SSE parsers match real captured streams, including split chunks |
| Pure state-machine tests | cancel/race, `[DONE]`, partial lines, zero-width model ids |
| Mocked `child_process` | argv (`--mode ask`), env (proxy, compile cache), `windowsHide`, abort/`taskkill` |
| Mocked `fetch` | SSE success, 401/402/429, abort, key redaction |
| Storage tests | session persist, rename migration, `.tmp/` traversal + cleanup |
| Lint / CI | `typecheck`, `test`, `build`, CSS hex ban, `isDesktopOnly`, secret denylist |

**Desktop smoke checklist** (`D:\notes\learning\` after `npm run deploy:local`):

1. Enable Lectio; confirm right-sidebar view and Light/Dark theme follow Obsidian.
2. Open a note, select a paragraph, confirm chips survive clicking the sidebar.
3. Run each learning mode on `cursor-cli`; confirm streaming, Stop, and no leftover `.tmp/` file.
4. Cancel mid-stream; confirm the CLI process tree is gone.
5. Configure DeepSeek key; stream `deepseek-chat` and `deepseek-reasoner`; confirm reasoning fold and masked key.
6. Rename the note; send a follow-up; confirm session resume still binds.
7. Trigger a bad key; confirm a friendly `auth` error with no key material in the banner.

CI never requires a live CLI or network. Smoke checks are local and manual.
