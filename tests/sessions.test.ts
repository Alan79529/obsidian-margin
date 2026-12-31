import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_TURNS_PER_NOTE,
  SESSION_STORE_VERSION,
  SessionStore,
  normalizeNotePath,
} from "../src/storage/sessions";

describe("normalizeNotePath", () => {
  it("normalizes slashes, trims, and strips relative prefixes", () => {
    expect(normalizeNotePath("  notes\\topic.md  ")).toBe("notes/topic.md");
    expect(normalizeNotePath("./notes//topic.md/")).toBe("notes/topic.md");
    expect(normalizeNotePath("/notes/topic.md")).toBe("notes/topic.md");
    expect(normalizeNotePath("")).toBe("");
    expect(normalizeNotePath("   ")).toBe("");
  });
});

describe("SessionStore chatId persistence", () => {
  it("round-trips SessionRecord and chatId through toJSON/fromJSON", () => {
    const store = new SessionStore();
    store.setChatId("notes\\alpha.md", "cursor-cli", "chat-alpha", 1000);
    store.appendTurn("notes/alpha.md", {
      mode: "plain",
      userPrompt: "Explain this",
      assistantText: "Here is the explanation.",
      createdAt: 1001,
    });

    const snapshot = store.toJSON();
    expect(snapshot.version).toBe(SESSION_STORE_VERSION);
    expect(snapshot.notes["notes/alpha.md"]?.chatIds["cursor-cli"]).toBe("chat-alpha");

    const restored = SessionStore.fromJSON(snapshot);
    expect(restored.getChatId("notes/alpha.md", "cursor-cli")).toBe("chat-alpha");
    expect(restored.getSessionRecord("./notes/alpha.md", "cursor-cli")).toEqual({
      notePath: "notes/alpha.md",
      backendId: "cursor-cli",
      chatId: "chat-alpha",
      updatedAt: 1001,
    });
    expect(restored.getTurns("notes/alpha.md")).toEqual([
      {
        mode: "plain",
        userPrompt: "Explain this",
        assistantText: "Here is the explanation.",
        createdAt: 1001,
      },
    ]);
  });

  it("isolates chatIds per backend on the same note", () => {
    const store = new SessionStore();
    store.setChatId("notes/shared.md", "cursor-cli", "cli-chat", 10);
    store.setChatId("notes/shared.md", "openai-compatible", "http-chat", 11);

    expect(store.getChatId("notes/shared.md", "cursor-cli")).toBe("cli-chat");
    expect(store.getChatId("notes/shared.md", "openai-compatible")).toBe("http-chat");

    store.setChatId("notes/shared.md", "cursor-cli", "cli-chat-2", 12);
    expect(store.getChatId("notes/shared.md", "cursor-cli")).toBe("cli-chat-2");
    expect(store.getChatId("notes/shared.md", "openai-compatible")).toBe("http-chat");
    expect(store.listRecords()).toEqual([
      {
        notePath: "notes/shared.md",
        backendId: "cursor-cli",
        chatId: "cli-chat-2",
        updatedAt: 12,
      },
      {
        notePath: "notes/shared.md",
        backendId: "openai-compatible",
        chatId: "http-chat",
        updatedAt: 12,
      },
    ]);
  });

  it("ignores empty note paths, backend ids, and chat ids", () => {
    const store = new SessionStore();
    store.setChatId("", "cursor-cli", "chat");
    store.setChatId("notes/a.md", "  ", "chat");
    store.setChatId("notes/a.md", "cursor-cli", "   ");
    expect(store.listRecords()).toEqual([]);
  });
});

describe("SessionStore rename, delete, and clear", () => {
  it("migrates a single file rename and preserves chatId and turns", () => {
    const store = new SessionStore();
    store.setSessionRecord({
      notePath: "notes/old.md",
      backendId: "cursor-cli",
      chatId: "chat-old",
      updatedAt: 50,
    });
    store.appendTurn("notes/old.md", {
      mode: "socratic",
      userPrompt: "Quiz me",
      assistantText: "What is a guard?",
      reasoning: "Need a precise definition.",
      createdAt: 51,
    });

    expect(store.migrateRename("notes\\old.md", "notes/new.md")).toBe(true);
    expect(store.getChatId("notes/old.md", "cursor-cli")).toBeUndefined();
    expect(store.getSessionRecord("notes/new.md", "cursor-cli")).toEqual({
      notePath: "notes/new.md",
      backendId: "cursor-cli",
      chatId: "chat-old",
      updatedAt: 51,
    });
    expect(store.getTurns("notes/new.md")).toEqual([
      {
        mode: "socratic",
        userPrompt: "Quiz me",
        assistantText: "What is a guard?",
        reasoning: "Need a precise definition.",
        createdAt: 51,
      },
    ]);
    expect(store.toJSON().notes["notes/new.md"]?.notePath).toBe("notes/new.md");
  });

  it("migrates a folder rename without touching sibling folders", () => {
    const store = new SessionStore();
    store.setChatId("oldFolder/a.md", "cursor-cli", "chat-a", 1);
    store.setChatId("oldFolder/nested/b.md", "openai-compatible", "chat-b", 2);
    store.setChatId("oldFolder2/note.md", "cursor-cli", "chat-sibling", 3);
    store.appendTurn("oldFolder/a.md", {
      mode: "plain",
      userPrompt: "A",
      assistantText: "Answer A",
      createdAt: 4,
    });

    expect(store.migrateRename("oldFolder", "newFolder")).toBe(true);
    expect(store.getChatId("newFolder/a.md", "cursor-cli")).toBe("chat-a");
    expect(store.getChatId("newFolder/nested/b.md", "openai-compatible")).toBe("chat-b");
    expect(store.getTurns("newFolder/a.md")[0]?.assistantText).toBe("Answer A");
    expect(store.getChatId("oldFolder/a.md", "cursor-cli")).toBeUndefined();
    expect(store.getChatId("oldFolder/nested/b.md", "openai-compatible")).toBeUndefined();
    expect(store.getChatId("oldFolder2/note.md", "cursor-cli")).toBe("chat-sibling");
  });

  it("returns false when rename paths are empty or equal", () => {
    const store = new SessionStore();
    store.setChatId("notes/a.md", "cursor-cli", "chat", 1);
    expect(store.migrateRename("", "notes/b.md")).toBe(false);
    expect(store.migrateRename("notes/a.md", "notes/a.md")).toBe(false);
    expect(store.migrateRename("./notes/a.md", "notes\\a.md")).toBe(false);
  });

  it("deletes a single note and a whole folder", () => {
    const store = new SessionStore();
    store.setChatId("notes/keep.md", "cursor-cli", "keep", 1);
    store.setChatId("notes/drop.md", "cursor-cli", "drop", 2);
    store.setChatId("folder/a.md", "cursor-cli", "a", 3);
    store.setChatId("folder/nested/b.md", "cursor-cli", "b", 4);
    store.setChatId("folder2/c.md", "cursor-cli", "c", 5);

    expect(store.deleteNote("notes/drop.md")).toBe(true);
    expect(store.getChatId("notes/drop.md", "cursor-cli")).toBeUndefined();
    expect(store.getChatId("notes/keep.md", "cursor-cli")).toBe("keep");

    expect(store.deleteNote("folder")).toBe(true);
    expect(store.getChatId("folder/a.md", "cursor-cli")).toBeUndefined();
    expect(store.getChatId("folder/nested/b.md", "cursor-cli")).toBeUndefined();
    expect(store.getChatId("folder2/c.md", "cursor-cli")).toBe("c");
    expect(store.deleteNote("missing")).toBe(false);
  });

  it("clears only the target note for New Chat", () => {
    const store = new SessionStore();
    store.setChatId("notes/one.md", "cursor-cli", "one", 1);
    store.appendTurn("notes/one.md", {
      mode: "plain",
      userPrompt: "Q1",
      assistantText: "A1",
      createdAt: 2,
    });
    store.setChatId("notes/two.md", "cursor-cli", "two", 3);

    expect(store.clearNote("notes/one.md")).toBe(true);
    expect(store.getChatId("notes/one.md", "cursor-cli")).toBeUndefined();
    expect(store.getTurns("notes/one.md")).toEqual([]);
    expect(store.getChatId("notes/two.md", "cursor-cli")).toBe("two");
    expect(store.clearNote("notes/one.md")).toBe(false);
  });
});

describe("SessionStore turns and history", () => {
  it("caps turns at the default of 40 and keeps the newest", () => {
    const store = new SessionStore();
    for (let index = 1; index <= DEFAULT_MAX_TURNS_PER_NOTE + 1; index += 1) {
      store.appendTurn("notes/cap.md", {
        mode: "plain",
        userPrompt: `Q${index}`,
        assistantText: `A${index}`,
        createdAt: index,
      });
    }

    const turns = store.getTurns("notes/cap.md");
    expect(turns).toHaveLength(DEFAULT_MAX_TURNS_PER_NOTE);
    expect(turns[0]?.userPrompt).toBe("Q2");
    expect(turns[turns.length - 1]?.userPrompt).toBe(`Q${DEFAULT_MAX_TURNS_PER_NOTE + 1}`);
  });

  it("honors a custom maxTurnsPerNote cap", () => {
    const store = new SessionStore({ maxTurnsPerNote: 3 });
    for (let index = 1; index <= 5; index += 1) {
      store.appendTurn("notes/small.md", {
        mode: "guard-break",
        userPrompt: `Q${index}`,
        assistantText: `A${index}`,
        createdAt: index,
      });
    }

    expect(store.getTurns("notes/small.md").map((turn) => turn.assistantText)).toEqual([
      "A3",
      "A4",
      "A5",
    ]);
  });

  it("returns a defensive copy of turns", () => {
    const store = new SessionStore();
    store.appendTurn("notes/copy.md", {
      mode: "plain",
      userPrompt: "Q",
      assistantText: "A",
      createdAt: 1,
    });
    const turns = store.getTurns("notes/copy.md");
    turns[0]!.assistantText = "mutated";
    turns.push({
      mode: "plain",
      userPrompt: "extra",
      assistantText: "extra",
      createdAt: 2,
    });
    expect(store.getTurns("notes/copy.md")).toEqual([
      {
        mode: "plain",
        userPrompt: "Q",
        assistantText: "A",
        createdAt: 1,
      },
    ]);
  });

  it("omits blank reasoning and ignores empty assistant text", () => {
    const store = new SessionStore();
    store.appendTurn("notes/reason.md", {
      mode: "plain",
      userPrompt: "Q",
      assistantText: "   ",
      createdAt: 1,
    });
    store.appendTurn("notes/reason.md", {
      mode: "plain",
      userPrompt: "Q",
      assistantText: "A",
      reasoning: "   ",
      createdAt: 2,
    });
    expect(store.getTurns("notes/reason.md")).toEqual([
      {
        mode: "plain",
        userPrompt: "Q",
        assistantText: "A",
        createdAt: 2,
      },
    ]);
  });

  it("builds request history only when the backend cannot resume", () => {
    const store = new SessionStore();
    expect(store.buildRequestHistory("notes/hist.md", false)).toBeUndefined();

    store.appendTurn("notes/hist.md", {
      mode: "plain",
      userPrompt: "What is a mutex?",
      assistantText: "A lock with ownership.",
      createdAt: 1,
    });

    expect(store.buildRequestHistory("notes/hist.md", true)).toBeUndefined();
    expect(store.buildRequestHistory("notes/hist.md", false)).toEqual([
      { role: "user", content: "What is a mutex?" },
      { role: "assistant", content: "A lock with ownership." },
    ]);
  });
});

describe("SessionStore.fromJSON resilience", () => {
  it("handles null, malformed, and partial payloads without storing API keys", () => {
    expect(SessionStore.fromJSON(null).toJSON()).toEqual({
      version: SESSION_STORE_VERSION,
      notes: {},
    });
    expect(SessionStore.fromJSON(undefined).listRecords()).toEqual([]);
    expect(SessionStore.fromJSON("nope").listRecords()).toEqual([]);
    expect(SessionStore.fromJSON([]).listRecords()).toEqual([]);

    const planted = "placeholder-" + "secret-value";
    const restored = SessionStore.fromJSON({
      version: 99,
      apiKey: planted,
      notes: {
        "notes\\partial.md": {
          notePath: "notes/partial.md",
          apiKey: planted,
          chatIds: {
            "cursor-cli": "chat-ok",
            "openai-compatible": 12,
            "": "skip-me",
          },
          turns: [
            {
              mode: "not-a-mode",
              userPrompt: "Q",
              assistantText: "A",
              createdAt: 7,
            },
            {
              mode: "plain",
              userPrompt: "skip",
              assistantText: "  ",
            },
            "bad-turn",
          ],
          updatedAt: 8,
        },
        "empty.md": {
          chatIds: {},
          turns: [],
        },
        "broken.md": "nope",
      },
    });

    expect(restored.getChatId("notes/partial.md", "cursor-cli")).toBe("chat-ok");
    expect(restored.getChatId("notes/partial.md", "openai-compatible")).toBeUndefined();
    expect(restored.getTurns("notes/partial.md")).toEqual([
      {
        mode: "plain",
        userPrompt: "Q",
        assistantText: "A",
        createdAt: 7,
      },
    ]);
    expect(restored.getChatId("empty.md", "cursor-cli")).toBeUndefined();

    const serialized = JSON.stringify(restored.toJSON());
    expect(serialized).not.toContain(planted);
    expect(serialized).not.toContain("apiKey");
  });

  it("caps loaded turns to maxTurnsPerNote", () => {
    const restored = SessionStore.fromJSON(
      {
        version: 1,
        notes: {
          "notes/load.md": {
            notePath: "notes/load.md",
            chatIds: { "cursor-cli": "chat" },
            turns: [1, 2, 3, 4].map((index) => ({
              mode: "plain",
              userPrompt: `Q${index}`,
              assistantText: `A${index}`,
              createdAt: index,
            })),
            updatedAt: 4,
          },
        },
      },
      { maxTurnsPerNote: 2 },
    );

    expect(restored.getTurns("notes/load.md").map((turn) => turn.userPrompt)).toEqual(["Q3", "Q4"]);
  });
});
