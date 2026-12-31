# Lectio v0.1 Real-Vault Smoke Verification Report

- **Date**: 2026-12-31
- **Issue**: #6 (v0.1 desktop deployment & real-CLI end-to-end smoke verification)
- **Local Vault**: `D:\notes\learning\`
- **Plugin Deploy Directory**: `D:\notes\learning\.obsidian\plugins\lectio\`
- **Enabled Community Plugins**: `["realclaudian", "lectio"]` (`D:\notes\learning\.obsidian\community-plugins.json`)
- **Curated Bilingual Study Note**: `D:\notes\learning\01-bilingual-cancellation-and-process-trees.md`

---

## 1. Automated Gate Suite & Local Vault Deployment

All CI-equivalent local gates passed after the smoke-discovered fixes were applied:

- `npm run typecheck` (`tsc --noEmit`): **PASS**
- `npm run lint` (`node scripts/check-rules.mjs`): **PASS** (`check-rules: OK`)
- `npm run test` (`vitest run`): **PASS** (9 test files, 164 tests passed)
- `npm run build` (`esbuild production`): **PASS**
- `npm run deploy:local`: **PASS**

### Deployed Bundle Verification (`D:\notes\learning\.obsidian\plugins\lectio\`)

| Artifact | Byte Size | SHA-256 Prefix | Matches Repo Output |
| :--- | ---: | :--- | :---: |
| `main.js` | 113,684 | `576251E28ECC5EA1` | Yes |
| `manifest.json` | 348 | `BF1AEC662EC99564` | Yes |
| `styles.css` | 25,329 | `294ECED157E0447A` | Yes |

---

## 2. Real Cursor CLI End-to-End Smoke Results (Direct Connection, Proxy Cleared)

Executed directly against the compiled `CursorCliBackend` targeting `D:\notes\learning\01-bilingual-cancellation-and-process-trees.md` with `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` cleared and `NO_PROXY=127.0.0.1,localhost,::1`:

| Check | Empirical Result | Verdict |
| :--- | :--- | :---: |
| Direct `node.exe` resolution (`resolveCursorLaunch()`) | `kind: "direct"`, `command: D:\APP\cursor-agent\versions\2026.12.29-c9d2c23\node.exe`, `prefixArgs: [D:\APP\cursor-agent\versions\2026.12.29-c9d2c23\index.js]`, `version: 2026.12.29-c9d2c23` | **PASS** |
| Dynamic model discovery (`listModels()`) | **43** models discovered in `2,143 ms`; `dirtyCount: 0` (ANSI escapes and `\p{Cf}` zero-width chars cleanly stripped across all `grok-4.7-*-fast` rows) | **PASS** |
| Live streaming `start()` (`mode: "plain"`, `modelId: "auto"`) | `status: ["Connected (Auto)"]`, first reasoning at `41,700 ms`, TTFT (`text-delta`) at `42,758 ms`, total `65,352 ms`, `340` text deltas (`715` chars), `70` reasoning deltas, zero duplicated pre-tool-call text, `done.sessionId: d3f997d9-bf72-41bb-aff8-5e5b8349c0be` | **PASS** |
| `.tmp/` cleanup after normal completion | `0` leftover files in `D:\notes\learning\.obsidian\plugins\lectio\.tmp\`; `0` surviving `cursor-agent` `node.exe` / `worker-server` processes | **PASS** |
| Mid-stream `abort()` (`mode: "guard-break"`, `modelId: "auto"`) | Triggered after 2 deltas; `abort()` completed in `859 ms`; `0` late events emitted; `0` leftover `.tmp/` files; `0` orphan `cursor-agent` `node.exe` or `worker-server` processes | **PASS** |
| Distilled card format & write check (`writeDistilledCards()`) | Parsed fenced JSON into 1 card, verified YAML frontmatter (`source`, `source_path`, `mode`, `created`, `tags: [lectio-card]`) and file output (`cards/Windows-进程树终止与直连策略.md`), then removed the test artifact so the vault remains clean | **PASS** |

---

## 3. Real Production Bugs Caught & Fixed During Smoke Verification

Running the live CLI against a real vault uncovered 3 real bugs that mocked unit tests alone had not caught. All 3 were fixed in this PR with deterministic regression tests and a new Replay Fixture:

1. **Missing `--trust` on headless `--print` runs (`src/backends/cursor/argv.ts`)**
   - **Symptom**: Real Cursor CLI (`2026.12.29-c9d2c23`) exited immediately with `⚠ Workspace Trust Required` on any untrusted Obsidian vault directory because headless `--print` runs cannot answer interactive TTY prompts.
   - **Fix**: Hardcode `--trust` alongside `['--mode', 'ask']` in `buildCursorArgv()` and `assertArgvInvariants()` (`--mode ask` enforces strict read-only access; `--force`, `-f`, `--yolo`, and `--sandbox disabled` remain rejected).
   - **Regression Test**: Updated `tests/cursor-backend.test.ts`, `docs/architecture.md`, and `docs/rules.md`.

2. **Pre-tool-call assembled `assistant` text duplication (`src/backends/cursor/ndjsonParser.ts`)**
   - **Symptom**: Right before a read-only `tool_call`, Cursor CLI emits an intermediate assembled `assistant` event carrying both `timestamp_ms` and `model_call_id`. Treating any event with `timestamp_ms` as partial caused that pre-tool-call paragraph to be emitted twice.
   - **Fix**: Treat `assistant` events as partial only when `obj.timestamp_ms !== undefined && obj.model_call_id === undefined`, routing `model_call_id`-bearing assembled events through `emitAssembledText()` + `resetTurn()`.
   - **Regression Test**: Added sanitized Replay Fixture `tests/fixtures/cursor-stream-tool-turn.ndjson` and full + split-chunk contract assertions in `tests/cursor-parsers.test.ts`.

3. **Windows direct-launch `worker-server` orphan risk & `.unref()` grace timer (`src/backends/cursor/CursorCliBackend.ts`)**
   - **Symptom**: Real Cursor CLI spawns an internal `node.exe index.js worker-server` child even on direct `node.exe` launch. Calling `child.kill()` first with an `.unref()`'d sleep timer could remove the parent PID before `taskkill /T` walked the tree and allowed standalone Node runners awaiting `abort()` to exit before `abort()` resolved.
   - **Fix**: Run `taskkill /PID <pid> /T /F` before `child.kill()` on Windows for both direct and fallback launches so the full process tree terminates atomically without an `.unref()`'d grace timer.
   - **Regression Test**: Added kill-order assertion (`["taskkill", "kill"]`) in `tests/cursor-backend.test.ts` and updated `docs/architecture.md` and `docs/rules.md`.

---

## 4. Manual Obsidian Desktop GUI Checks (Left for Human)

Automated CLI and DOM verification cannot click through the live Obsidian Desktop Electron window. Complete these 3 quick visual checks in `D:\notes\learning\`:

1. **Theme & Native Aesthetics**: Open Obsidian on `D:\notes\learning\`, confirm **Lectio** appears in the right sidebar, and toggle Light/Dark (plus any installed community theme) to verify colors follow Obsidian CSS variables cleanly.
2. **Focus-Safe Selection Chips & Modes**: Open `01-bilingual-cancellation-and-process-trees.md`, highlight Section 4's guarded TypeScript snippet, click into the Lectio sidebar (confirming note + selection chips stay pinned), and spot-check `白话讲透` / `反问考我` / `删守卫会崩哪` plus Stop.
3. **OpenAI-Compatible / DeepSeek Settings Check**: Enter a DeepSeek API key in Lectio Settings (confirming it renders masked), stream one turn with `deepseek-reasoner` to confirm the collapsible reasoning fold, and verify an intentionally invalid key displays a friendly `auth` banner with zero key material leaked.
