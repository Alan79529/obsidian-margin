import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCursorArgv,
  buildCursorPrompt,
  MAX_CLI_PROMPT_LENGTH,
  stripForbiddenCursorArgs,
} from "../src/backends/cursor/argv";
import {
  buildSafeWindowsFallbackCommandLine,
  CursorCliBackend,
  type CursorCliSpawnLike,
} from "../src/backends/cursor/CursorCliBackend";
import { buildCursorEnv, DEFAULT_NO_PROXY } from "../src/backends/cursor/env";
import {
  CURSOR_VERSION_DIR_REGEX,
  parseCursorVersionDir,
  resolveCursorLaunch,
} from "../src/backends/cursor/resolver";
import {
  getLectioTmpDir,
  resolveTmpContextPath,
  sweepStaleTmpFiles,
  writeTmpContextFile,
} from "../src/backends/cursor/tmpContext";
import { buildContextDocument, getLearningMode, LEARNING_MODES } from "../src/core/modes";
import { maskSecret, redactSecrets } from "../src/core/redaction";
import { DefaultBackendRegistry } from "../src/core/registry";
import type { TutorBackend, TutorRequest, TutorStreamEvent } from "../src/core/types";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureRaw = readFileSync(path.join(testsDir, "fixtures", "cursor-stream-json.ndjson"), "utf8");

class MockChildProcess extends EventEmitter implements CursorCliSpawnLike {
  pid: number;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  killCalls: Array<NodeJS.Signals | number | undefined> = [];
  private readonly closeOnKill: boolean;

  constructor(pid = 4242, closeOnKill = true) {
    super();
    this.pid = pid;
    this.closeOnKill = closeOnKill;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killCalls.push(signal);
    if (this.closeOnKill) {
      queueMicrotask(() => {
        this.emitClose(null, "SIGTERM");
      });
    }
    return true;
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null && code !== null) {
      return;
    }
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

function makeTempVault(): string {
  return mkdtempSync(path.join(tmpdir(), "lectio-vault-"));
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createSampleRequest(overrides: Partial<TutorRequest> = {}): TutorRequest {
  return {
    runId: "run-001",
    notePath: "CS/Concurrency.md",
    noteBody: "Long note body with mutex guard invariants that must stay out of CLI argv.",
    selection: "if (!lock.held) return;",
    mode: "guard-break",
    userPrompt: "What fails if this guard is removed?",
    modelId: "grok-4.7-high-fast",
    ...overrides,
  };
}

describe("Core registry, learning modes, and redaction", () => {
  function dummyBackend(id: string): TutorBackend {
    return {
      id,
      displayName: id,
      capabilities: {
        streaming: true,
        reasoning: false,
        sessionResume: false,
        modelDiscovery: false,
        localProcess: id === "cursor-cli",
        addDir: false,
      },
      listModels: async () => [],
      start: async () => {
        throw new Error("not implemented");
      },
    };
  }

  it("selects default backend per architecture priority (openai-compatible when configured, else cursor-cli)", () => {
    let openaiConfigured = false;
    const registry = new DefaultBackendRegistry({
      isBackendConfigured: (id) => (id === "openai-compatible" ? openaiConfigured : true),
    });

    expect(() => registry.getDefault()).toThrow(/No tutor backends/);

    const cursor = dummyBackend("cursor-cli");
    const openai = dummyBackend("openai-compatible");
    registry.register(cursor);
    registry.register(openai);

    expect(registry.list().map((b) => b.id)).toEqual(["cursor-cli", "openai-compatible"]);
    expect(registry.get("cursor-cli")).toBe(cursor);
    expect(registry.getDefault().id).toBe("cursor-cli");

    openaiConfigured = true;
    expect(registry.getDefault().id).toBe("openai-compatible");
  });

  it("exposes the 3 built-in learning modes and redacts secrets from context docs", () => {
    expect(LEARNING_MODES.map((m) => [m.id, m.label])).toEqual([
      ["plain", "白话讲透"],
      ["socratic", "反问考我"],
      ["guard-break", "删守卫会崩哪"],
    ]);
    expect(getLearningMode("plain").label).toBe("白话讲透");

    const fakeKey = "sk-" + "a".repeat(24);
    const fakeBearer = "Bea" + "rer " + "b".repeat(24);
    const doc = buildContextDocument(
      createSampleRequest({
        noteBody: `Authorization: ${fakeBearer}\napiKey=${fakeKey}`,
      }),
      [fakeKey],
    );

    expect(doc).not.toContain(fakeKey);
    expect(doc).not.toContain("b".repeat(24));
    expect(doc).toContain("[REDACTED]");
    expect(maskSecret(fakeKey)).toBe("••••••••");
    expect(maskSecret(fakeKey)).not.toContain("sk-");
    expect(maskSecret("")).toBe("");
    expect(redactSecrets("http://user:pass@127.0.0.1:7897")).toBe("http://[REDACTED]@127.0.0.1:7897");
    expect(redactSecrets("socks5://user:pass@127.0.0.1:7897")).toBe("socks5://[REDACTED]@127.0.0.1:7897");
    expect(redactSecrets("socks5h://u:p@proxy.local:1080")).toBe("socks5h://[REDACTED]@proxy.local:1080");
    expect(redactSecrets("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic [REDACTED]");
    expect(redactSecrets("Authorization: CustomRawSecretToken")).toBe("Authorization: [REDACTED]");
    expect(redactSecrets("Authorization: ApiKey supersecret123")).toBe("Authorization: [REDACTED]");
    expect(
      redactSecrets('Authorization: Digest username="u", realm="r", response="deadbeef"\nX-Keep: ok'),
    ).toBe("Authorization: Digest [REDACTED]\nX-Keep: ok");
  });
});

describe("Cursor CLI resolver (direct node.exe + index.js and fallback)", () => {
  it("filters versions by cursor-agent.ps1 regex and sorts YYYYMMDD desc with timestamp tie-breaker", () => {
    expect(CURSOR_VERSION_DIR_REGEX.test("2026.12.29-c9d2c23")).toBe(true);
    expect(CURSOR_VERSION_DIR_REGEX.test("2026.12.29-14-30-00-abcdef0")).toBe(true);
    expect(CURSOR_VERSION_DIR_REGEX.test("staging-tmp")).toBe(false);
    expect(parseCursorVersionDir("2026.1.5-abc123")?.dateKey).toBe(20260105);

    const existing = new Set([
      "D:\\APP\\cursor-agent\\versions",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-aaaa111",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-aaaa111\\node.exe",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-aaaa111\\index.js",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-10-00-00-bbbb222",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-10-00-00-bbbb222\\node.exe",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-10-00-00-bbbb222\\index.js",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-14-30-00-cccc333",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-14-30-00-cccc333\\node.exe",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-14-30-00-cccc333\\index.js",
      "D:\\APP\\cursor-agent\\versions\\2026.11.01-dddd444",
      "D:\\APP\\cursor-agent\\versions\\2026.11.01-dddd444\\node.exe",
      "D:\\APP\\cursor-agent\\versions\\2026.11.01-dddd444\\index.js",
    ]);

    const res = resolveCursorLaunch({
      cursorAgentRoot: "D:\\APP\\cursor-agent",
      deps: {
        platform: "win32",
        env: {},
        existsSync: (p) => existing.has(p),
        isDirectory: (p) => !p.endsWith(".exe") && !p.endsWith(".js") && existing.has(p),
        readdirSync: () => [
          "staging",
          "2026.11.01-dddd444",
          "2026.12.29-aaaa111",
          "2026.12.29-10-00-00-bbbb222",
          "2026.12.29-14-30-00-cccc333",
        ],
      },
    });

    expect(res).toEqual({
      kind: "direct",
      command: "D:\\APP\\cursor-agent\\versions\\2026.12.29-14-30-00-cccc333\\node.exe",
      prefixArgs: ["D:\\APP\\cursor-agent\\versions\\2026.12.29-14-30-00-cccc333\\index.js"],
      rootDir: "D:\\APP\\cursor-agent",
      version: "2026.12.29-14-30-00-cccc333",
    });
  });

  it("traces a one-hop PATH agent.cmd wrapper to the real cursor-agent root", () => {
    const wrapperPath = "C:\\Users\\LEE\\.local\\bin\\agent.cmd";
    const existing = new Set([
      wrapperPath,
      "D:\\APP\\cursor-agent\\versions",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\node.exe",
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\index.js",
    ]);

    const res = resolveCursorLaunch({
      deps: {
        platform: "win32",
        env: { PATH: "C:\\Users\\LEE\\.local\\bin;C:\\Windows\\System32" },
        existsSync: (p) => existing.has(p),
        isDirectory: (p) => !p.endsWith(".exe") && !p.endsWith(".js") && existing.has(p),
        readdirSync: () => ["2026.12.29-c9d2c23"],
        readFileSync: () => '@echo off\r\n"D:\\APP\\cursor-agent\\agent.cmd" %*\r\n',
      },
    });

    expect(res).toEqual({
      kind: "direct",
      command: "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\node.exe",
      prefixArgs: ["D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\index.js"],
      rootDir: "D:\\APP\\cursor-agent",
      version: "2026.12.29-c9d2c23",
    });
  });

  it("falls back to cliPath / agent.cmd / agent only when direct node.exe + index.js pair is missing", () => {
    const missingIndex = new Set([
      "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\versions",
      "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\versions\\2026.12.29-c9d2c23",
      "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\versions\\2026.12.29-c9d2c23\\node.exe",
      "C:\\bin\\agent.cmd",
    ]);

    const fallbackWithCliPath = resolveCursorLaunch({
      cliPath: "D:\\custom\\agent.cmd",
      deps: {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\LEE\\AppData\\Local", PATH: "C:\\bin" },
        existsSync: (p) => missingIndex.has(p),
        isDirectory: (p) => !p.endsWith(".exe") && !p.endsWith(".cmd") && missingIndex.has(p),
        readdirSync: () => ["2026.12.29-c9d2c23"],
        readFileSync: () => "@echo off",
      },
    });
    expect(fallbackWithCliPath).toEqual({
      kind: "fallback",
      command: "D:\\custom\\agent.cmd",
      prefixArgs: [],
    });

    const fallbackPathCmd = resolveCursorLaunch({
      deps: {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\LEE\\AppData\\Local", PATH: "C:\\bin" },
        existsSync: (p) => missingIndex.has(p),
        isDirectory: (p) => !p.endsWith(".exe") && !p.endsWith(".cmd") && missingIndex.has(p),
        readdirSync: () => ["2026.12.29-c9d2c23"],
        readFileSync: () => "@echo off",
      },
    });
    expect(fallbackPathCmd).toEqual({
      kind: "fallback",
      command: "agent.cmd",
      prefixArgs: [],
    });
  });

  it("supports script-dir layout (<root>\\node.exe + index.js) and default %LOCALAPPDATA%\\cursor-agent", () => {
    const scriptDirSet = new Set([
      "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\node.exe",
      "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\index.js",
    ]);

    const res = resolveCursorLaunch({
      deps: {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\LEE\\AppData\\Local" },
        existsSync: (p) => scriptDirSet.has(p),
        isDirectory: () => false,
        readdirSync: () => [],
      },
    });
    expect(res).toEqual({
      kind: "direct",
      command: "C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\node.exe",
      prefixArgs: ["C:\\Users\\LEE\\AppData\\Local\\cursor-agent\\index.js"],
      rootDir: "C:\\Users\\LEE\\AppData\\Local\\cursor-agent",
    });
  });

  it("expands %~dp0 in one-hop .cmd wrappers", () => {
    const wrapperPath = "D:\\APP\\bin\\agent.cmd";
    const existing = new Set([
      wrapperPath,
      "D:\\APP\\bin\\nested\\node.exe",
      "D:\\APP\\bin\\nested\\index.js",
    ]);

    const res = resolveCursorLaunch({
      deps: {
        platform: "win32",
        env: { PATH: "D:\\APP\\bin" },
        existsSync: (p) => existing.has(p),
        isDirectory: () => false,
        readdirSync: () => [],
        readFileSync: () => '@echo off\r\n"%~dp0nested\\agent.cmd" %*\r\n',
      },
    });
    expect(res).toEqual({
      kind: "direct",
      command: "D:\\APP\\bin\\nested\\node.exe",
      prefixArgs: ["D:\\APP\\bin\\nested\\index.js"],
      rootDir: "D:\\APP\\bin\\nested",
    });
  });
});

describe("Cursor CLI argv and proxy env hygiene", () => {
  it("always hardcodes ['--mode', 'ask'] with streaming flags and single-line prompt", () => {
    const argv = buildCursorArgv({
      modelId: "grok-4.7-high-fast",
      chatId: "chat-abc",
      tmpContextPath: "D:\\vault\\.obsidian\\plugins\\lectio\\.tmp\\run-1.md",
    });

    expect(argv.slice(0, 7)).toEqual([
      "--mode",
      "ask",
      "--print",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--trust",
    ]);
    expect(argv).toContain("--model");
    expect(argv).toContain("grok-4.7-high-fast");
    expect(argv).toContain("--resume");
    expect(argv).toContain("chat-abc");
    expect(argv).not.toContain("--add-dir");

    const prompt = argv[argv.length - 1] ?? "";
    expect(prompt).not.toMatch(/[\r\n]/);
    expect(prompt.length).toBeLessThanOrEqual(MAX_CLI_PROMPT_LENGTH);
  });

  it("rejects forbidden flags (--force, -f, --yolo, --sandbox disabled, --mode) and enforces opt-in --add-dir", () => {
    const forbiddenCases: string[][] = [
      ["--force"],
      ["-f"],
      ["--yolo"],
      ["--sandbox", "disabled"],
      ["--sandbox=disabled"],
      ["--mode", "agent"],
      ["--mode=agent"],
      ["--add-dir", "D:\\external"],
    ];

    for (const badArgs of forbiddenCases) {
      expect(() =>
        buildCursorArgv({
          tmpContextPath: "D:\\vault\\.obsidian\\plugins\\lectio\\.tmp\\run-1.md",
          extraArgs: badArgs,
        }),
      ).toThrow();
      expect(stripForbiddenCursorArgs(badArgs)).toEqual([]);
    }

    const withoutOptIn = buildCursorArgv({
      tmpContextPath: "D:\\vault\\.obsidian\\plugins\\lectio\\.tmp\\run-1.md",
      allowAddDir: false,
      extraDirs: ["D:\\external\\repo"],
    });
    expect(withoutOptIn).not.toContain("--add-dir");

    const withOptIn = buildCursorArgv({
      tmpContextPath: "D:\\vault\\.obsidian\\plugins\\lectio\\.tmp\\run-1.md",
      allowAddDir: true,
      extraDirs: ["D:\\external\\repo"],
    });
    expect(withOptIn).toContain("--add-dir");
    expect(withOptIn).toContain("D:\\external\\repo");

    expect(() => buildCursorPrompt("D:\\bad\npath.md")).toThrow();
    expect(() => buildCursorPrompt('D:\\bad"quote.md')).toThrow();
    expect(() =>
      buildCursorArgv({
        modelId: "auto & calc",
        tmpContextPath: "D:\\vault\\.obsidian\\plugins\\lectio\\.tmp\\run-1.md",
      }),
    ).toThrow();
    expect(() =>
      buildSafeWindowsFallbackCommandLine("agent.cmd", ["--mode", "ask", "C:\\bad&dir"]),
    ).toThrow();
    expect(() =>
      buildSafeWindowsFallbackCommandLine("agent.cmd", ["--mode", "ask", "%COMSPEC%"]),
    ).toThrow();
    expect(
      buildSafeWindowsFallbackCommandLine("agent.cmd", ["--mode", "ask", "D:\\my vault\\run-1.md"]),
    ).toBe('""agent.cmd" "--mode" "ask" "D:\\my vault\\run-1.md""');
  });

  it("builds direct-by-default proxy env + NODE_COMPILE_CACHE and opt-in useSystemProxy", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      ALL_PROXY: "socks5://127.0.0.1:7897",
      http_proxy: "http://127.0.0.1:7897",
      LOCALAPPDATA: "C:\\Users\\LEE\\AppData\\Local",
    };

    const directEnv = buildCursorEnv(baseEnv, {
      useSystemProxy: false,
      isDirectLaunch: true,
      platform: "win32",
    });
    expect(directEnv.HTTP_PROXY).toBeUndefined();
    expect(directEnv.HTTPS_PROXY).toBeUndefined();
    expect(directEnv.ALL_PROXY).toBeUndefined();
    expect(directEnv.http_proxy).toBeUndefined();
    expect(directEnv.CURSOR_USE_PROXY).toBeUndefined();
    expect(directEnv.NO_PROXY).toBe(DEFAULT_NO_PROXY);
    expect(directEnv.NODE_COMPILE_CACHE).toBe("C:\\Users\\LEE\\AppData\\Local\\cursor-compile-cache");

    const proxyEnv = buildCursorEnv(baseEnv, {
      useSystemProxy: true,
      isDirectLaunch: false,
      platform: "win32",
    });
    expect(proxyEnv.CURSOR_USE_PROXY).toBe("1");
    expect(proxyEnv.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(proxyEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(proxyEnv.ALL_PROXY).toBe("socks5://127.0.0.1:7897");
    expect(proxyEnv.NO_PROXY).toBe(DEFAULT_NO_PROXY);
  });
});

describe("tmpContext path traversal protection and stale sweep", () => {
  it("rejects path traversal / invalid runId and sweeps stale .md files while keeping .tmp/", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    for (const badRunId of ["../escape", "..\\escape", "/abs/path", "sub/run", "run\0id", ""]) {
      expect(() => resolveTmpContextPath(tmpDir, badRunId)).toThrow();
    }

    const fakeKey = "sk-" + "m".repeat(24);
    const written = await writeTmpContextFile(tmpDir, "stale-1", `secret=${fakeKey}`, [fakeKey]);
    expect(readFileSync(written, "utf8")).not.toContain(fakeKey);

    mkdirSync(path.join(tmpDir, "keep-dir"), { recursive: true });
    writeFileSync(path.join(tmpDir, "keep.txt"), "non-md");

    const deleted = await sweepStaleTmpFiles(tmpDir);
    expect(deleted).toEqual(["stale-1.md"]);
    expect(existsSync(tmpDir)).toBe(true);
    expect(existsSync(written)).toBe(false);
    expect(existsSync(path.join(tmpDir, "keep.txt"))).toBe(true);
  });
});

describe("CursorCliBackend lifecycle with mocked child_process", () => {
  it("runs create-chat then --resume on first run, skips create-chat on resume, enforces direct launch + --mode ask + tmp cleanup", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    const spawnCalls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
    let tmpContentSeenDuringSpawn = "";

    const spawnMock = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
      spawnCalls.push({ command, args, options });
      const child = new MockChildProcess(1000 + spawnCalls.length);

      if (args.includes("create-chat")) {
        queueMicrotask(() => {
          child.stdout.write("\x1B[32mchat-created-001\x1B[0m\u200B\n");
          child.emitClose(0);
        });
      } else {
        const tmpFile = path.join(tmpDir, `${spawnCalls.length === 2 ? "run-first" : "run-second"}.md`);
        if (existsSync(tmpFile)) {
          tmpContentSeenDuringSpawn = readFileSync(tmpFile, "utf8");
        }
        queueMicrotask(() => {
          child.stdout.write(fixtureRaw);
          child.emitClose(0);
        });
      }
      return child;
    });

    const backend = new CursorCliBackend(
      { vaultRoot, useSystemProxy: false, allowAddDir: false },
      {
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\LEE\\AppData\\Local", HTTP_PROXY: "http://127.0.0.1:7897" },
        resolveLaunch: () => ({
          kind: "direct",
          command: "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\node.exe",
          prefixArgs: ["D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\index.js"],
          rootDir: "D:\\APP\\cursor-agent",
          version: "2026.12.29-c9d2c23",
        }),
        spawn: spawnMock,
      },
    );

    // First run (no sessionId): calls create-chat, then --print with --resume chat-created-001
    const req1 = createSampleRequest({ runId: "run-first" });
    const handle1 = await backend.start(req1);
    const events1: TutorStreamEvent[] = [];
    for await (const ev of handle1.events) {
      events1.push(ev);
    }

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]?.args).toEqual([
      "D:\\APP\\cursor-agent\\versions\\2026.12.29-c9d2c23\\index.js",
      "create-chat",
    ]);

    const printCall = spawnCalls[1];
    expect(printCall?.options.windowsHide).toBe(true);
    expect(printCall?.options.shell).toBe(false);
    expect(printCall?.options.env?.HTTP_PROXY).toBeUndefined();
    expect(printCall?.options.env?.NO_PROXY).toBe(DEFAULT_NO_PROXY);
    expect(printCall?.options.env?.NODE_COMPILE_CACHE).toBe(
      "C:\\Users\\LEE\\AppData\\Local\\cursor-compile-cache",
    );

    // Assert --print is paired with --mode ask and noteBody is NOT in argv, only in .tmp/
    const printArgs = printCall?.args ?? [];
    const modeIdx = printArgs.indexOf("--mode");
    expect(modeIdx).toBeGreaterThanOrEqual(0);
    expect(printArgs[modeIdx + 1]).toBe("ask");
    expect(printArgs).toContain("--print");
    expect(printArgs).toContain("--trust");
    expect(printArgs).not.toContain("--force");
    expect(printArgs).not.toContain("-f");
    expect(printArgs).not.toContain("--yolo");
    expect(printArgs).toContain("--resume");
    expect(printArgs).toContain("chat-created-001");
    expect(printArgs.join(" ")).not.toContain(req1.noteBody);
    expect(tmpContentSeenDuringSpawn).toContain(req1.noteBody);

    // Temp file deleted in finally after success
    expect(existsSync(path.join(tmpDir, "run-first.md"))).toBe(false);
    expect(events1.at(-1)).toEqual({
      type: "done",
      sessionId: "00000000-0000-4000-8000-000000000001",
    });

    // Second run (with sessionId): skips create-chat, passes --resume directly
    const req2 = createSampleRequest({ runId: "run-second", sessionId: "chat-persisted-99" });
    const handle2 = await backend.start(req2);
    for await (const _ev of handle2.events) {
      // drain
    }
    expect(spawnCalls).toHaveLength(3);
    expect(spawnCalls[2]?.args).toContain("--resume");
    expect(spawnCalls[2]?.args).toContain("chat-persisted-99");
    expect(existsSync(path.join(tmpDir, "run-second.md"))).toBe(false);
  });

  it("falls back to --list-models when agent models fails", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const seenArgs: Array<readonly string[]> = [];

    const backend = new CursorCliBackend(
      { vaultRoot },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "direct",
          command: "D:\\node.exe",
          prefixArgs: ["D:\\index.js"],
          rootDir: "D:\\",
        }),
        spawn: (_cmd, args) => {
          seenArgs.push(args);
          const child = new MockChildProcess(2000 + seenArgs.length);
          queueMicrotask(() => {
            if (args.includes("models")) {
              child.stderr.write("unknown subcommand models");
              child.emitClose(1);
            } else {
              child.stdout.write("grok-4.7-high-fast - Grok 4.7 High Fast\u200B\u200B\n");
              child.emitClose(0);
            }
          });
          return child;
        },
      },
    );

    const models = await backend.listModels();
    expect(seenArgs).toEqual([
      ["D:\\index.js", "models"],
      ["D:\\index.js", "--list-models"],
    ]);
    expect(models).toEqual([
      { id: "grok-4.7-high-fast", label: "Grok 4.7 High Fast", backendId: "cursor-cli" },
    ]);
  });

  it("runs taskkill /PID <pid> /T /F on Windows fallback abort, emits zero late tokens, and deletes .tmp/", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    const taskkillPids: number[] = [];
    let streamChild: MockChildProcess | undefined;

    const backend = new CursorCliBackend(
      { vaultRoot, killGraceMs: 5 },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "fallback",
          command: "agent.cmd",
          prefixArgs: [],
        }),
        runTaskkill: async (pid) => {
          taskkillPids.push(pid);
        },
        spawn: () => {
          streamChild = new MockChildProcess(7777, false);
          return streamChild;
        },
      },
    );

    const handle = await backend.start(
      createSampleRequest({ runId: "run-abort", sessionId: "existing-chat" }),
    );

    // Wait a tick for spawn to execute
    await new Promise((r) => setTimeout(r, 10));
    expect(streamChild).toBeDefined();

    const firstLines = fixtureRaw.trim().split(/\r?\n/);
    streamChild?.stdout.write(`${firstLines[0]}\n${firstLines[6]}\n`);

    const iterator = handle.events[Symbol.asyncIterator]();
    const ev1 = await iterator.next();
    const ev2 = await iterator.next();
    expect(ev1.value?.type).toBe("status");
    expect(ev2.value).toEqual({ type: "text-delta", text: "one" });

    await handle.abort();

    // Late stdout tokens after abort MUST NOT be emitted
    streamChild?.stdout.write(`${firstLines[7]}\n${firstLines[8]}\n`);
    streamChild?.emitClose(1);

    const afterAbort = await iterator.next();
    expect(afterAbort.done).toBe(true);
    expect(taskkillPids).toEqual([7777]);
    expect(existsSync(path.join(tmpDir, "run-abort.md"))).toBe(false);
  });

  it("cleans up .tmp/ on process error, maps ENOENT to cli-missing, and redacts secrets from stderr errors", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    // 1. ENOENT error
    const missingBackend = new CursorCliBackend(
      { vaultRoot },
      {
        platform: "win32",
        resolveLaunch: () => ({ kind: "fallback", command: "agent.cmd", prefixArgs: [] }),
        spawn: () => {
          const child = new MockChildProcess(8001);
          queueMicrotask(() => {
            const err = Object.assign(new Error("spawn agent.cmd ENOENT"), { code: "ENOENT" });
            child.emit("error", err);
          });
          return child;
        },
      },
    );

    const h1 = await missingBackend.start(
      createSampleRequest({ runId: "run-enoent", sessionId: "chat-1" }),
    );
    const evs1: TutorStreamEvent[] = [];
    for await (const ev of h1.events) {
      evs1.push(ev);
    }
    expect(evs1).toHaveLength(1);
    expect(evs1[0]?.type).toBe("error");
    if (evs1[0]?.type === "error") {
      expect(evs1[0].code).toBe("cli-missing");
    }
    expect(existsSync(path.join(tmpDir, "run-enoent.md"))).toBe(false);

    // 2. Non-zero exit with planted secret in stderr
    const plantedSecret = "sk-" + "p".repeat(24);
    const errorBackend = new CursorCliBackend(
      { vaultRoot, extraSecrets: () => [plantedSecret] },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "direct",
          command: "D:\\node.exe",
          prefixArgs: ["D:\\index.js"],
          rootDir: "D:\\",
        }),
        spawn: () => {
          const child = new MockChildProcess(8002);
          queueMicrotask(() => {
            child.stderr.write(`Auth failed for key ${plantedSecret}`);
            child.emitClose(1);
          });
          return child;
        },
      },
    );

    const h2 = await errorBackend.start(
      createSampleRequest({ runId: "run-err", sessionId: "chat-1" }),
    );
    const evs2: TutorStreamEvent[] = [];
    for await (const ev of h2.events) {
      evs2.push(ev);
    }
    expect(evs2).toHaveLength(1);
    expect(evs2[0]?.type).toBe("error");
    if (evs2[0]?.type === "error") {
      expect(evs2[0].code).toBe("auth");
      expect(evs2[0].message).not.toContain(plantedSecret);
      expect(evs2[0].message).toContain("[REDACTED]");
    }
    expect(existsSync(path.join(tmpDir, "run-err.md"))).toBe(false);
  });

  it("runs taskkill before child.kill on Windows direct-path abort, and aborts cleanly during create-chat", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    // 1. Direct path: taskkill the live PID tree first so worker-server descendants die atomically
    const taskkillPids: number[] = [];
    const killOrder: string[] = [];
    let directChild: MockChildProcess | undefined;
    const directBackend = new CursorCliBackend(
      { vaultRoot, killGraceMs: 5 },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "direct",
          command: "D:\\node.exe",
          prefixArgs: ["D:\\index.js"],
          rootDir: "D:\\",
        }),
        runTaskkill: async (pid) => {
          killOrder.push("taskkill");
          taskkillPids.push(pid);
        },
        spawn: () => {
          directChild = new MockChildProcess(9001, false);
          const originalKill = directChild.kill.bind(directChild);
          directChild.kill = (signal?: NodeJS.Signals | number) => {
            killOrder.push("kill");
            return originalKill(signal);
          };
          return directChild;
        },
      },
    );

    const h1 = await directBackend.start(
      createSampleRequest({ runId: "run-direct-abort", sessionId: "chat-direct" }),
    );
    await new Promise((r) => setTimeout(r, 10));
    await h1.abort();
    expect(taskkillPids).toEqual([9001]);
    expect(directChild?.killCalls.length).toBe(1);
    expect(killOrder).toEqual(["taskkill", "kill"]);
    expect(existsSync(path.join(tmpDir, "run-direct-abort.md"))).toBe(false);

    // 2. Abort while create-chat is still running on Windows fallback -> awaits taskkill BEFORE abort() resolves, never spawns --print, cleans up .tmp/
    const spawnedCalls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions }> = [];
    let taskkillCompleted = false;
    const createChatBackend = new CursorCliBackend(
      { vaultRoot, killGraceMs: 5 },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "fallback",
          command: "agent.cmd",
          prefixArgs: [],
        }),
        runTaskkill: async (pid) => {
          expect(pid).toBe(9002);
          await new Promise((r) => setTimeout(r, 20));
          taskkillCompleted = true;
        },
        spawn: (cmd, args, options) => {
          spawnedCalls.push({ cmd, args, options });
          return new MockChildProcess(9002, false);
        },
      },
    );

    const h2 = await createChatBackend.start(createSampleRequest({ runId: "run-abort-create-chat" }));
    await new Promise((r) => setTimeout(r, 10));
    await h2.abort();
    expect(taskkillCompleted).toBe(true);
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0]?.cmd.toLowerCase()).toContain("cmd.exe");
    expect(spawnedCalls[0]?.args).toEqual(["/d", "/s", "/c", '""agent.cmd" "create-chat""']);
    expect(spawnedCalls[0]?.options.shell).toBe(false);
    expect(spawnedCalls[0]?.options.windowsHide).toBe(true);
    expect(spawnedCalls[0]?.options.windowsVerbatimArguments).toBe(true);
    expect(existsSync(path.join(tmpDir, "run-abort-create-chat.md"))).toBe(false);
  });

  it("terminates active child and cleans up .tmp/ when parser hits malformed JSON protocol error", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    const taskkillPids: number[] = [];
    let childRef: MockChildProcess | undefined;
    const backend = new CursorCliBackend(
      { vaultRoot, killGraceMs: 5 },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "direct",
          command: "D:\\node.exe",
          prefixArgs: ["D:\\index.js"],
          rootDir: "D:\\",
        }),
        runTaskkill: async (pid) => {
          taskkillPids.push(pid);
        },
        spawn: () => {
          childRef = new MockChildProcess(9100, false);
          queueMicrotask(() => {
            childRef?.stdout.write("{malformed json\n");
          });
          return childRef;
        },
      },
    );

    const handle = await backend.start(
      createSampleRequest({ runId: "run-protocol-err", sessionId: "chat-proto" }),
    );
    const events: TutorStreamEvent[] = [];
    for await (const ev of handle.events) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "error", code: "protocol", message: "Invalid JSON line from Cursor CLI stream" },
    ]);
    expect(childRef?.killCalls.length).toBe(1);
    expect(taskkillPids).toEqual([9100]);
    expect(existsSync(path.join(tmpDir, "run-protocol-err.md"))).toBe(false);
  });

  it("rejects Windows shell metacharacters on fallback path before spawning child", async () => {
    const vaultRoot = makeTempVault();
    tempDirs.push(vaultRoot);
    const tmpDir = getLectioTmpDir(vaultRoot);

    const spawnSpy = vi.fn();
    const backend = new CursorCliBackend(
      { vaultRoot, allowAddDir: true },
      {
        platform: "win32",
        resolveLaunch: () => ({
          kind: "fallback",
          command: "agent.cmd",
          prefixArgs: [],
        }),
        spawn: spawnSpy,
      },
    );

    const handle = await backend.start(
      createSampleRequest({
        runId: "run-unsafe-fallback",
        sessionId: "chat-safe",
        extraDirs: ["D:\\external&calc"],
      }),
    );
    const events: TutorStreamEvent[] = [];
    for await (const ev of handle.events) {
      events.push(ev);
    }

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
    expect(existsSync(path.join(tmpDir, "run-unsafe-fallback.md"))).toBe(false);
  });
});
