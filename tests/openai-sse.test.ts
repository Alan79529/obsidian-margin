import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OpenAISseParser } from "../src/backends/openai/sseParser";
import type { TutorErrorCode, TutorStreamEvent } from "../src/core/types";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const chatFixturePath = path.join(testsDir, "fixtures", "deepseek-chat.sse");
const reasonerFixturePath = path.join(testsDir, "fixtures", "deepseek-reasoner.sse");

const plantedKey = "sk-" + "testkey1234567890abcdef";
const plantedBearer = "Bea" + "rer " + "tok_" + "x".repeat(24);

const chatExpectedEvents: TutorStreamEvent[] = [
  { type: "text-delta", text: "这段笔记" },
  { type: "text-delta", text: "在讲 **页边伴读**。" },
  { type: "text-delta", text: "\n\n```ts\n" },
  { type: "text-delta", text: "if (!guard) return;\n" },
  { type: "text-delta", text: "```\n" },
  { type: "text-delta", text: "守卫会提前返回。" },
  { type: "done" },
];

const reasonerExpectedEvents: TutorStreamEvent[] = [
  { type: "reasoning-delta", text: "先看守卫条件" },
  { type: "reasoning-delta", text: "：`if (!guard) return;`" },
  { type: "reasoning-delta", text: " 若删掉它，后续会空指针。" },
  { type: "text-delta", text: "删掉守卫后，" },
  { type: "text-delta", text: "空的 `guard` 会被继续解引用。" },
  { type: "done" },
];

function readFixture(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

function replay(
  raw: string,
  chunkSize?: number,
  parser = new OpenAISseParser(),
): { events: TutorStreamEvent[]; parser: OpenAISseParser } {
  const events: TutorStreamEvent[] = [];
  if (chunkSize === undefined) {
    events.push(...parser.feed(raw));
  } else {
    for (let offset = 0; offset < raw.length; offset += chunkSize) {
      events.push(...parser.feed(raw.slice(offset, offset + chunkSize)));
    }
  }
  events.push(...parser.flush());
  return { events, parser };
}

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(plantedKey);
  expect(text).not.toContain(plantedBearer);
  expect(text).not.toContain("tok_" + "x".repeat(24));
}

describe("OpenAISseParser deepseek-chat Replay Fixture", () => {
  it("maps a single-shot feed to the expected text-delta sequence and done state", () => {
    const raw = readFixture(chatFixturePath);
    const { events, parser } = replay(raw);

    expect(events).toEqual(chatExpectedEvents);
    expect(parser.getState()).toBe("done");
  });

  it("produces the exact same events when fed byte-by-byte", () => {
    const raw = readFixture(chatFixturePath);
    const single = replay(raw);
    const byChar = replay(raw, 1);

    expect(byChar.events).toEqual(single.events);
    expect(byChar.events).toEqual(chatExpectedEvents);
    expect(byChar.parser.getState()).toBe("done");
  });

  it("produces identical events for mid-line and multi-chunk splits", () => {
    const raw = readFixture(chatFixturePath);
    for (const chunkSize of [3, 7, 13]) {
      const { events, parser } = replay(raw, chunkSize);
      expect(events).toEqual(chatExpectedEvents);
      expect(parser.getState()).toBe("done");
    }
  });

  it("produces identical events for CRLF framing, including a split between CR and LF", () => {
    const crlf = readFixture(chatFixturePath).replace(/\r?\n/g, "\r\n");
    const splitAt = crlf.indexOf("\r\n");
    expect(splitAt).toBeGreaterThanOrEqual(0);

    const parser = new OpenAISseParser();
    const events = [
      ...parser.feed(crlf.slice(0, splitAt + 1)),
      ...parser.feed(crlf.slice(splitAt + 1)),
      ...parser.flush(),
    ];
    expect(events).toEqual(chatExpectedEvents);
    expect(parser.getState()).toBe("done");

    for (const chunkSize of [1, 3, 7, 13]) {
      const replayed = replay(crlf, chunkSize);
      expect(replayed.events).toEqual(chatExpectedEvents);
      expect(replayed.parser.getState()).toBe("done");
    }
  });

  it("strips a UTF-8 BOM on the first chunk, including after an initial empty feed", () => {
    const raw = readFixture(chatFixturePath);
    const withBom = `\uFEFF${raw}`;

    const direct = replay(withBom);
    expect(direct.events).toEqual(chatExpectedEvents);
    expect(direct.parser.getState()).toBe("done");

    const parser = new OpenAISseParser();
    const events = [...parser.feed(""), ...parser.feed(withBom), ...parser.flush()];
    expect(events).toEqual(chatExpectedEvents);
    expect(parser.getState()).toBe("done");
  });
});

describe("OpenAISseParser deepseek-reasoner Replay Fixture", () => {
  it("emits reasoning-delta events before text-delta events and then done", () => {
    const { events, parser } = replay(readFixture(reasonerFixturePath));
    expect(events).toEqual(reasonerExpectedEvents);
    expect(parser.getState()).toBe("done");

    const firstText = events.findIndex((event) => event.type === "text-delta");
    const lastReasoning = events.map((event) => event.type).lastIndexOf("reasoning-delta");
    expect(lastReasoning).toBeGreaterThanOrEqual(0);
    expect(firstText).toBeGreaterThan(lastReasoning);
  });

  it("emits reasoning-delta before text-delta when one chunk contains both fields", () => {
    const parser = new OpenAISseParser();
    const payload = JSON.stringify({
      choices: [
        {
          index: 0,
          delta: { reasoning_content: "think first", content: "then speak" },
        },
      ],
    });
    const events = [...parser.feed(`data: ${payload}\n\n`), ...parser.flush()];
    expect(events).toEqual([
      { type: "reasoning-delta", text: "think first" },
      { type: "text-delta", text: "then speak" },
    ]);
  });

  it("matches single-shot replay when fed byte-by-byte", () => {
    const raw = readFixture(reasonerFixturePath);
    const single = replay(raw);
    const byChar = replay(raw, 1);
    expect(byChar.events).toEqual(single.events);
    expect(byChar.events).toEqual(reasonerExpectedEvents);
    expect(byChar.parser.getState()).toBe("done");
  });
});

describe("OpenAISseParser framing and protocol errors", () => {
  it("concatenates multi-line data fields until a blank line", () => {
    const parser = new OpenAISseParser();
    const raw = ['data: {"choices":[{"index":0,"delta":', 'data: {"content":"joined"}}]}', "", ""].join(
      "\n",
    );
    const events = [...parser.feed(raw), ...parser.flush()];
    expect(events).toEqual([{ type: "text-delta", text: "joined" }]);
  });

  it("ignores comment lines and flushes a trailing event when the final blank line is omitted", () => {
    const parser = new OpenAISseParser();
    const beforeFlush = parser.feed(': keep-alive\n: ping\ndata: {"choices":[{"delta":{"content":"tail"}}]}');
    expect(beforeFlush).toEqual([]);

    const afterFlush = parser.flush();
    expect(afterFlush).toEqual([{ type: "text-delta", text: "tail" }]);
  });

  it("maps malformed JSON to a protocol error, redacts a planted secret, and drops later chunks", () => {
    const parser = new OpenAISseParser({ extraSecrets: [plantedKey, plantedBearer] });
    const events = [
      ...parser.feed(`data: {not-json ${plantedKey} ${plantedBearer}}\n\n`),
      ...parser.feed('data: {"choices":[{"delta":{"content":"late"}}]}\n\n'),
      ...parser.flush(),
    ];

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "protocol" });
    if (events[0]?.type === "error") {
      expect(events[0].message.length).toBeGreaterThan(0);
      assertNoSecrets(events[0].message);
    }
    expect(parser.getState()).toBe("error");
  });

  it("maps embedded SSE error objects and event:error payloads onto TutorErrorCode values", () => {
    const cases: Array<{
      raw: string;
      code: TutorErrorCode;
    }> = [
      {
        raw: `data: ${JSON.stringify({
          error: {
            message: `invalid api key ${plantedKey} ${plantedBearer} Authorization: ${plantedBearer}`,
            code: "invalid_api_key",
            type: "authentication_error",
          },
        })}\n\n`,
        code: "auth",
      },
      {
        raw: `event: error\ndata: ${JSON.stringify({
          error: {
            message: `insufficient_quota ${plantedKey}`,
            code: "insufficient_quota",
            status: 402,
          },
        })}\n\n`,
        code: "quota",
      },
      {
        raw: `data: ${JSON.stringify({
          error: {
            message: `rate_limit_exceeded ${plantedBearer}`,
            code: "rate_limit_exceeded",
            status: 429,
          },
        })}\n\n`,
        code: "rate-limit",
      },
      {
        raw: `event: error\ndata: ${JSON.stringify({
          message: `upstream timeout ${plantedKey}`,
          status: 504,
        })}\n\n`,
        code: "timeout",
      },
      {
        raw: `data: ${JSON.stringify({
          error: { message: `bad stream payload ${plantedKey} Authorization: ${plantedBearer}` },
        })}\n\n`,
        code: "protocol",
      },
    ];

    for (const testCase of cases) {
      const parser = new OpenAISseParser({ extraSecrets: [plantedKey, plantedBearer] });
      const events = [...parser.feed(testCase.raw), ...parser.flush()];
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", code: testCase.code });
      if (events[0]?.type === "error") {
        assertNoSecrets(events[0].message);
      }
      expect(parser.getState()).toBe("error");
    }
  });

  it("redacts planted secrets from parser debug output", () => {
    const debugLines: string[] = [];
    const parser = new OpenAISseParser({
      extraSecrets: [plantedKey],
      onDebug: (info) => {
        debugLines.push(info);
      },
    });
    parser.feed(`x${plantedKey}: ignored\n\n`);
    parser.flush();
    expect(debugLines.length).toBeGreaterThan(0);
    for (const line of debugLines) {
      expect(line).not.toContain(plantedKey);
    }
  });
});

describe("OpenAISseParser cancel and terminal-state races", () => {
  it("stays cancelled when cancel() runs before the first chunk and emits no late events", () => {
    const parser = new OpenAISseParser();
    parser.cancel();
    expect(parser.getState()).toBe("cancelled");
    expect(parser.feed(readFixture(chatFixturePath))).toEqual([]);
    expect(parser.flush()).toEqual([]);
    expect(parser.getState()).toBe("cancelled");
  });

  it("drops late tokens when cancel() runs mid-stream", () => {
    const raw = readFixture(chatFixturePath);
    const parser = new OpenAISseParser();
    const first = parser.feed(raw.slice(0, 80));
    expect(first.some((event) => event.type === "text-delta" || event.type === "done")).toBe(false);

    parser.cancel();
    expect(parser.getState()).toBe("cancelled");
    expect(parser.feed(raw.slice(80))).toEqual([]);
    expect(parser.flush()).toEqual([]);
    expect(parser.getState()).toBe("cancelled");
  });

  it("keeps the done state after [DONE] and emits no late events", () => {
    const parser = new OpenAISseParser();
    const { events } = replay(readFixture(chatFixturePath), undefined, parser);
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(parser.getState()).toBe("done");

    parser.cancel();
    expect(["cancelled", "done"]).toContain(parser.getState());
    expect(parser.feed('data: {"choices":[{"delta":{"content":"late"}}]}\n\n')).toEqual([]);
    expect(parser.flush()).toEqual([]);
    expect(["cancelled", "done"]).toContain(parser.getState());
  });
});
