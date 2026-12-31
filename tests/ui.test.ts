import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_DEFAULT_MODELS,
  DEFAULT_OPENAI_TIMEOUT_MS,
} from "../src/backends/openai/OpenAICompatibleBackend";
import type { TutorErrorCode, TutorStreamEvent } from "../src/core/types";
import {
  ADD_DIR_DISCLOSURE_TEXT,
  DEFAULT_CARDS_FOLDER,
  DEFAULT_SETTINGS,
  getApiKeyViewModel,
  getConfiguredSecrets,
  hasConfiguredOpenAIKey,
  maskApiKey,
  mergeSettings,
  parseMultilineList,
  serializeSettings,
} from "../src/storage/settings";
import {
  ContextChipStore,
  ThrottledRenderer,
  applyStreamEventToTurn,
  cancelAssistantTurn,
  createAssistantTurnState,
  deriveNoteTitle,
  formatFriendlyError,
  formatSelectionLabel,
  toggleTurnReasoning,
} from "../src/ui/contextState";
import {
  checkStylesContent,
  // @ts-expect-error -- untyped ESM rule-lint script
} from "../scripts/check-rules.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const plantedKey = "sk-" + "testkey1234567890abcdef";
const plantedBearer = "Bea" + "rer " + "tok_" + "x".repeat(24);
const plantedAuthHeader = "Authorization: " + plantedBearer;
const plantedProxy = "http://user:" + "proxypass99" + "@127.0.0.1:7897";
const plantedExtraSecret = "custom-" + "vault-secret-token";

const ERROR_CODES: TutorErrorCode[] = [
  "auth",
  "quota",
  "rate-limit",
  "timeout",
  "offline",
  "cli-missing",
  "cancelled",
  "protocol",
  "unknown",
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ContextChipStore", () => {
  it("derives note titles and formats selection labels", () => {
    expect(deriveNoteTitle("CS/Concurrency.md")).toBe("Concurrency");
    expect(deriveNoteTitle("notes\\Guard.md")).toBe("Guard");
    expect(deriveNoteTitle("plain-note")).toBe("plain-note");

    expect(
      formatSelectionLabel({
        text: "a".repeat(240),
        lineRange: { fromLine: 12, toLine: 18 },
        charCount: 240,
      }),
    ).toBe("L12–18 · 240 chars");
    expect(
      formatSelectionLabel({
        text: "hello world, this is forty two chars!!",
        lineRange: { fromLine: 12, toLine: 12 },
        charCount: 42,
      }),
    ).toBe("L12 · 42 chars");
    expect(formatSelectionLabel({ text: "abcd", charCount: 42 })).toBe("42 chars");
  });

  it("keeps the last note and selection after editor blur and unfocused updates", () => {
    const store = new ContextChipStore();
    store.captureNote("CS/Concurrency.md", "Concurrency");
    store.captureSelection("if (!guard) return;", { fromLine: 12, toLine: 18 }, "CS/Concurrency.md");

    store.onEditorBlur();
    store.updateFromEditor({ notePath: null, hasEditorFocus: false });
    store.updateFromEditor({
      notePath: "Other.md",
      selectionText: "should-not-apply",
      hasEditorFocus: false,
    });

    expect(store.getSnapshot()).toEqual({
      notePath: "CS/Concurrency.md",
      noteTitle: "Concurrency",
      includeNote: true,
      selection: {
        text: "if (!guard) return;",
        lineRange: { fromLine: 12, toLine: 18 },
        charCount: "if (!guard) return;".length,
      },
    });
  });

  it("clears the previous selection when switching to a different note", () => {
    const store = new ContextChipStore();
    store.updateFromEditor({
      notePath: "A.md",
      noteTitle: "A",
      selectionText: "from A",
      lineRange: { fromLine: 1, toLine: 2 },
      hasEditorFocus: true,
    });

    store.updateFromEditor({
      notePath: "B.md",
      hasEditorFocus: true,
    });

    expect(store.getSnapshot()).toEqual({
      notePath: "B.md",
      noteTitle: "B",
      includeNote: true,
      selection: null,
    });
  });

  it("returns a snapshot copy that callers cannot use to mutate internal state", () => {
    const store = new ContextChipStore();
    store.captureNote("A.md");
    store.captureSelection("keep me", { fromLine: 3, toLine: 3 });

    const snapshot = store.getSnapshot();
    snapshot.notePath = "mutated.md";
    snapshot.includeNote = false;
    if (snapshot.selection) {
      snapshot.selection.text = "mutated";
      if (snapshot.selection.lineRange) {
        snapshot.selection.lineRange.fromLine = 99;
      }
    }

    expect(store.getSnapshot()).toEqual({
      notePath: "A.md",
      noteTitle: "A",
      includeNote: true,
      selection: {
        text: "keep me",
        lineRange: { fromLine: 3, toLine: 3 },
        charCount: 7,
      },
    });
  });

  it("toggles includeNote, clears selection, handles rename/delete, resets, and notifies subscribers", () => {
    const store = new ContextChipStore();
    const seen: Array<ReturnType<ContextChipStore["getSnapshot"]>> = [];
    const unsubscribe = store.subscribe((snapshot) => {
      seen.push(snapshot);
    });

    store.captureNote("Notes/Alpha.md");
    store.captureSelection("excerpt", { fromLine: 4, toLine: 6 }, "Notes/Alpha.md", "Alpha");

    expect(store.toggleIncludeNote()).toBe(false);
    expect(store.getSnapshot().includeNote).toBe(false);
    expect(store.toggleIncludeNote()).toBe(true);

    store.clearSelection();
    expect(store.getSnapshot().selection).toBeNull();

    store.captureSelection("again", { fromLine: 1, toLine: 1 }, "Notes/Alpha.md");
    store.handleNoteRename("Notes/Alpha.md", "Notes/Beta.md", "Beta");
    expect(store.getSnapshot()).toMatchObject({
      notePath: "Notes/Beta.md",
      noteTitle: "Beta",
      includeNote: true,
      selection: { text: "again", charCount: 5 },
    });

    store.handleNoteRename("Notes/Alpha.md", "Notes/Ignored.md");
    expect(store.getSnapshot().notePath).toBe("Notes/Beta.md");

    store.handleNoteDelete("Notes/Other.md");
    expect(store.getSnapshot().notePath).toBe("Notes/Beta.md");

    store.handleNoteDelete("Notes/Beta.md");
    expect(store.getSnapshot()).toMatchObject({
      notePath: null,
      noteTitle: null,
      selection: null,
    });

    store.captureNote("Notes/Gamma.md");
    store.reset();
    expect(store.getSnapshot()).toEqual({
      notePath: null,
      noteTitle: null,
      includeNote: true,
      selection: null,
    });

    expect(seen.length).toBeGreaterThan(5);
    unsubscribe();
    const countAfterUnsub = seen.length;
    store.captureNote("Notes/Delta.md");
    expect(seen.length).toBe(countAfterUnsub);
  });

  it("ignores empty captureSelection calls and keeps selection unless clearSelection is used", () => {
    const store = new ContextChipStore();
    store.captureNote("A.md");
    store.captureSelection("live selection", { fromLine: 2, toLine: 2 });
    store.captureSelection("   ");
    store.updateFromEditor({
      notePath: "A.md",
      selectionText: "",
      hasEditorFocus: true,
    });

    expect(store.getSnapshot().selection?.text).toBe("live selection");
    store.clearSelection();
    expect(store.getSnapshot().selection).toBeNull();
  });
});

describe("ThrottledRenderer", () => {
  it("renders on the leading edge, coalesces rapid deltas, trails, and flushes the final markdown", async () => {
    vi.useFakeTimers();
    const app = {};
    const el = {};
    const component = {};
    const sourcePath = "CS/Concurrency.md";
    const markdownRender = vi.fn(
      async (
        _app: unknown,
        _markdown: string,
        _el: unknown,
        _sourcePath: string,
        _component: unknown,
      ) => undefined,
    );

    const renderer = new ThrottledRenderer({
      intervalMs: 80,
      render: (markdown) => markdownRender(app, markdown, el, sourcePath, component),
    });

    renderer.schedule("# Hello");
    expect(markdownRender).toHaveBeenCalledTimes(1);
    expect(markdownRender).toHaveBeenLastCalledWith(app, "# Hello", el, sourcePath, component);

    renderer.schedule("# Hello\n\nwor");
    renderer.schedule("# Hello\n\nworld");
    renderer.schedule("# Hello\n\nworld!");
    expect(markdownRender).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(80);
    expect(markdownRender).toHaveBeenCalledTimes(2);
    expect(markdownRender).toHaveBeenLastCalledWith(
      app,
      "# Hello\n\nworld!",
      el,
      sourcePath,
      component,
    );

    renderer.schedule("# Hello\n\nworld!\n\nDone.");
    await renderer.flush();
    expect(markdownRender).toHaveBeenLastCalledWith(
      app,
      "# Hello\n\nworld!\n\nDone.",
      el,
      sourcePath,
      component,
    );
    expect(renderer.getLastRendered()).toBe("# Hello\n\nworld!\n\nDone.");
  });

  it("does not overlap concurrent renders and dispose cancels a pending trailing render", async () => {
    vi.useFakeTimers();
    let releaseFirst: (() => void) | undefined;
    let inFlight = 0;
    let maxInFlight = 0;
    const markdownRender = vi.fn(async (_markdown: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (!releaseFirst) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      inFlight -= 1;
    });

    const renderer = new ThrottledRenderer({
      intervalMs: 80,
      render: (markdown) => markdownRender(markdown),
    });

    renderer.schedule("chunk-1");
    expect(markdownRender).toHaveBeenCalledTimes(1);
    renderer.schedule("chunk-2");
    renderer.schedule("chunk-3");
    expect(markdownRender).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBe(1);

    releaseFirst?.();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(80);
    expect(maxInFlight).toBe(1);
    expect(markdownRender.mock.calls.map((call) => call[0])).toEqual(["chunk-1", "chunk-3"]);

    renderer.schedule("chunk-4");
    renderer.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect(markdownRender.mock.calls.map((call) => call[0])).toEqual(["chunk-1", "chunk-3"]);
  });

  it("passes markdown through to the renderer without injecting raw HTML", async () => {
    const markdown = "# Title\n\n<script>alert(1)</script>\n\n**bold** and `code`";
    const markdownRender = vi.fn(
      async (
        _app: unknown,
        received: string,
        _el: unknown,
        _sourcePath: string,
        _component: unknown,
      ) => {
        expect(received).toBe(markdown);
        expect(received).not.toContain("<h1>");
        expect(received).toContain("<script>alert(1)</script>");
      },
    );

    const renderer = new ThrottledRenderer({
      render: (text) => markdownRender({}, text, {}, "note.md", {}),
    });
    renderer.schedule(markdown);
    await renderer.flush();

    expect(markdownRender).toHaveBeenCalledTimes(1);
    expect(renderer.getLastRendered()).toBe(markdown);
  });
});

describe("assistant turn reasoning fold and late-token suppression", () => {
  it("opens reasoning on reasoning-delta and auto-collapses it on done", () => {
    let state = createAssistantTurnState("run-1");
    state = applyStreamEventToTurn(state, { type: "reasoning-delta", text: "think " });
    state = applyStreamEventToTurn(state, { type: "reasoning-delta", text: "more" });
    expect(state.reasoning).toBe("think more");
    expect(state.reasoningOpen).toBe(true);

    state = applyStreamEventToTurn(state, { type: "text-delta", text: "Answer" });
    expect(state.text).toBe("Answer");
    expect(state.statusMessage).toBeNull();

    state = applyStreamEventToTurn(state, { type: "done", sessionId: "chat-9" });
    expect(state.status).toBe("done");
    expect(state.sessionId).toBe("chat-9");
    expect(state.reasoningOpen).toBe(false);
  });

  it("respects a manual reasoning toggle during streaming and still collapses on done", () => {
    let state = createAssistantTurnState("run-2");
    state = applyStreamEventToTurn(state, { type: "reasoning-delta", text: "plan" });
    expect(state.reasoningOpen).toBe(true);

    state = toggleTurnReasoning(state);
    expect(state.reasoningOpen).toBe(false);
    expect(state.reasoningUserToggled).toBe(true);

    state = applyStreamEventToTurn(state, { type: "reasoning-delta", text: " again" });
    expect(state.reasoningOpen).toBe(false);
    expect(state.reasoning).toBe("plan again");

    state = toggleTurnReasoning(state);
    expect(state.reasoningOpen).toBe(true);

    state = applyStreamEventToTurn(state, { type: "done" });
    expect(state.reasoningOpen).toBe(false);
    expect(state.status).toBe("done");
  });

  it("cancels a streaming turn and ignores subsequent late tokens, errors, and done events", () => {
    let state = createAssistantTurnState("run-3");
    state = applyStreamEventToTurn(state, { type: "status", message: "Starting" });
    state = applyStreamEventToTurn(state, { type: "reasoning-delta", text: "hidden" });
    state = applyStreamEventToTurn(state, { type: "text-delta", text: "partial" });

    state = cancelAssistantTurn(state);
    expect(state.status).toBe("cancelled");
    expect(state.reasoningOpen).toBe(false);
    expect(state.statusMessage).toBeNull();

    const cancelled = state;
    const lateEvents: TutorStreamEvent[] = [
      { type: "text-delta", text: " LATE" },
      { type: "reasoning-delta", text: " LATE" },
      { type: "error", code: "unknown", message: "late boom" },
      { type: "done", sessionId: "late-chat" },
      { type: "status", message: "late status" },
    ];
    for (const event of lateEvents) {
      state = applyStreamEventToTurn(state, event);
    }

    expect(state).toBe(cancelled);
    expect(state.text).toBe("partial");
    expect(state.reasoning).toBe("hidden");
    expect(state.error).toBeNull();
    expect(state.sessionId).toBeUndefined();
  });

  it("treats cancel after done as a no-op", () => {
    let state = createAssistantTurnState("run-4");
    state = applyStreamEventToTurn(state, { type: "text-delta", text: "final" });
    state = applyStreamEventToTurn(state, { type: "done", sessionId: "chat-done" });
    const doneState = cancelAssistantTurn(state);
    expect(doneState).toBe(state);
    expect(doneState.status).toBe("done");
    expect(doneState.sessionId).toBe("chat-done");
  });
});

describe("friendly error formatting and secret redaction", () => {
  it("maps every TutorErrorCode to a friendly title and message", () => {
    for (const code of ERROR_CODES) {
      const formatted = formatFriendlyError(code);
      expect(formatted.code).toBe(code);
      expect(formatted.title.length).toBeGreaterThan(0);
      expect(formatted.message.length).toBeGreaterThan(0);
    }
  });

  it("strips planted secrets, proxy credentials, extra secrets, and stack traces from banners", () => {
    const rawMessage = [
      `Auth failed ${plantedKey}`,
      plantedAuthHeader,
      plantedBearer,
      plantedProxy,
      `extra=${plantedExtraSecret}`,
      "Error: boom",
      "    at foo (file.ts:1:1)",
      "    at bar (file.ts:2:2)",
    ].join("\n");

    for (const code of ERROR_CODES) {
      const formatted = formatFriendlyError(code, rawMessage, [plantedExtraSecret]);
      const banner = `${formatted.title}\n${formatted.message}`;
      expect(banner).not.toContain(plantedKey);
      expect(banner).not.toContain("tok_" + "x".repeat(24));
      expect(banner).not.toContain("proxypass99");
      expect(banner).not.toContain(plantedExtraSecret);
      expect(banner).not.toContain("at foo (file.ts:1:1)");
      expect(banner).not.toContain("at bar (file.ts:2:2)");
      expect(banner).not.toMatch(/^\s*at\s+/m);
    }
  });

  it("redacts secrets that arrive on status events and error events", () => {
    let state = createAssistantTurnState("run-secret");
    state = applyStreamEventToTurn(
      state,
      { type: "status", message: `Using ${plantedKey}` },
      [plantedKey],
    );
    expect(state.statusMessage).not.toContain(plantedKey);

    state = applyStreamEventToTurn(
      state,
      {
        type: "error",
        code: "auth",
        message: `${plantedAuthHeader}\n    at leak (secret.ts:1:1)`,
      },
      [plantedKey],
    );
    expect(state.status).toBe("error");
    expect(state.error?.message).not.toContain(plantedKey);
    expect(state.error?.message).not.toContain("tok_" + "x".repeat(24));
    expect(state.error?.message).not.toContain("at leak (secret.ts:1:1)");
  });
});

describe("settings schema, masking, and disclosure", () => {
  it("merges null, corrupt, and partial data.json without mutating DEFAULT_SETTINGS", () => {
    const defaultsBefore = structuredClone(DEFAULT_SETTINGS);

    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings("corrupt")).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings(42)).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings([])).toEqual(DEFAULT_SETTINGS);

    const merged = mergeSettings({
      defaultBackendId: "  openai-compatible  ",
      cardsFolder: "   ",
      selectedModelByBackend: {
        "  openai-compatible  ": "  deepseek-chat  ",
        "": "skip",
        "cursor-cli": "   ",
      },
      cursor: {
        cursorAgentRoot: "  C:/cursor-agent  ",
        cliPath: "  agent  ",
        useSystemProxy: "yes",
        allowAddDir: true,
        extraDirs: ["  D:/notes  ", "", "D:/notes", "  D:/refs  ", 7],
      },
      openai: {
        preset: "deepseek",
        baseUrl: "  https://api.deepseek.com/v1  ",
        models: [],
        apiKey: `  ${plantedKey}  `,
        timeoutMs: -5,
      },
    });

    expect(merged.defaultBackendId).toBe("openai-compatible");
    expect(merged.cardsFolder).toBe(DEFAULT_CARDS_FOLDER);
    expect(merged.selectedModelByBackend).toEqual({ "openai-compatible": "deepseek-chat" });
    expect(merged.cursor).toEqual({
      cursorAgentRoot: "C:/cursor-agent",
      cliPath: "agent",
      useSystemProxy: false,
      allowAddDir: true,
      extraDirs: ["D:/notes", "D:/refs"],
    });
    expect(merged.openai.preset).toBe("deepseek");
    expect(merged.openai.baseUrl).toBe(DEEPSEEK_BASE_URL);
    expect(merged.openai.models).toEqual(DEEPSEEK_DEFAULT_MODELS.map((model) => model.id));
    expect(merged.openai.apiKey).toBe(plantedKey);
    expect(merged.openai.timeoutMs).toBe(DEFAULT_OPENAI_TIMEOUT_MS);

    const custom = mergeSettings({
      openai: {
        preset: "custom",
        models: ["  llama  ", "llama", " qwen "],
        timeoutMs: 12_000,
      },
    });
    expect(custom.openai.preset).toBe("custom");
    expect(custom.openai.models).toEqual(["llama", "qwen"]);
    expect(custom.openai.timeoutMs).toBe(12_000);

    expect(DEFAULT_SETTINGS).toEqual(defaultsBefore);
    expect(DEFAULT_SETTINGS.cursor.extraDirs).toEqual([]);
    expect(DEFAULT_SETTINGS.openai.models).toEqual(DEEPSEEK_DEFAULT_MODELS.map((model) => model.id));
  });

  it("parses multiline lists, serializes settings, and reports configured secrets", () => {
    expect(parseMultilineList("  a  \r\n\nb\nb\n  \n c ")).toEqual(["a", "b", "c"]);

    const merged = mergeSettings({
      openai: { apiKey: `  ${plantedKey}  ` },
    });
    expect(hasConfiguredOpenAIKey(merged)).toBe(true);
    expect(getConfiguredSecrets(merged)).toEqual([plantedKey]);
    expect(hasConfiguredOpenAIKey(DEFAULT_SETTINGS)).toBe(false);
    expect(getConfiguredSecrets(DEFAULT_SETTINGS)).toEqual([]);

    const serialized = serializeSettings(merged);
    expect(serialized).toEqual(merged);
    expect(serialized).not.toBe(merged);
    serialized.openai.models.push("mutated");
    expect(merged.openai.models).not.toContain("mutated");
  });

  it("masks API keys and never exposes raw keys or prefixes in the view model", () => {
    expect(maskApiKey("")).toBe("");
    expect(maskApiKey("   ")).toBe("");
    expect(maskApiKey(plantedKey)).toBe("••••••••");
    expect(maskApiKey(plantedKey)).not.toContain("sk-");
    expect(maskApiKey(plantedKey)).not.toContain("testkey");

    const unset = getApiKeyViewModel(DEFAULT_SETTINGS);
    expect(unset).toEqual({
      isConfigured: false,
      maskedPlaceholder: "",
      inputPlaceholder: "Enter API key",
      statusLabel: "Not configured",
    });

    const configured = getApiKeyViewModel(
      mergeSettings({ openai: { apiKey: plantedKey } }),
    );
    expect(configured).toEqual({
      isConfigured: true,
      maskedPlaceholder: "••••••••",
      inputPlaceholder: "•••••••• (saved — enter new key to replace)",
      statusLabel: "Saved locally in Obsidian data.json (masked)",
    });
    const serializedView = JSON.stringify(configured);
    expect(serializedView).not.toContain(plantedKey);
    expect(serializedView).not.toContain("sk-");
    expect(serializedView).not.toContain("testkey");
  });

  it("discloses opt-in --add-dir vault-external read-only access", () => {
    expect(ADD_DIR_DISCLOSURE_TEXT).toContain("--add-dir");
    expect(ADD_DIR_DISCLOSURE_TEXT).toMatch(/vault-external|outside the vault/i);
    expect(ADD_DIR_DISCLOSURE_TEXT).toContain("--mode ask");
    expect(ADD_DIR_DISCLOSURE_TEXT).toMatch(/read-only/i);
  });

  it("keeps styles.css on Obsidian CSS variables with zero hardcoded colors", () => {
    const css = readFileSync(path.join(repoRoot, "styles.css"), "utf8");
    expect(checkStylesContent(css)).toEqual([]);
  });

  it("keeps LectioView vendor-neutral and SettingsTab masked + disclosed", () => {
    const viewSrc = readFileSync(path.join(repoRoot, "src", "ui", "LectioView.ts"), "utf8");
    expect(viewSrc).not.toContain('"cursor-cli"');
    expect(viewSrc).not.toContain('"openai-compatible"');
    expect(viewSrc).toContain("MarkdownRenderer.render(");
    expect(viewSrc).toContain("handle.abort()");
    expect(viewSrc).toContain('data-slot": "assistant-actions"');

    const settingsTabSrc = readFileSync(
      path.join(repoRoot, "src", "ui", "SettingsTab.ts"),
      "utf8",
    );
    expect(settingsTabSrc).toContain("ADD_DIR_DISCLOSURE_TEXT");
    expect(settingsTabSrc).toContain('text.inputEl.type = "password"');
    expect(settingsTabSrc).toContain('text.setValue("")');
    expect(settingsTabSrc).not.toContain("text.setValue(settings.openai.apiKey)");
  });
});
