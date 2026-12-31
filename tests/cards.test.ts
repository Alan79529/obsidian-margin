import { describe, expect, it } from "vitest";
import { CardExportHookRegistry } from "../src/core/cardHook";
import type { CardExportHook, DistilledCard } from "../src/core/types";
import {
  MAX_DISTILLED_CARDS,
  buildDistillationPrompt,
  formatCardMarkdown,
  normalizeVaultFolderPath,
  parseDistilledCards,
  sanitizeCardFilenameSlug,
  writeDistilledCards,
  type CardVaultAdapter,
} from "../src/storage/cards";

const CREATED_AT = Date.UTC(2026, 11, 31, 15, 0, 0);

function makeCard(overrides: Partial<DistilledCard> = {}): DistilledCard {
  return {
    title: "Mutex ownership",
    body: "A mutex is owned by the locking thread.\nUnlocking from another thread is invalid.",
    sourcePath: "notes/locks.md",
    mode: "plain",
    createdAt: CREATED_AT,
    ...overrides,
  };
}

class MemoryVault implements CardVaultAdapter {
  readonly folders = new Set<string>();
  readonly files = new Map<string, string>();
  readonly writes: string[] = [];

  async exists(vaultPath: string): Promise<boolean> {
    return this.folders.has(vaultPath) || this.files.has(vaultPath);
  }

  async createFolder(vaultPath: string): Promise<void> {
    this.folders.add(vaultPath);
  }

  async writeFile(vaultPath: string, content: string): Promise<void> {
    this.writes.push(vaultPath);
    this.files.set(vaultPath, content);
  }
}

describe("buildDistillationPrompt", () => {
  it("includes note path, turns, focus turn, and JSON array instructions", () => {
    const prompt = buildDistillationPrompt({
      notePath: "notes/locks.md",
      mode: "socratic",
      focusTurn: {
        userPrompt: "Focus question",
        assistantText: "Focus answer",
      },
      turns: [
        { userPrompt: "Old Q", assistantText: "Old A" },
        { userPrompt: "Recent Q", assistantText: "Recent A" },
      ],
    });

    expect(prompt).toContain("notes/locks.md");
    expect(prompt).toContain("socratic");
    expect(prompt).toContain("1 to 3");
    expect(prompt).toContain("3-5 lines");
    expect(prompt).toContain("```json");
    expect(prompt).toContain('"title"');
    expect(prompt).toContain('"body"');
    expect(prompt).toContain("Focus question");
    expect(prompt).toContain("Focus answer");
    expect(prompt).toContain("Recent Q");
    expect(prompt).toContain("Old Q");
  });

  it("caps recent turns to the last 6", () => {
    const turns = Array.from({ length: 8 }, (_, index) => ({
      userPrompt: `Q${index + 1}`,
      assistantText: `A${index + 1}`,
    }));
    const prompt = buildDistillationPrompt({
      notePath: "notes/cap.md",
      mode: "plain",
      turns,
    });

    expect(prompt).not.toContain("Q1");
    expect(prompt).not.toContain("Q2");
    expect(prompt).toContain("Q3");
    expect(prompt).toContain("Q8");
  });
});

describe("parseDistilledCards", () => {
  it("parses a clean JSON array", () => {
    const cards = parseDistilledCards(
      JSON.stringify([
        { title: "Card one", body: "Body one" },
        { title: "Card two", body: "Body two" },
      ]),
      "notes/a.md",
      "plain",
      CREATED_AT,
    );

    expect(cards).toEqual([
      {
        title: "Card one",
        body: "Body one",
        sourcePath: "notes/a.md",
        mode: "plain",
        createdAt: CREATED_AT,
      },
      {
        title: "Card two",
        body: "Body two",
        sourcePath: "notes/a.md",
        mode: "plain",
        createdAt: CREATED_AT,
      },
    ]);
  });

  it("extracts a fenced json block surrounded by prose", () => {
    const raw = [
      "Here are the cards:",
      "```json",
      '[{ "title": "# Guard clause", "body": "Line 1\\nLine 2" }]',
      "```",
      "Thanks.",
    ].join("\n");

    const cards = parseDistilledCards(raw, "notes/guard.md", "guard-break", CREATED_AT);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.title).toBe("Guard clause");
    expect(cards[0]?.body).toBe("Line 1\nLine 2");
  });

  it("parses a cards object wrapper", () => {
    const cards = parseDistilledCards(
      JSON.stringify({
        cards: [{ title: "Wrapped", body: "From object" }],
      }),
      "notes/wrap.md",
      "plain",
      CREATED_AT,
    );
    expect(cards).toEqual([
      {
        title: "Wrapped",
        body: "From object",
        sourcePath: "notes/wrap.md",
        mode: "plain",
        createdAt: CREATED_AT,
      },
    ]);
  });

  it("falls back to Markdown headings and --- separators", () => {
    const headingCards = parseDistilledCards(
      [
        "Sure! Here are your cards.",
        "I distilled the key points below:",
        "",
        "## First title",
        "First body line",
        "",
        "### Second title",
        "Second body",
      ].join("\n"),
      "notes/md.md",
      "plain",
      CREATED_AT,
    );
    expect(headingCards.map((card) => card.title)).toEqual(["First title", "Second title"]);
    expect(headingCards[0]?.body).toBe("First body line");

    const separated = parseDistilledCards(
      ["Card 1: Alpha", "Alpha body", "---", "**卡片 2:** Beta", "Beta body"].join("\n"),
      "notes/sep.md",
      "socratic",
      CREATED_AT,
    );
    expect(separated.map((card) => card.title)).toEqual(["Alpha", "Beta"]);
    expect(separated[1]?.body).toBe("Beta body");
  });

  it("caps output at 3 cards when the model returns 5", () => {
    const cards = parseDistilledCards(
      JSON.stringify(
        [1, 2, 3, 4, 5].map((index) => ({
          title: `Title ${index}`,
          body: `Body ${index}`,
        })),
      ),
      "notes/many.md",
      "plain",
      CREATED_AT,
    );
    expect(cards).toHaveLength(MAX_DISTILLED_CARDS);
    expect(cards.map((card) => card.title)).toEqual(["Title 1", "Title 2", "Title 3"]);
  });

  it("skips entries with empty title or body", () => {
    const cards = parseDistilledCards(
      JSON.stringify([
        { title: "  ", body: "Has body" },
        { title: "Has title", body: "\n" },
        { title: "Kept", body: "Kept body" },
        { title: 12, body: "Nope" },
      ]),
      "notes/skip.md",
      "plain",
      CREATED_AT,
    );
    expect(cards).toEqual([
      {
        title: "Kept",
        body: "Kept body",
        sourcePath: "notes/skip.md",
        mode: "plain",
        createdAt: CREATED_AT,
      },
    ]);
  });

  it("returns [] for malformed or empty input", () => {
    expect(parseDistilledCards("", "notes/a.md", "plain", CREATED_AT)).toEqual([]);
    expect(parseDistilledCards("not json and no cards", "notes/a.md", "plain", CREATED_AT)).toEqual(
      [],
    );
    expect(parseDistilledCards("{ nope", "notes/a.md", "plain", CREATED_AT)).toEqual([]);
  });
});

describe("formatCardMarkdown", () => {
  it("writes YAML frontmatter, heading, and body", () => {
    const markdown = formatCardMarkdown(makeCard());
    expect(markdown).toBe(
      [
        "---",
        'source: "[[locks]]"',
        'source_path: "notes/locks.md"',
        "mode: plain",
        "created: 2026-12-31",
        "tags: [lectio-card]",
        "---",
        "",
        "# Mutex ownership",
        "",
        "A mutex is owned by the locking thread.",
        "Unlocking from another thread is invalid.",
        "",
      ].join("\n"),
    );
  });

  it("escapes YAML quotes, colons, backslashes, and brackets in note names and paths", () => {
    const markdown = formatCardMarkdown(
      makeCard({
        sourcePath: 'folder\\note "quoted": [x].md',
        title: "Escaped",
        body: "Body",
      }),
    );

    expect(markdown).toContain('source: "[[note \\"quoted\\": [x]]]"');
    expect(markdown).toContain('source_path: "folder\\\\note \\"quoted\\": [x].md"');
  });

  it("falls back to Untitled and epoch date for invalid timestamps", () => {
    const markdown = formatCardMarkdown(
      makeCard({
        sourcePath: "",
        createdAt: Number.NaN,
        title: "Title\ncontinued",
        body: "Body",
      }),
    );
    expect(markdown).toContain('source: "[[Untitled]]"');
    expect(markdown).toContain("created: 1970-01-01");
    expect(markdown).toContain("# Title continued");
  });

  it("escapes Unicode line separators, standalone CR, and control characters", () => {
    const markdown = formatCardMarkdown(
      makeCard({
        sourcePath: "notes/lock\u2028s\u2029\u0085\r\u0001.md",
        title: "Title\u2028continued\u2029\u0085\rnext\u0001line",
        body: "Body",
      }),
    );

    const lines = markdown.split("\n");
    const sourceLine = lines.find((line) => line.startsWith("source:"));
    const sourcePathLine = lines.find((line) => line.startsWith("source_path:"));
    const headingLine = lines.find((line) => line.startsWith("# "));

    expect(sourceLine).toBeDefined();
    expect(sourcePathLine).toBeDefined();
    expect(headingLine).toBeDefined();
    expect(sourcePathLine).toContain("\\u2028");
    expect(sourcePathLine).toContain("\\u2029");
    expect(sourcePathLine).toContain("\\N");
    expect(sourcePathLine).toContain("\\r");
    expect(sourcePathLine).not.toContain("\u2028");
    expect(sourcePathLine).not.toContain("\u2029");
    expect(sourcePathLine).not.toContain("\u0085");
    expect(sourcePathLine).not.toContain("\r");
    expect(sourcePathLine).not.toContain("\u0001");
    expect(headingLine).toBe("# Titlecontinued nextline");
    expect(headingLine).not.toContain("\u2028");
    expect(headingLine).not.toContain("\r");
    expect(markdown).not.toMatch(/[\u0001\u0085\u2028\u2029]/);
  });
});

describe("normalizeVaultFolderPath and sanitizeCardFilenameSlug", () => {
  it("rejects traversal, absolute paths, reserved characters, and device names", () => {
    const rejected = [
      "",
      "   ",
      "../escape",
      "cards/../evil",
      "/abs/path",
      "C:\\abs",
      "\\\\unc\\share",
      "cards/foo<bar>",
      'cards/foo"bar',
      "cards/foo|bar",
      "cards/foo?bar",
      "cards/foo*bar",
      "cards/con\u0001trol",
      "cards/CON",
      "NUL",
      "study/COM1",
      "cards/.",
      "cards/foo.",
    ];

    for (const value of rejected) {
      expect(() => normalizeVaultFolderPath(value), value).toThrow();
    }

    expect(normalizeVaultFolderPath(" cards ")).toBe("cards");
    expect(normalizeVaultFolderPath("study\\cards\\")).toBe("study/cards");
  });

  it("preserves Chinese titles and sanitizes unsafe filename characters", () => {
    expect(sanitizeCardFilenameSlug("并发锁守卫")).toBe("并发锁守卫");
    expect(sanitizeCardFilenameSlug('Guard: "lock"/path?')).toBe("Guard-lock-path");
    expect(sanitizeCardFilenameSlug("..")).toBe("lectio-card");
    expect(sanitizeCardFilenameSlug("CON")).toBe("lectio-card");
    expect(sanitizeCardFilenameSlug("???")).toBe("lectio-card");
    expect(sanitizeCardFilenameSlug("a".repeat(90)).length).toBeLessThanOrEqual(80);
  });
});

describe("writeDistilledCards", () => {
  it("creates nested folder segments recursively when missing", async () => {
    const vault = new MemoryVault();
    const written = await writeDistilledCards(vault, "study/cards", [makeCard()]);

    expect(vault.folders.has("study")).toBe(true);
    expect(vault.folders.has("study/cards")).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe("study/cards/Mutex-ownership.md");
    expect(vault.files.get("study/cards/Mutex-ownership.md")).toContain("# Mutex ownership");
  });

  it("avoids overwriting existing files with -2 and -3 suffixes", async () => {
    const vault = new MemoryVault();
    vault.folders.add("cards");
    vault.files.set("cards/Mutex-ownership.md", "existing");
    vault.files.set("cards/Mutex-ownership-2.md", "existing-2");

    const written = await writeDistilledCards(vault, "cards", [makeCard()]);
    expect(written[0]?.path).toBe("cards/Mutex-ownership-3.md");
    expect(vault.files.get("cards/Mutex-ownership.md")).toBe("existing");
  });

  it("handles same-title collisions within the same batch", async () => {
    const vault = new MemoryVault();
    const written = await writeDistilledCards(vault, "cards", [
      makeCard({ title: "Same title", body: "One" }),
      makeCard({ title: "Same title", body: "Two" }),
      makeCard({ title: "Same title", body: "Three" }),
    ]);

    expect(written.map((entry) => entry.path)).toEqual([
      "cards/Same-title.md",
      "cards/Same-title-2.md",
      "cards/Same-title-3.md",
    ]);
  });

  it("rejects path traversal in cardsFolder without writing anything", async () => {
    const vault = new MemoryVault();
    await expect(writeDistilledCards(vault, "../escape", [makeCard()])).rejects.toThrow();
    await expect(writeDistilledCards(vault, "cards/../evil", [])).rejects.toThrow();
    await expect(writeDistilledCards(vault, "cards/../escape", [makeCard()])).rejects.toThrow();
    expect(vault.writes).toEqual([]);
    expect(vault.files.size).toBe(0);
    expect(vault.folders.size).toBe(0);
  });

  it("allows a cards folder whose name contains .. without treating it as traversal", async () => {
    const vault = new MemoryVault();
    const written = await writeDistilledCards(vault, "study..cards", [makeCard()]);

    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe("study..cards/Mutex-ownership.md");
    expect(vault.folders.has("study..cards")).toBe(true);
    expect(vault.files.get("study..cards/Mutex-ownership.md")).toContain("# Mutex ownership");
  });

  it("returns [] for an empty card list after validating the folder", async () => {
    const vault = new MemoryVault();
    await expect(writeDistilledCards(vault, "cards", [])).resolves.toEqual([]);
    expect(vault.writes).toEqual([]);
  });
});

describe("CardExportHookRegistry", () => {
  function makeHook(id: string): CardExportHook {
    return {
      id,
      exportCard: async () => undefined,
    };
  }

  it("registers, lists a snapshot, unregisters, clears, and reports size", () => {
    const registry = new CardExportHookRegistry();
    const first = makeHook("sink-a");
    const second = makeHook("sink-b");

    const unsubscribe = registry.register(first);
    registry.register(second);
    expect(registry.size).toBe(2);
    expect(registry.get("sink-a")).toBe(first);

    const snapshot = registry.list();
    expect(snapshot).toEqual([first, second]);
    (snapshot as CardExportHook[]).pop();
    expect(registry.list()).toEqual([first, second]);

    expect(registry.unregister("sink-a")).toBe(true);
    expect(registry.get("sink-a")).toBeUndefined();
    expect(registry.size).toBe(1);

    unsubscribe();
    expect(registry.get("sink-b")).toBe(second);

    registry.clear();
    expect(registry.size).toBe(0);
    expect(registry.list()).toEqual([]);
  });

  it("does not let an old unsubscribe remove a newer replacement hook", () => {
    const registry = new CardExportHookRegistry();
    const original = makeHook("sink");
    const replacement = makeHook("sink");

    const unsubscribe = registry.register(original);
    registry.register(replacement);
    unsubscribe();

    expect(registry.get("sink")).toBe(replacement);
    expect(registry.size).toBe(1);
  });

  it("throws on an empty hook id", () => {
    const registry = new CardExportHookRegistry();
    expect(() => registry.register(makeHook("   "))).toThrow();
    expect(() => registry.register(makeHook(""))).toThrow();
  });
});
