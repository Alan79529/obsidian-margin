import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  OpenAICompatibleBackend,
  type OpenAICompatibleBackendConfig,
} from "../src/backends/openai/OpenAICompatibleBackend";
import { mapEmbeddedStreamError, mapFetchError, mapHttpStatusError } from "../src/backends/openai/errors";
import { maskApiKey, redactHeaders, redactSecrets } from "../src/backends/openai/redaction";
import { buildUserPromptMessage, getLearningMode } from "../src/core/modes";
import type { TutorErrorCode, TutorRequest, TutorRunHandle, TutorStreamEvent } from "../src/core/types";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const chatFixture = readFileSync(path.join(testsDir, "fixtures", "deepseek-chat.sse"), "utf8");
const reasonerFixture = readFileSync(path.join(testsDir, "fixtures", "deepseek-reasoner.sse"), "utf8");

const plantedKey = "sk-" + "testkey1234567890abcdef";
const plantedBearer = "Bea" + "rer " + "tok_" + "x".repeat(24);
const plantedAuthHeader = "Authorization: " + plantedBearer;
const plantedAuthJson = `"authorization": "${plantedBearer}"`;
const plantedHttpProxy = "http://user:pass@127.0.0.1:7897";
const plantedSocksProxy = "socks5://user:pass@127.0.0.1:1080";
const proxyPassword = "pass";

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

function createRequest(overrides: Partial<TutorRequest> = {}): TutorRequest {
  return {
    runId: "run-openai-001",
    notePath: "CS/Concurrency.md",
    noteBody: "A mutex guard returns early when the lock is not held.",
    selection: "if (!lock.held) return;",
    mode: "plain",
    userPrompt: "Explain this excerpt.",
    modelId: "deepseek-chat",
    ...overrides,
  };
}

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
    return found?.[1];
  }
  const record = headers as Record<string, string>;
  const key = Object.keys(record).find((entry) => entry.toLowerCase() === name.toLowerCase());
  return key ? record[key] : undefined;
}

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(plantedKey);
  expect(text).not.toContain(plantedBearer);
  expect(text).not.toContain("tok_" + "x".repeat(24));
  expect(text).not.toContain(proxyPassword);
}

async function collectEvents(handle: TutorRunHandle): Promise<TutorStreamEvent[]> {
  const events: TutorStreamEvent[] = [];
  for await (const event of handle.events) {
    events.push(event);
  }
  return events;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function splitUtf8AroundChineseChar(text: string, marker: string): Uint8Array[] {
  const bytes = encodeUtf8(text);
  const markerBytes = encodeUtf8(marker);
  let index = -1;
  outer: for (let i = 0; i <= bytes.length - markerBytes.length; i += 1) {
    for (let j = 0; j < markerBytes.length; j += 1) {
      if (bytes[i + j] !== markerBytes[j]) {
        continue outer;
      }
    }
    index = i;
    break;
  }
  if (index < 0 || markerBytes.length < 3) {
    throw new Error(`Could not find a 3-byte UTF-8 marker in fixture: ${marker}`);
  }
  return [bytes.slice(0, index + 1), bytes.slice(index + 1, index + 2), bytes.slice(index + 2)];
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function sseResponse(body: ReadableStream<Uint8Array> | null, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function createBackend(
  config: OpenAICompatibleBackendConfig,
  fetchImpl: typeof fetch,
  onDebug?: (info: string) => void,
): OpenAICompatibleBackend {
  return new OpenAICompatibleBackend(config, { fetchImpl, onDebug });
}

describe("OpenAICompatibleBackend preset, config, and request shaping", () => {
  it("uses the DeepSeek preset, lists default models, and POSTs a streaming chat completion", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(chatFixture)])));
    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);

    expect(backend.id).toBe("openai-compatible");
    expect(backend.capabilities).toEqual({
      streaming: true,
      reasoning: true,
      sessionResume: false,
      modelDiscovery: false,
      localProcess: false,
      addDir: false,
    });

    const models = await backend.listModels();
    expect(models.map((model) => model.id)).toEqual(["deepseek-chat", "deepseek-reasoner"]);
    expect(models.every((model) => model.backendId === "openai-compatible")).toBe(true);

    const handle = await backend.start(createRequest());
    const events = await collectEvents(handle);
    expect(events).toEqual(chatExpectedEvents);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(init?.method).toBe("POST");
    expect(headerValue(init?.headers, "Accept")).toBe("text/event-stream");
    expect(headerValue(init?.headers, "Authorization")).toBe("Bea" + "rer " + plantedKey);

    const body = JSON.parse(String(init?.body)) as { stream?: boolean; model?: string };
    expect(body.stream).toBe(true);
    expect(body.model).toBe("deepseek-chat");
  });

  it("normalizes a custom baseUrl with trailing slashes and does not introduce a double slash", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(chatFixture)])));
    const backend = createBackend(
      { apiKey: plantedKey, baseUrl: "https://proxy.example.com/v1///" },
      fetchImpl,
    );

    await collectEvents(await backend.start(createRequest()));
    expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://proxy.example.com/v1/chat/completions");
  });

  it("normalizes custom models, dropping empties and duplicates", async () => {
    const backend = createBackend(
      {
        apiKey: plantedKey,
        models: ["alpha", { id: "beta", label: "Beta Model" }, "alpha", "  ", { id: "  " }, { id: "gamma" }],
      },
      vi.fn<typeof fetch>(),
    );

    await expect(backend.listModels()).resolves.toEqual([
      { id: "alpha", label: "alpha", backendId: "openai-compatible" },
      { id: "beta", label: "Beta Model", backendId: "openai-compatible" },
      { id: "gamma", label: "gamma", backendId: "openai-compatible" },
    ]);
  });

  it("rejects invalid baseUrl values with a protocol error and never calls fetch", async () => {
    const invalidUrls = [
      "ftp://files.example.com/v1",
      "javascript:alert(1)",
      "not-a-url",
      "https://u:p@host/v1",
      "https://proxy.example.com/v1?x=1",
    ];

    for (const baseUrl of invalidUrls) {
      const fetchImpl = vi.fn<typeof fetch>();
      const backend = createBackend({ apiKey: plantedKey, baseUrl }, fetchImpl);
      const events = await collectEvents(await backend.start(createRequest()));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", code: "protocol" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("emits a friendly auth error when the API key is missing and never calls fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const backend = createBackend({ apiKey: "   " }, fetchImpl);
    const events = await collectEvents(await backend.start(createRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "auth" });
    if (events[0]?.type === "error") {
      expect(events[0].message.toLowerCase()).toContain("api key");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the learning-mode system prompt, history turns, and current user message in order", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(chatFixture)])));
    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);
    const request = createRequest({
      mode: "socratic",
      history: [
        { role: "user", content: "What is a guard?" },
        { role: "assistant", content: "A guard is an early-return check." },
      ],
    });

    await collectEvents(await backend.start(request));
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };

    expect(body.messages).toHaveLength(4);
    expect(body.messages[0]).toEqual({
      role: "system",
      content: getLearningMode("socratic").systemPrompt,
    });
    expect(body.messages[1]).toEqual({ role: "user", content: "What is a guard?" });
    expect(body.messages[2]).toEqual({
      role: "assistant",
      content: "A guard is an early-return check.",
    });
    expect(body.messages[3]).toEqual({
      role: "user",
      content: buildUserPromptMessage(request),
    });
    expect(body.messages[3]?.content).toContain(request.notePath);
    expect(body.messages[3]?.content).toContain(request.selection ?? "");
    expect(body.messages[3]?.content).toContain(request.noteBody);
    expect(body.messages[3]?.content).toContain(request.userPrompt);
  });
});

describe("OpenAICompatibleBackend streaming, cancel, and timeout", () => {
  it("streams chat and reasoner fixtures across split UTF-8 Chinese bytes", async () => {
    const chatChunks = splitUtf8AroundChineseChar(chatFixture, "这");
    const reasonerChunks = splitUtf8AroundChineseChar(reasonerFixture, "先");

    const chatBackend = createBackend(
      { apiKey: plantedKey },
      vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks(chatChunks))),
    );
    await expect(collectEvents(await chatBackend.start(createRequest()))).resolves.toEqual(chatExpectedEvents);

    const reasonerBackend = createBackend(
      { apiKey: plantedKey },
      vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks(reasonerChunks))),
    );
    await expect(
      collectEvents(await reasonerBackend.start(createRequest({ modelId: "deepseek-reasoner" }))),
    ).resolves.toEqual(reasonerExpectedEvents);
  });

  it("emits done on clean EOF even when the stream omits [DONE]", async () => {
    const withoutDone = chatFixture.replace(/data: \[DONE\]\s*$/u, "");
    const backend = createBackend(
      { apiKey: plantedKey },
      vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(withoutDone)]))),
    );
    const events = await collectEvents(await backend.start(createRequest()));
    expect(events.at(-1)).toEqual({ type: "done" });
    expect(events.filter((event) => event.type === "text-delta")).toEqual(
      chatExpectedEvents.filter((event) => event.type === "text-delta"),
    );
  });

  it("aborts a pending fetch before headers arrive and emits no late tokens", async () => {
    let capturedSignal: AbortSignal | undefined;
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        capturedSignal = init?.signal ?? undefined;
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });

    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);
    const handle = await backend.start(createRequest());
    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    await handle.abort();

    const events = await collectEvents(handle);
    expect(capturedSignal?.aborted).toBe(true);
    expect(events).toEqual([]);
  });

  it("aborts mid-stream, cancels the reader, and drops late chunks", async () => {
    let capturedSignal: AbortSignal | undefined;
    let cancelCount = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const firstEvent = 'data: {"choices":[{"delta":{"content":"first"}}]}\n\n';
    const lateEvent = 'data: {"choices":[{"delta":{"content":"late"}}]}\n\n';

    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(encodeUtf8(firstEvent));
        },
        cancel() {
          cancelCount += 1;
        },
      });
      return sseResponse(body);
    };

    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);
    const handle = await backend.start(createRequest());
    const events: TutorStreamEvent[] = [];

    for await (const event of handle.events) {
      events.push(event);
      if (event.type === "text-delta") {
        await handle.abort();
        try {
          streamController?.enqueue(encodeUtf8(lateEvent));
        } catch {
          // Stream may already be cancelled.
        }
      }
    }

    expect(capturedSignal?.aborted).toBe(true);
    expect(cancelCount).toBeGreaterThan(0);
    expect(events).toEqual([{ type: "text-delta", text: "first" }]);
    expect(events.some((event) => event.type === "text-delta" && event.text === "late")).toBe(false);
  });

  it("drops a queued-but-unconsumed second token when abort() runs before the consumer reads it", async () => {
    let reads = 0;
    const firstEvent = 'data: {"choices":[{"delta":{"content":"first"}}]}\n\n';
    const secondEvent = 'data: {"choices":[{"delta":{"content":"second"}}]}\n\n';
    const chunks = [encodeUtf8(firstEvent), encodeUtf8(secondEvent)];

    const fetchImpl: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads < chunks.length) {
            controller.enqueue(chunks[reads]);
            reads += 1;
          }
        },
      });
      return sseResponse(body);
    };

    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);
    const handle = await backend.start(createRequest());
    const iterator = handle.events[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first).toEqual({ value: { type: "text-delta", text: "first" }, done: false });

    await vi.waitFor(() => {
      expect(reads).toBe(2);
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    await handle.abort();

    const remaining: TutorStreamEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
      remaining.push(next.value);
    }

    expect(remaining.filter((event) => event.type === "text-delta")).toEqual([]);
  });

  it("drops remaining queued tokens when abort() runs after the queue already closed on [DONE]", async () => {
    const payload =
      'data: {"choices":[{"delta":{"content":"first"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"second"}}]}\n\n' +
      "data: [DONE]\n\n";

    const backend = createBackend(
      { apiKey: plantedKey },
      vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(payload)]))),
    );
    const handle = await backend.start(createRequest());
    const iterator = handle.events[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first).toEqual({ value: { type: "text-delta", text: "first" }, done: false });

    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await handle.abort();

    const remaining: TutorStreamEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
      remaining.push(next.value);
    }

    expect(remaining).toEqual([]);
  });

  it("treats abort after done as a safe no-op that emits no extra events", async () => {
    const backend = createBackend(
      { apiKey: plantedKey },
      vi.fn<typeof fetch>(async () => sseResponse(streamFromChunks([encodeUtf8(chatFixture)]))),
    );
    const handle = await backend.start(createRequest());
    const events = await collectEvents(handle);
    expect(events.at(-1)).toEqual({ type: "done" });

    await expect(handle.abort()).resolves.toBeUndefined();
    expect(events).toEqual(chatExpectedEvents);
  });

  it("aborts and cleans up when the consumer breaks out of for-await", async () => {
    let capturedSignal: AbortSignal | undefined;
    let cancelCount = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encodeUtf8('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
        },
        cancel() {
          cancelCount += 1;
        },
      });
      return sseResponse(body);
    };

    const backend = createBackend({ apiKey: plantedKey }, fetchImpl);
    const handle = await backend.start(createRequest());
    for await (const event of handle.events) {
      if (event.type === "text-delta") {
        break;
      }
    }

    await vi.waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true);
      expect(cancelCount).toBeGreaterThan(0);
    });
  });

  it("maps a hung fetch to a timeout error when timeoutMs elapses", async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });

    const backend = createBackend({ apiKey: plantedKey, timeoutMs: 30 }, fetchImpl);
    const events = await collectEvents(await backend.start(createRequest()));
    expect(events).toEqual([
      expect.objectContaining({ type: "error", code: "timeout" }),
    ]);
  });

  it("times out while reading a hanging HTTP error body", async () => {
    const fetchImpl: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start() {
          // Hang until the timeout abort cancels the reader.
        },
        cancel() {
          // Best-effort cancel unblocks the hanging error-body read.
        },
      });
      return new Response(body, { status: 500 });
    };

    const backend = createBackend({ apiKey: plantedKey, timeoutMs: 30 }, fetchImpl);
    const events = await collectEvents(await backend.start(createRequest()));
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "timeout" })]);
  });

  it("clears the request timeout after headers arrive so a slow stream is not aborted", async () => {
    const fetchImpl: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await new Promise((resolve) => {
            setTimeout(resolve, 80);
          });
          controller.enqueue(encodeUtf8(chatFixture));
          controller.close();
        },
      });
      return sseResponse(body);
    };

    const backend = createBackend({ apiKey: plantedKey, timeoutMs: 30 }, fetchImpl);
    const events = await collectEvents(await backend.start(createRequest()));
    expect(events).toEqual(chatExpectedEvents);
  });
});

describe("OpenAICompatibleBackend HTTP and network error mapping", () => {
  it("maps HTTP statuses and fetch failures onto friendly TutorErrorCode values", async () => {
    const cases: Array<{
      name: string;
      fetchImpl: typeof fetch;
      code: TutorErrorCode;
    }> = [
      {
        name: "401",
        fetchImpl: async () => new Response("unauthorized", { status: 401 }),
        code: "auth",
      },
      {
        name: "402",
        fetchImpl: async () => new Response("payment required", { status: 402 }),
        code: "quota",
      },
      {
        name: "429",
        fetchImpl: async () => new Response("slow down", { status: 429 }),
        code: "rate-limit",
      },
      {
        name: "408",
        fetchImpl: async () => new Response("request timeout", { status: 408 }),
        code: "timeout",
      },
      {
        name: "504",
        fetchImpl: async () => new Response("gateway timeout", { status: 504 }),
        code: "timeout",
      },
      {
        name: "500",
        fetchImpl: async () => new Response("boom", { status: 500 }),
        code: "unknown",
      },
      {
        name: "fetch failed",
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
        code: "offline",
      },
      {
        name: "ENOTFOUND",
        fetchImpl: async () => {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND api.deepseek.com"), { code: "ENOTFOUND" });
        },
        code: "offline",
      },
      {
        name: "TimeoutError",
        fetchImpl: async () => {
          throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
        },
        code: "timeout",
      },
    ];

    for (const testCase of cases) {
      const backend = createBackend({ apiKey: plantedKey }, testCase.fetchImpl);
      const events = await collectEvents(await backend.start(createRequest()));
      expect(events, testCase.name).toHaveLength(1);
      expect(events[0], testCase.name).toMatchObject({ type: "error", code: testCase.code });
    }
  });

  it("maps the same statuses through errors.ts helpers", () => {
    expect(mapHttpStatusError(401).code).toBe("auth");
    expect(mapHttpStatusError(402).code).toBe("quota");
    expect(mapHttpStatusError(429).code).toBe("rate-limit");
    expect(mapHttpStatusError(408).code).toBe("timeout");
    expect(mapHttpStatusError(504).code).toBe("timeout");
    expect(mapHttpStatusError(500).code).toBe("unknown");
    expect(mapFetchError(new TypeError("fetch failed")).code).toBe("offline");
    expect(mapFetchError(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })).code).toBe(
      "offline",
    );
    expect(mapFetchError(Object.assign(new Error("timed out"), { name: "TimeoutError" })).code).toBe("timeout");
    expect(mapEmbeddedStreamError({ error: { code: "invalid_api_key", message: "nope" } }).code).toBe("auth");
  });

  it("maps space-separated embedded stream errors onto auth, quota, and rate-limit", () => {
    expect(mapEmbeddedStreamError({ error: { message: "Invalid API key" } }).code).toBe("auth");
    expect(mapEmbeddedStreamError({ error: { message: "Authentication error" } }).code).toBe("auth");
    expect(mapEmbeddedStreamError({ error: { message: "Insufficient Balance" } }).code).toBe("quota");
    expect(mapEmbeddedStreamError({ error: { message: "Insufficient quota" } }).code).toBe("quota");
    expect(mapEmbeddedStreamError({ error: { message: "Rate limit exceeded" } }).code).toBe("rate-limit");
    expect(mapEmbeddedStreamError({ error: { message: "Unauthorized" } }).code).toBe("auth");
    expect(mapEmbeddedStreamError({ error: { message: "Rate limited" } }).code).toBe("rate-limit");
    expect(mapEmbeddedStreamError({ error: { message: "Quota exceeded" } }).code).toBe("quota");
  });
});

describe("OpenAICompatibleBackend secret redaction and masking", () => {
  it("never leaks planted keys, bearer tokens, authorization values, or proxy passwords", async () => {
    const debugLines: string[] = [];
    const leakyDetail = [
      plantedKey,
      plantedBearer,
      plantedAuthHeader,
      plantedAuthJson,
      plantedHttpProxy,
      plantedSocksProxy,
    ].join(" ");

    const unauthorized = createBackend(
      { apiKey: plantedKey },
      async () =>
        new Response(JSON.stringify({ error: { message: `rejected ${leakyDetail}` } }), { status: 401 }),
      (info) => {
        debugLines.push(info);
      },
    );
    const unauthorizedEvents = await collectEvents(await unauthorized.start(createRequest()));
    expect(unauthorizedEvents[0]).toMatchObject({ type: "error", code: "auth" });
    if (unauthorizedEvents[0]?.type === "error") {
      assertNoSecrets(unauthorizedEvents[0].message);
    }

    const embedded = createBackend(
      { apiKey: plantedKey },
      async () =>
        sseResponse(
          streamFromChunks([
            encodeUtf8(
              `data: ${JSON.stringify({
                error: { message: `stream failed ${leakyDetail}`, code: "invalid_api_key" },
              })}\n\n`,
            ),
          ]),
        ),
      (info) => {
        debugLines.push(info);
      },
    );
    const embeddedEvents = await collectEvents(await embedded.start(createRequest()));
    expect(embeddedEvents[0]).toMatchObject({ type: "error", code: "auth" });
    if (embeddedEvents[0]?.type === "error") {
      assertNoSecrets(embeddedEvents[0].message);
    }

    const fetchFailed = createBackend(
      { apiKey: plantedKey },
      async () => {
        throw Object.assign(new Error(`provider exploded ${leakyDetail}`), { name: "Error" });
      },
      (info) => {
        debugLines.push(info);
      },
    );
    const fetchEvents = await collectEvents(await fetchFailed.start(createRequest()));
    expect(fetchEvents[0]?.type).toBe("error");
    if (fetchEvents[0]?.type === "error") {
      assertNoSecrets(fetchEvents[0].message);
    }

    const redacted = redactSecrets(leakyDetail, [plantedKey, plantedBearer]);
    assertNoSecrets(redacted);

    expect(redactSecrets(plantedAuthJson)).toBe('"authorization": "[REDACTED]"');
    expect(redactSecrets(plantedHttpProxy)).toBe("http://[REDACTED]@127.0.0.1:7897");
    expect(redactSecrets(plantedSocksProxy)).toBe("socks5://[REDACTED]@127.0.0.1:1080");

    const customSecret = "custom_provider_secret_987654321";
    const truncated401 = mapHttpStatusError(401, `${"x".repeat(235)} ${customSecret}`, {
      extraSecrets: [customSecret],
    });
    expect(truncated401.message).not.toContain("custom_provider");
    expect(truncated401.message).not.toContain(customSecret);
    expect(truncated401.message).not.toContain("cust");

    const headers = redactHeaders(
      {
        Authorization: plantedBearer,
        "Proxy-Authorization": plantedBearer,
        "X-Api-Key": plantedKey,
        Accept: "text/event-stream",
      },
      [plantedKey, plantedBearer],
    );
    assertNoSecrets(JSON.stringify(headers));
    expect(headers.Accept).toBe("text/event-stream");

    for (const line of debugLines) {
      assertNoSecrets(line);
    }
  });

  it("masks API keys without echoing any substring and returns empty for blank input", () => {
    const masked = maskApiKey(plantedKey);
    expect(masked).toBe("••••••••");
    for (let start = 0; start < plantedKey.length; start += 1) {
      for (let end = start + 1; end <= plantedKey.length; end += 1) {
        expect(masked.includes(plantedKey.slice(start, end))).toBe(false);
      }
    }
    expect(maskApiKey("")).toBe("");
    expect(maskApiKey("   ")).toBe("");
  });

  it("redacts a custom secret that straddles the 8192-char HTTP error-body boundary", async () => {
    const customSecret = "custom_provider_secret_987654321";
    const bodyText = `${"x".repeat(8188)} ${customSecret} tail`;
    const backend = createBackend(
      { apiKey: plantedKey, extraSecrets: () => [customSecret] },
      async () =>
        new Response(streamFromChunks([encodeUtf8(bodyText)]), {
          status: 401,
          headers: { "Content-Type": "text/plain" },
        }),
    );

    const events = await collectEvents(await backend.start(createRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "auth" });
    if (events[0]?.type === "error") {
      expect(events[0].message).not.toContain(customSecret);
      expect(events[0].message).not.toContain("cust");
    }
  });
});
