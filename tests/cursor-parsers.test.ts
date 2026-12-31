import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseCursorModels, sanitizeCursorCliText } from "../src/backends/cursor/modelsParser";
import { CursorNdjsonParser, mapCursorErrorCode } from "../src/backends/cursor/ndjsonParser";
import type { TutorStreamEvent } from "../src/core/types";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(testsDir, "fixtures", "cursor-stream-json.ndjson");
const toolTurnFixturePath = path.join(testsDir, "fixtures", "cursor-stream-tool-turn.ndjson");
const modelsFixturePath = path.join(testsDir, "fixtures", "cursor-models.txt");

function readFixture(): string {
  return readFileSync(fixturePath, "utf8");
}

function replayInChunks(raw: string, chunkSize: number): { events: TutorStreamEvent[]; parser: CursorNdjsonParser } {
  const parser = new CursorNdjsonParser();
  const events: TutorStreamEvent[] = [];
  for (let offset = 0; offset < raw.length; offset += chunkSize) {
    events.push(...parser.feed(raw.slice(offset, offset + chunkSize)));
  }
  events.push(...parser.flush());
  return { events, parser };
}

describe("CursorNdjsonParser Replay Fixture contract", () => {
  const expectedEvents: TutorStreamEvent[] = [
    { type: "status", message: "Connected (Auto)" },
    { type: "reasoning-delta", text: "The" },
    { type: "reasoning-delta", text: " reader" },
    { type: "reasoning-delta", text: " wants a plain explanation." },
    { type: "text-delta", text: "one" },
    { type: "text-delta", text: " two" },
    { type: "text-delta", text: " three" },
    { type: "text-delta", text: " four" },
    { type: "text-delta", text: " five" },
    { type: "done", sessionId: "00000000-0000-4000-8000-000000000001" },
  ];

  it("maps the captured stream-json Replay Fixture without duplicating the final assembled assistant event", () => {
    const raw = readFixture();
    const parser = new CursorNdjsonParser();
    const events = [...parser.feed(raw), ...parser.flush()];

    expect(events).toEqual(expectedEvents);
    expect(parser.getState()).toBe("done");
    expect(parser.getSessionId()).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("produces identical TutorStreamEvent sequences across split chunks and CRLF framing", () => {
    const raw = readFixture().replace(/\r?\n/g, "\r\n");
    for (const chunkSize of [1, 7, 19, 64, 256]) {
      const { events, parser } = replayInChunks(raw, chunkSize);
      expect(events).toEqual(expectedEvents);
      expect(parser.getState()).toBe("done");
    }
  });

  it("handles a trailing partial line without a final newline when flushed", () => {
    const rawNoTrailingNewline = readFixture().trimEnd();
    const parser = new CursorNdjsonParser();
    const beforeFlush = parser.feed(rawNoTrailingNewline);
    expect(beforeFlush.some((e) => e.type === "done")).toBe(false);

    const afterFlush = parser.flush();
    expect([...beforeFlush, ...afterFlush]).toEqual(expectedEvents);
  });

  it("replays a tool-turn fixture without duplicating the pre-tool-call assembled assistant event", () => {
    const raw = readFileSync(toolTurnFixturePath, "utf8");
    const expectedToolTurnEvents: TutorStreamEvent[] = [
      { type: "status", message: "Connected (Auto)" },
      { type: "reasoning-delta", text: "I should" },
      { type: "reasoning-delta", text: " read the note first." },
      { type: "text-delta", text: "Checking " },
      { type: "text-delta", text: "the note." },
      { type: "text-delta", text: "Done " },
      { type: "text-delta", text: "summarizing." },
      { type: "done", sessionId: "00000000-0000-4000-8000-000000000010" },
    ];

    const parser = new CursorNdjsonParser();
    const events = [...parser.feed(raw), ...parser.flush()];
    const joinedText = events
      .filter((event): event is Extract<TutorStreamEvent, { type: "text-delta" }> => event.type === "text-delta")
      .map((event) => event.text)
      .join("");

    expect(events).toEqual(expectedToolTurnEvents);
    expect(joinedText.split("Checking the note.").length - 1).toBe(1);
    expect(joinedText.split("Done summarizing.").length - 1).toBe(1);
    expect(parser.getState()).toBe("done");
    expect(parser.getSessionId()).toBe("00000000-0000-4000-8000-000000000010");

    for (const chunkSize of [1, 7, 19, 64, 256]) {
      const replayed = replayInChunks(raw, chunkSize);
      expect(replayed.events).toEqual(expectedToolTurnEvents);
      expect(replayed.parser.getState()).toBe("done");
    }
  });

  it("handles multi-turn assistant messages (e.g. read-only tool turn) and non-partial assistant events", () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Checking " }] },
        timestamp_ms: 1,
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Checking file." }] },
      }),
      JSON.stringify({ type: "tool_call", subtype: "read", path: "/vault/note.md" }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Final answer." }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "chat-2" }),
    ].join("\n") + "\n";

    const debugTypes: string[] = [];
    const trackingParser = new CursorNdjsonParser({ onDebug: (t) => debugTypes.push(t) });
    const events = [...trackingParser.feed(lines), ...trackingParser.flush()];

    expect(debugTypes).toEqual(["tool_call"]);
    expect(events).toEqual([
      { type: "text-delta", text: "Checking " },
      { type: "text-delta", text: "file." },
      { type: "text-delta", text: "Final answer." },
      { type: "done", sessionId: "chat-2" },
    ]);
    expect(trackingParser.getState()).toBe("done");
  });

  it("falls back to result.result text when no assistant deltas were emitted", () => {
    const parser = new CursorNdjsonParser();
    const events = parser.feed(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Direct result", session_id: "chat-9" })}\n`,
    );
    expect(events).toEqual([
      { type: "text-delta", text: "Direct result" },
      { type: "done", sessionId: "chat-9" },
    ]);
  });

  it("maps protocol, error events, and redacts planted secrets", () => {
    const plantedKey = "sk-" + "z".repeat(24);
    const parser = new CursorNdjsonParser({ extraSecrets: [plantedKey] });
    const events = parser.feed(
      `${JSON.stringify({ type: "result", subtype: "error", is_error: true, result: `Unauthorized with ${plantedKey}` })}\n`,
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
    if (events[0]?.type === "error") {
      expect(events[0].code).toBe("auth");
      expect(events[0].message).not.toContain(plantedKey);
      expect(events[0].message).toContain("[REDACTED]");
    }
    expect(parser.getState()).toBe("error");

    const malformedParser = new CursorNdjsonParser();
    const bad = malformedParser.feed("{broken json\n");
    expect(bad).toEqual([
      { type: "error", code: "protocol", message: "Invalid JSON line from Cursor CLI stream" },
    ]);
    expect(malformedParser.getState()).toBe("error");
  });

  it("enforces cancel/abort terminal state with zero late tokens (first chunk, mid-stream, after done)", () => {
    const lines = readFixture().trim().split(/\r?\n/);

    // 1. Cancel during first chunk
    const p1 = new CursorNdjsonParser();
    const initEvents = p1.feed(`${lines[0]}\n`);
    expect(initEvents).toHaveLength(1);
    p1.cancel();
    expect(p1.getState()).toBe("cancelled");
    expect(p1.feed(lines.slice(1).join("\n") + "\n")).toEqual([]);
    expect(p1.flush()).toEqual([]);

    // 2. Cancel mid-stream after partial text
    const p2 = new CursorNdjsonParser();
    const midEvents = p2.feed(lines.slice(0, 8).join("\n") + "\n");
    expect(midEvents.some((e) => e.type === "text-delta")).toBe(true);
    p2.cancel();
    expect(p2.getState()).toBe("cancelled");
    expect(p2.feed(lines.slice(8).join("\n") + "\n")).toEqual([]);
    expect(p2.flush()).toEqual([]);

    // 3. Cancel after done keeps terminal done state and emits nothing
    const p3 = new CursorNdjsonParser();
    p3.feed(readFixture());
    expect(p3.getState()).toBe("done");
    p3.cancel();
    expect(p3.getState()).toBe("done");
    expect(p3.feed(`${lines[6]}\n`)).toEqual([]);
    expect(p3.flush()).toEqual([]);
  });

  it("maps error categories deterministically and avoids leaking secrets in debug hooks", () => {
    expect(mapCursorErrorCode("Please run agent login")).toBe("auth");
    expect(mapCursorErrorCode("HTTP 402 billing quota exceeded")).toBe("quota");
    expect(mapCursorErrorCode("HTTP 429 rate limit exceeded")).toBe("rate-limit");
    expect(mapCursorErrorCode("Request timed out")).toBe("timeout");
    expect(mapCursorErrorCode("connect ECONNREFUSED")).toBe("offline");
    expect(mapCursorErrorCode("unexpected schema")).toBe("protocol");

    const planted = "sk-" + "q".repeat(24);
    const onDebug = vi.fn();
    const parser = new CursorNdjsonParser({ extraSecrets: [planted], onDebug });
    parser.feed(`${JSON.stringify({ type: `custom-${planted}` })}\n`);
    expect(onDebug).toHaveBeenCalledWith("custom-[REDACTED]");
  });
});

describe("parseCursorModels", () => {
  it("parses the captured cursor-models.txt Replay Fixture with trailing zero-width chars stripped", () => {
    const fixtureModels = readFileSync(modelsFixturePath, "utf8");
    const parsed = parseCursorModels(fixtureModels);
    expect(parsed.map((m) => m.id)).toEqual([
      "auto",
      "composer-2.5",
      "grok-4.7-low",
      "grok-4.7-low-fast",
      "grok-4.7-medium",
      "grok-4.7-medium-fast",
      "grok-4.7-high",
      "grok-4.7-high-fast",
      "grok-4.7-xhigh",
      "grok-4.7-xhigh-fast",
    ]);
    expect(parsed.find((m) => m.id === "grok-4.7-high-fast")?.label).toBe("Grok 4.7 High Fast");
  });

  it("strips ANSI escapes and zero-width chars including empirically observed grok-4.7-*-fast rows", () => {
    const raw = [
      "\uFEFF\x1B[1mAvailable models\x1B[0m",
      "",
      "\x1B[36mauto\x1B[0m - Auto (current, default)",
      "composer-2.5 - Composer 2.5",
      "grok-4.7-low-fast - Grok 4.7 Low Fast\u200B\u200B",
      "grok-4.7-medium-fast - Grok 4.7 Medium Fast\u200B\u200B",
      "\u200Bgrok-4.7-high-fast\u200C - \x1B[32mGrok 4.7 High Fast\x1B[0m\u200B\u200B",
      "grok-4.7-xhigh-fast - Grok 4.7 Extra High Fast\u200B\u200B",
      "grok-4.7-high-fast - Duplicate Ignored",
      "Tip: use --model <id> to select a model",
    ].join("\r\n");

    expect(sanitizeCursorCliText("\x1B[31mabc\x1B[0m\u200B\uFEFF")).toBe("abc");

    const models = parseCursorModels(raw);
    expect(models).toEqual([
      { id: "auto", label: "Auto (current, default)", backendId: "cursor-cli" },
      { id: "composer-2.5", label: "Composer 2.5", backendId: "cursor-cli" },
      { id: "grok-4.7-low-fast", label: "Grok 4.7 Low Fast", backendId: "cursor-cli" },
      { id: "grok-4.7-medium-fast", label: "Grok 4.7 Medium Fast", backendId: "cursor-cli" },
      { id: "grok-4.7-high-fast", label: "Grok 4.7 High Fast", backendId: "cursor-cli" },
      { id: "grok-4.7-xhigh-fast", label: "Grok 4.7 Extra High Fast", backendId: "cursor-cli" },
    ]);
  });
});
