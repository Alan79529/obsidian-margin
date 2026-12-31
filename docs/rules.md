# Lectio Rules — Verification > Prose

Every critical engineering, security, and UX rule maps to a deterministic automated check. Prose in `AGENTS.md` and `docs/architecture.md` is not a substitute for these checks. A rule without a passing check is unmet.

Check kinds: **unit** (pure function / state machine), **contract** (Replay Fixture), **lint** (`typecheck` / `lint` / static scan), **CI** (scripted gate on the PR).

When a new invariant is added to `AGENTS.md` or `docs/architecture.md`, add a row here in the same change. Do not land a security or protocol rule that only exists as prose.

## 1. Security & Read-Only Sandbox

`--print` on the Cursor CLI can write files and run shell tools unless argv contains `--mode ask`. Treat that pair as a mechanical lock, not a default that settings may override.

| Rule | Automated check |
| :--- | :--- |
| `CursorCliBackend` always hardcodes `['--mode', 'ask']` in spawn argv | **unit**: `buildCursorArgv()` snapshot asserts `--mode` immediately followed by `ask`; argv without that pair fails the test |
| `--print` is never launched without `--mode ask` | **unit**: mocked `child_process.spawn` records argv; missing `--mode ask` fails |
| Forbidden flags `--force`, `--yolo`, `--sandbox disabled` never pass through from settings or user input | **unit**: argv builder rejects/strips those tokens; table-driven cases for each flag |
| Optional `--add-dir` is omitted unless the opt-in setting is true | **unit**: argv builder with setting off contains no `--add-dir` |
| API keys stored only in Obsidian local `data.json` | **lint**: scan `src/` for writes of key material outside the settings serializer |
| API keys masked in Settings UI | **unit**: settings view model returns a masked placeholder, never the raw key |
| API keys never written to logs, error banners, or `.tmp/` files | **unit**: logger, error mapper, and temp-file writer redact `sk-` / `Bearer` / configured key; fixtures include a planted key |
| `.tmp/` writes stay under `<vault>/.obsidian/plugins/lectio/.tmp/` | **unit**: path helper rejects `..`, absolute escapes, and note-path injection |
| Temp context file deleted in `finally` after success, error, and abort | **unit**: mocked run asserts unlink on all three exits |
| Stale `.tmp/` files swept on plugin load | **unit**: loader removes leftover `*.md` in `.tmp/` and leaves the directory itself |
| Friendly error banners never include raw `Authorization` headers | **unit**: 401 fixture asserts banner text contains no key or bearer token |

## 2. Windows Process & Network Hygiene

Direct `node.exe` launch is the default because the `agent.cmd` → PowerShell → Node chain leaves orphans on cancel and costs ~1500ms vs ~887ms. Fallback remains allowed; process-tree kill is then mandatory.

| Rule | Automated check |
| :--- | :--- |
| Spawn uses `windowsHide: true` | **unit**: mocked spawn options assert `windowsHide === true` |
| Spawn uses `shell: false` on the direct `node.exe` path | **unit**: mocked spawn options assert `shell === false` when resolver succeeds |
| Direct resolver picks `<cursorAgentRoot>\versions\<latest>\node.exe` + `index.js` | **unit**: fixture directory tree; version dirs filtered by `cursor-agent.ps1` regex `^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$` and sorted by padded `YYYYMMDD` |
| Resolver accepts both `YYYY.MM.DD-commit` and `YYYY.MM.DD-HH-MM-SS-commit` directory names | **unit**: mixed fixture dirs; newer timestamped name wins when dates tie on the date key used by the launcher |
| `NODE_COMPILE_CACHE=%LOCALAPPDATA%\cursor-compile-cache` set on direct launch | **unit**: spawned env contains that cache path when unset by the parent |
| Fallback to configured `agent` / `agent.cmd` only when direct resolution fails | **unit**: missing `node.exe` or `index.js` selects fallback; success path never calls fallback |
| Abort on Windows runs `taskkill /PID <pid> /T /F` before `child.kill()` on both direct and fallback paths so `worker-server` and shell descendants terminate atomically | **unit**: mocked abort asserts process-tree kill order (`taskkill` before `kill`) on direct and fallback paths |
| Default proxy hygiene: clear `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`; set `NO_PROXY=127.0.0.1,localhost,::1` | **unit**: env builder with `useSystemProxy: false` |
| Opt-in `useSystemProxy` sets `CURSOR_USE_PROXY=1` and preserves proxy env vars | **unit**: env builder with `useSystemProxy: true` |
| CLI prompt is a short single-line argument (Windows 8191-char limit) | **unit**: argv prompt contains no newlines and stays under a fixed budget; note body lives only in the `.tmp/` file |
| Long note/selection context is written to `.tmp/<runId>.md`, not argv | **unit**: spawn argv does not contain the note body; temp file does |

## 3. Protocol & State-Machine Contracts

Parsers are pure and incremental. Live CLI or HTTP output may be captured into Replay Fixtures locally; CI replays those fixtures only.

| Rule | Automated check |
| :--- | :--- |
| Cursor CLI streaming uses `--print --output-format stream-json --stream-partial-output` | **unit**: argv builder snapshot |
| Headless `--print` always passes `--trust` paired with `--mode ask` so new vaults do not fail on interactive Workspace Trust prompts | **unit**: `buildCursorArgv()` and mocked spawn unit tests |
| `stream-json` NDJSON parser is a pure incremental state machine | **contract**: Replay Fixtures of real CLI stdout, including split chunks and trailing partial lines |
| Partial assistant text maps to `text-delta`; reasoning maps to `reasoning-delta` | **contract**: fixture events compared to expected `TutorStreamEvent[]` |
| OpenAI-compatible / DeepSeek SSE parser is pure and incremental | **contract**: Replay Fixtures for `data:` chunks, `[DONE]`, and split TCP frames |
| DeepSeek `reasoning_content` deltas emit `reasoning-delta` | **contract**: DeepSeek reasoner Replay Fixture |
| `agent models` parser strips ANSI escapes and zero-width chars (`\u200B`, `\uFEFF`, …) | **unit**: fixture lines including empirically observed `grok-4.7-*-fast` rows |
| `agent models` failure falls back to `--list-models` | **unit**: mocked CLI: first command fails, second succeeds |
| Cancel/abort races leave the run in a terminal state and emit no late UI tokens | **unit**: state-machine tests: abort during first chunk, mid-stream, and after `done` |
| `OpenAICompatibleBackend` cancel uses `AbortController` | **unit**: mocked `fetch` receives abort; reader loop exits |
| HTTP 401 / 402 / 429 / timeout / offline map to friendly `TutorErrorCode` values | **unit**: mocked `fetch` table for each status and network failure |
| Session `chatId` persisted per note path | **unit**: storage round-trip (`tests/sessions.test.ts`) |
| `vault.on('rename')` migrates `SessionRecord` keys (file & folder) and `vault.on('delete')` drops deleted sessions | **unit**: rename old path → new path keeps `chatId` & turns; delete removes note/folder keys; turn cap bounds history (`tests/sessions.test.ts`) |
| Rename/delete during streaming or card distillation never resurrects stale/deleted keys or saves stale card source paths | **unit**: pure state-machine tests for `ActiveRunTargetTracker` and `DistillationLifecycleController` (`tests/lifecycle.test.ts`) |
| Distilled cards parse safely, escape YAML frontmatter, reject path traversal/reserved names, and avoid overwrites (`-2`, `-3`) | **unit**: parser, YAML escaping, vault-relative folder sanitization, collision suffixing, and `CardExportHookRegistry` tests (`tests/cards.test.ts`) |
| `create-chat` then `--resume <chatId>` on subsequent turns | **unit**: mocked CLI argv for first run vs resume run |

## 4. Obsidian Native Aesthetics & Policy Compliance

Lectio must look like an Obsidian view under Light, Dark, and community themes. Policy-sensitive features stay opt-in and disclosed.

| Rule | Automated check |
| :--- | :--- |
| `styles.css` uses 100% Obsidian CSS variables | **lint**: fail on hardcoded hex / `rgb()` / `hsl()` colors in `styles.css` |
| Theme tokens limited to Obsidian variables (`--background-*`, `--text-*`, `--interactive-accent`, …) | **lint**: allowlist of `var(--…)` custom properties used by plugin CSS |
| `manifest.json` sets `isDesktopOnly: true` | **lint**: JSON assert in CI |
| Plugin ID is `lectio` and display name is `Lectio` | **lint**: `manifest.json` field assert |
| Vault-external `--add-dir` requires README + Settings disclosure | **lint**: grep Settings copy and README for vault-external read-only disclosure strings |
| No telemetry | **lint**: scan `src/` for analytics / beacon / third-party tracking hosts |
| No auto-downloading of external binaries | **lint**: scan `src/` for download-and-execute patterns; backends only spawn a user-installed CLI or call configured HTTP |
| No hard Kora coupling in v0.1; only typed `CardExportHook` | **lint**: scan `src/` for Kora imports or runtime calls; hook interface may exist unused |
| UI copy may include Chinese learning-mode labels; layout uses native Obsidian controls | **unit**: view snapshot / DOM structure test for chips, pills, Stop, reasoning fold |
| Context chips survive editor focus loss | **unit**: view model keeps last note path + selection after blur |
| Transcript uses throttled native `MarkdownRenderer` | **unit**: renderer spy asserts Obsidian `MarkdownRenderer` and throttle, not raw HTML injection |

## 5. Git & Build Hygiene

| Rule | Automated check |
| :--- | :--- |
| TypeScript compiles | **CI**: `npm run typecheck` |
| Unit + contract tests pass | **CI**: `npm run test` |
| Production bundle builds | **CI**: `npm run build` |
| Lint passes | **CI**: `npm run lint` |
| Zero secrets committed | **CI**: secret scan on `data.json`, `.env`, key-like strings in the diff |
| Zero build artifacts / `node_modules` / `.tmp/` committed | **CI**: gitignore + tracked-file denylist |
| Zero `_cursor_*` temp files committed | **CI**: tracked-file denylist for `_cursor_*` |
| `npm run deploy:local` is a local developer command, not a CI publish step | **lint**: CI workflow does not invoke `deploy:local` |
| Replay Fixtures committed under `tests/fixtures/` are text contracts, not vault dumps | **lint**: fixture size/path allowlist; no `data.json` or API keys inside fixtures |

## Gate Order

PRs fail closed in this order: `typecheck` → `lint` → `test` → `build` → secret/artifact denylist. A skipped check is a failed check.

Live Cursor CLI or DeepSeek calls are optional local smoke tests against `D:\notes\learning\` after `npm run deploy:local`. They never replace Replay Fixtures in CI.

A PR that changes spawn argv, proxy env, parsers, CSS, or secret handling must touch the matching test or lint rule in the same diff. Reviewers (`dsh-reviewer`) treat a missing check as a blocking defect.

## Local Smoke vs CI

| Concern | CI check | Local smoke (`D:\notes\learning\`) |
| :--- | :--- | :--- |
| NDJSON / SSE parsers | Replay Fixture contract tests | Optional live stream of one note |
| `--mode ask` + forbidden flags | argv unit tests | Confirm CLI cannot write vault files |
| Direct `node.exe` launch + abort | mocked spawn / `taskkill` tests | Cancel mid-stream; confirm no orphan processes |
| DeepSeek key redaction | planted-key unit tests | Bad-key banner shows no secret |
| Theme / CSS variables | hex-color lint on `styles.css` | Toggle Light/Dark and one community theme |
| Session rename migration | storage unit test | Rename note, send follow-up, confirm resume |

CI is the merge gate. Local smoke is required before calling a desktop slice done, and it never substitutes for a missing automated row above.
