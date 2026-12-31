import { buildUserPromptMessage, getLearningMode } from "../../core/modes";
import type {
  BackendCapabilities,
  TutorBackend,
  TutorModel,
  TutorRequest,
  TutorRunHandle,
  TutorStreamEvent,
} from "../../core/types";
import { mapFetchError, mapHttpStatusError } from "./errors";
import { redactSecrets } from "./redaction";
import { OpenAISseParser } from "./sseParser";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const DEEPSEEK_DEFAULT_MODELS: readonly OpenAIModelOption[] = [
  { id: "deepseek-chat", label: "DeepSeek Chat" },
  { id: "deepseek-reasoner", label: "DeepSeek Reasoner" },
];
export const DEFAULT_OPENAI_TIMEOUT_MS = 60_000;

const MAX_ERROR_BODY_CHARS = 8192;
const DEFAULT_DISPLAY_NAME = "OpenAI-Compatible (DeepSeek)";

export interface OpenAIModelOption {
  id: string;
  label?: string;
}

export interface OpenAICompatibleBackendConfig {
  apiKey?: string | (() => string);
  baseUrl?: string;
  models?: readonly (string | OpenAIModelOption)[];
  timeoutMs?: number;
  extraSecrets?: () => readonly string[];
  displayName?: string;
}

export interface OpenAICompatibleBackendDeps {
  fetchImpl?: typeof fetch;
  onDebug?: (info: string) => void;
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private readonly onReturn: () => Promise<void>;

  constructor(onReturn: () => Promise<void>) {
    this.onReturn = onReturn;
  }

  push(item: T): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  close(discardQueued = false): void {
    if (discardQueued) {
      this.items.length = 0;
    }
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift() as T, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: async (): Promise<IteratorResult<T>> => {
        this.close();
        await this.onReturn();
        return { value: undefined as never, done: true };
      },
    };
  }
}

function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    handle.unref();
  }
}

function resolveApiKey(apiKey: string | (() => string) | undefined): string {
  if (typeof apiKey === "function") {
    return apiKey().trim();
  }
  return typeof apiKey === "string" ? apiKey.trim() : "";
}

function collectExtraSecrets(
  apiKey: string,
  extraSecrets: (() => readonly string[]) | undefined,
): string[] {
  const secrets: string[] = [];
  if (apiKey.length > 0) {
    secrets.push(apiKey);
  }
  for (const secret of extraSecrets?.() ?? []) {
    if (typeof secret === "string" && secret.length > 0) {
      secrets.push(secret);
    }
  }
  return secrets;
}

function normalizeModelOption(entry: string | OpenAIModelOption): OpenAIModelOption | undefined {
  if (typeof entry === "string") {
    const id = entry.trim();
    return id.length > 0 ? { id, label: id } : undefined;
  }
  const id = entry.id.trim();
  if (id.length === 0) {
    return undefined;
  }
  const label = entry.label?.trim();
  return { id, label: label && label.length > 0 ? label : id };
}

function errorBodyReadOverlap(extraSecrets?: readonly string[]): number {
  let maxSecretLength = 0;
  for (const secret of extraSecrets ?? []) {
    if (typeof secret === "string" && secret.length > maxSecretLength) {
      maxSecretLength = secret.length;
    }
  }
  return Math.max(512, maxSecretLength + 64);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    throw error;
  }
}

async function readBoundedBodyText(
  response: Response,
  maxChars: number,
  extraSecrets?: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const overlap = errorBodyReadOverlap(extraSecrets);
  const readLimit = maxChars + overlap;

  const redactThenBound = (text: string): string =>
    redactSecrets(text, extraSecrets).slice(0, maxChars);

  throwIfAborted(signal);

  if (!response.body) {
    const text = await response.text();
    throwIfAborted(signal);
    return redactThenBound(text.slice(0, readLimit));
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let output = "";

  const onAbort = (): void => {
    void reader.cancel().catch(() => {
      // Best-effort cancel when the request is aborted or times out.
    });
  };

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    throwIfAborted(signal);
    while (output.length < readLimit) {
      const { done, value } = await reader.read();
      if (done) {
        output += decoder.decode();
        break;
      }
      output += decoder.decode(value, { stream: true });
      if (output.length >= readLimit) {
        output = output.slice(0, readLimit);
        break;
      }
    }
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      await reader.cancel();
    } catch {
      // Best-effort cancel after a bounded error-body read.
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel.
    }
  }

  throwIfAborted(signal);
  return redactThenBound(output.slice(0, readLimit));
}

/**
 * Normalize an OpenAI-compatible base URL, defaulting to the DeepSeek preset.
 */
export function normalizeOpenAIBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim() ?? "";
  if (trimmed.length === 0) {
    return DEEPSEEK_BASE_URL;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenAI-compatible base URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("OpenAI-compatible base URL must use http or https.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("OpenAI-compatible base URL must not embed credentials.");
  }

  if (parsed.search || parsed.hash) {
    throw new Error("OpenAI-compatible base URL must not contain query parameters or fragments.");
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Build chat-completions messages from the learning mode, history, and current note.
 */
export function buildOpenAIChatMessages(
  request: TutorRequest,
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: getLearningMode(request.mode).systemPrompt },
  ];

  if (request.history) {
    for (const turn of request.history) {
      messages.push({ role: turn.role, content: turn.content });
    }
  }

  messages.push({ role: "user", content: buildUserPromptMessage(request) });
  return messages;
}

/**
 * OpenAI-compatible HTTP backend implementing the vendor-neutral `TutorBackend` contract.
 */
export class OpenAICompatibleBackend implements TutorBackend {
  readonly id = "openai-compatible";
  readonly displayName: string;
  readonly capabilities: BackendCapabilities = {
    streaming: true,
    reasoning: true,
    sessionResume: false,
    modelDiscovery: false,
    localProcess: false,
    addDir: false,
  };

  private readonly config: OpenAICompatibleBackendConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly onDebug: ((info: string) => void) | undefined;

  constructor(config: OpenAICompatibleBackendConfig = {}, deps: OpenAICompatibleBackendDeps = {}) {
    this.config = config;
    this.displayName = config.displayName?.trim() || DEFAULT_DISPLAY_NAME;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.onDebug = deps.onDebug;
  }

  async listModels(): Promise<TutorModel[]> {
    const source =
      this.config.models && this.config.models.length > 0
        ? this.config.models
        : DEEPSEEK_DEFAULT_MODELS;
    const seen = new Set<string>();
    const models: TutorModel[] = [];

    for (const entry of source) {
      const normalized = normalizeModelOption(entry);
      if (!normalized || seen.has(normalized.id)) {
        continue;
      }
      seen.add(normalized.id);
      models.push({
        id: normalized.id,
        label: normalized.label ?? normalized.id,
        backendId: this.id,
      });
    }

    if (models.length === 0) {
      return DEEPSEEK_DEFAULT_MODELS.map((model) => ({
        id: model.id,
        label: model.label ?? model.id,
        backendId: this.id,
      }));
    }

    return models;
  }

  async start(request: TutorRequest): Promise<TutorRunHandle> {
    const apiKey = resolveApiKey(this.config.apiKey);
    const extraSecrets = collectExtraSecrets(apiKey, this.config.extraSecrets);
    const timeoutMs =
      typeof this.config.timeoutMs === "number" && this.config.timeoutMs > 0
        ? this.config.timeoutMs
        : DEFAULT_OPENAI_TIMEOUT_MS;

    let aborted = false;
    let terminated = false;
    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let abortPromise: Promise<void> | undefined;
    const controller = new AbortController();
    const parser = new OpenAISseParser({
      extraSecrets,
      onDebug: this.onDebug,
    });

    const clearRequestTimeout = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };

    const emitEvent = (event: TutorStreamEvent): void => {
      if (aborted || terminated) {
        return;
      }
      queue.push(event);
      if (event.type === "done" || event.type === "error") {
        terminated = true;
        queue.close();
      }
    };

    const abortRun = (): Promise<void> => {
      if (abortPromise) {
        return abortPromise;
      }
      aborted = true;
      terminated = true;
      parser.cancel();
      clearRequestTimeout();
      queue.close(true);
      try {
        controller.abort();
      } catch {
        // AbortController.abort is idempotent; ignore unexpected failures.
      }
      const reader = activeReader;
      abortPromise = reader
        ? reader.cancel().catch(() => {
            // Best-effort stream cancel.
          })
        : Promise.resolve();
      return abortPromise;
    };

    const queue = new AsyncEventQueue<TutorStreamEvent>(() => abortRun());

    const debug = (info: string): void => {
      this.onDebug?.(redactSecrets(info, extraSecrets));
    };

    const runExecution = async (): Promise<void> => {
      try {
        if (!apiKey) {
          emitEvent({
            type: "error",
            code: "auth",
            message: redactSecrets(
              "Authentication failed: API key is missing or rejected. Check your API key in Lectio Settings.",
              extraSecrets,
            ),
          });
          return;
        }

        let normalizedBaseUrl: string;
        try {
          normalizedBaseUrl = normalizeOpenAIBaseUrl(this.config.baseUrl);
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error);
          emitEvent({
            type: "error",
            code: "protocol",
            message: redactSecrets(raw, extraSecrets),
          });
          return;
        }

        if (aborted || terminated) {
          return;
        }

        const resolvedModel =
          request.modelId.trim() || (await this.listModels())[0]?.id || DEEPSEEK_DEFAULT_MODELS[0].id;

        if (aborted || terminated) {
          return;
        }

        timeoutHandle = setTimeout(() => {
          if (aborted || terminated) {
            return;
          }
          timedOut = true;
          try {
            controller.abort();
          } catch {
            // Ignore abort failures on timeout.
          }
        }, timeoutMs);
        unrefTimer(timeoutHandle);

        let response: Response;
        try {
          response = await this.fetchImpl(`${normalizedBaseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: resolvedModel,
              messages: buildOpenAIChatMessages(request),
              stream: true,
            }),
            signal: controller.signal,
          });
        } catch (error) {
          clearRequestTimeout();
          if (aborted) {
            return;
          }
          const mapped = mapFetchError(error, {
            isAbortedByUser: aborted,
            isTimedOut: timedOut,
            extraSecrets,
          });
          emitEvent({ type: "error", code: mapped.code, message: mapped.message });
          return;
        }

        if (aborted) {
          clearRequestTimeout();
          await response.body?.cancel().catch(() => {
            // Best-effort body cancel on race with abort().
          });
          return;
        }

        if (timedOut) {
          clearRequestTimeout();
          await response.body?.cancel().catch(() => {
            // Best-effort body cancel on race with timeout.
          });
          emitEvent({
            type: "error",
            code: "timeout",
            message: redactSecrets("The request timed out. Please retry.", extraSecrets),
          });
          return;
        }

        if (!response.ok) {
          let bodyText = "";
          try {
            bodyText = await readBoundedBodyText(
              response,
              MAX_ERROR_BODY_CHARS,
              extraSecrets,
              controller.signal,
            );
          } catch (error) {
            clearRequestTimeout();
            if (aborted) {
              return;
            }
            debug("error-body-read-failed");
            const mapped = mapFetchError(error, {
              isAbortedByUser: aborted,
              isTimedOut: timedOut,
              extraSecrets,
            });
            emitEvent({ type: "error", code: mapped.code, message: mapped.message });
            return;
          }
          clearRequestTimeout();
          if (aborted) {
            return;
          }
          if (timedOut) {
            emitEvent({
              type: "error",
              code: "timeout",
              message: redactSecrets("The request timed out. Please retry.", extraSecrets),
            });
            return;
          }
          const mapped = mapHttpStatusError(response.status, bodyText, { extraSecrets });
          emitEvent({ type: "error", code: mapped.code, message: mapped.message });
          return;
        }

        clearRequestTimeout();

        if (!response.body) {
          emitEvent({
            type: "error",
            code: "protocol",
            message: redactSecrets("Streaming response body is missing.", extraSecrets),
          });
          return;
        }

        const reader = response.body.getReader();
        activeReader = reader;
        const decoder = new TextDecoder("utf-8");
        let reachedEof = false;

        try {
          while (!aborted && !terminated) {
            const { done, value } = await reader.read();
            if (aborted || terminated) {
              break;
            }
            if (done) {
              reachedEof = true;
              break;
            }
            const text = decoder.decode(value, { stream: true });
            if (text.length > 0) {
              for (const event of parser.feed(text)) {
                emitEvent(event);
              }
            }
          }

          if (!aborted && !terminated) {
            const tail = decoder.decode();
            if (tail.length > 0) {
              for (const event of parser.feed(tail)) {
                emitEvent(event);
              }
            }
          }

          if (!aborted && !terminated) {
            for (const event of parser.flush()) {
              emitEvent(event);
            }
          }

          if (!aborted && !terminated && parser.getState() === "active") {
            emitEvent({ type: "done" });
          }
        } catch (error) {
          if (!aborted && !terminated) {
            const mapped = mapFetchError(error, {
              isAbortedByUser: aborted,
              isTimedOut: timedOut,
              extraSecrets,
            });
            emitEvent({ type: "error", code: mapped.code, message: mapped.message });
          }
        } finally {
          if (!reachedEof) {
            await reader.cancel().catch(() => {
              // Best-effort cancel when terminating before EOF.
            });
          }
          try {
            reader.releaseLock();
          } catch {
            // Reader may already be cancelled.
          }
          activeReader = undefined;
        }
      } catch (error) {
        if (!aborted && !terminated) {
          const mapped = mapFetchError(error, {
            isAbortedByUser: aborted,
            isTimedOut: timedOut,
            extraSecrets,
          });
          emitEvent({ type: "error", code: mapped.code, message: mapped.message });
        }
      } finally {
        clearRequestTimeout();
        queue.close();
      }
    };

    void runExecution();

    return {
      runId: request.runId,
      events: queue,
      abort: abortRun,
    };
  }
}
