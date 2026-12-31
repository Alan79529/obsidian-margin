import { redactSecrets } from "../../core/redaction";
import type { TutorErrorCode, TutorStreamEvent } from "../../core/types";

export type CursorNdjsonParserState = "active" | "done" | "error" | "cancelled";

export interface CursorNdjsonParserOptions {
  extraSecrets?: readonly string[];
  onDebug?: (typeName: string) => void;
}

interface ContentBlock {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function extractErrorMessage(obj: Record<string, unknown>): string {
  const direct = asString(obj.message);
  if (direct && direct.length > 0) {
    return direct;
  }

  if (typeof obj.error === "string" && obj.error.length > 0) {
    return obj.error;
  }

  const nestedError = asRecord(obj.error);
  const nestedMessage = nestedError ? asString(nestedError.message) : undefined;
  if (nestedMessage && nestedMessage.length > 0) {
    return nestedMessage;
  }

  const result = asString(obj.result);
  if (result && result.length > 0) {
    return result;
  }

  return "Cursor CLI stream error";
}

function contentBlocks(message: unknown): ContentBlock[] {
  const record = asRecord(message);
  if (!record || !Array.isArray(record.content)) {
    return [];
  }
  return record.content.filter((block): block is ContentBlock => asRecord(block) !== null);
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => asString(block.text) ?? "")
    .join("");
}

function extractReasoningFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "thinking" || block.type === "reasoning")
    .map((block) => asString(block.text) ?? asString(block.thinking) ?? "")
    .join("");
}

/**
 * Map a Cursor CLI error message onto a TutorErrorCode.
 */
export function mapCursorErrorCode(message: string): TutorErrorCode {
  const normalized = message.toLowerCase();

  if (
    normalized.includes("auth") ||
    normalized.includes("login") ||
    normalized.includes("unauthorized") ||
    normalized.includes("unauthenticated") ||
    normalized.includes("not logged")
  ) {
    return "auth";
  }
  if (/\b(quota|billing|credit|payment)\b/.test(normalized) || /\b402\b/.test(normalized)) {
    return "quota";
  }
  if (normalized.includes("rate limit") || normalized.includes("rate-limit") || /\b429\b/.test(normalized)) {
    return "rate-limit";
  }
  if (normalized.includes("timeout") || normalized.includes("timed out")) {
    return "timeout";
  }
  if (
    normalized.includes("network") ||
    normalized.includes("offline") ||
    normalized.includes("econnrefused") ||
    normalized.includes("enotfound") ||
    normalized.includes("econnreset")
  ) {
    return "offline";
  }
  return "protocol";
}

/**
 * Pure incremental parser for Cursor CLI `stream-json` NDJSON output.
 */
export class CursorNdjsonParser {
  private state: CursorNdjsonParserState = "active";
  private buffer = "";
  private sessionId: string | undefined;
  private emittedAnyText = false;
  private emittedTurnText = "";
  private hasPartialInTurn = false;
  private emittedTurnReasoning = "";
  private hasPartialReasoningInTurn = false;
  private readonly extraSecrets: readonly string[] | undefined;
  private readonly onDebug: ((typeName: string) => void) | undefined;

  constructor(options: CursorNdjsonParserOptions = {}) {
    this.extraSecrets = options.extraSecrets;
    this.onDebug = options.onDebug;
  }

  getState(): CursorNdjsonParserState {
    return this.state;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  cancel(): void {
    if (this.state === "active") {
      this.state = "cancelled";
      this.buffer = "";
    }
  }

  feed(chunk: string): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    this.buffer += chunk;
    const parts = this.buffer.split("\n");
    this.buffer = parts.pop() ?? "";

    const events: TutorStreamEvent[] = [];
    for (const part of parts) {
      const line = part.endsWith("\r") ? part.slice(0, -1) : part;
      events.push(...this.processLine(line));
      if (this.state !== "active") {
        this.buffer = "";
        break;
      }
    }
    return events;
  }

  flush(): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    const trailing = this.buffer;
    this.buffer = "";
    if (trailing.length === 0) {
      return [];
    }
    const line = trailing.endsWith("\r") ? trailing.slice(0, -1) : trailing;
    return this.processLine(line);
  }

  private processLine(line: string): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return [];
    }

    if (!trimmed.startsWith("{")) {
      this.debug("non-json");
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return this.failProtocol("Invalid JSON line from Cursor CLI stream");
    }

    const obj = asRecord(parsed);
    if (!obj) {
      this.debug("non-object");
      return [];
    }

    this.captureSessionId(obj);
    const type = asString(obj.type) ?? "";

    switch (type) {
      case "system":
        return this.handleSystem(obj);
      case "user":
        return [];
      case "thinking":
        return this.handleThinking(obj);
      case "assistant":
        return this.handleAssistant(obj);
      case "result":
        return this.handleResult(obj);
      case "error":
        return this.handleError(obj);
      default:
        this.debug(type.length > 0 ? type : "unknown");
        return [];
    }
  }

  private handleSystem(obj: Record<string, unknown>): TutorStreamEvent[] {
    if (asString(obj.subtype) !== "init") {
      this.debug("system");
      return [];
    }

    const model = asString(obj.model)?.trim();
    const message = model && model.length > 0 ? `Connected (${model})` : "Session ready";
    return [{ type: "status", message }];
  }

  private handleThinking(obj: Record<string, unknown>): TutorStreamEvent[] {
    const subtype = asString(obj.subtype);
    if (subtype === "completed") {
      return [];
    }
    if (subtype !== "delta") {
      this.debug("thinking");
      return [];
    }

    const text = asString(obj.text) ?? "";
    if (text.length === 0) {
      return [];
    }

    this.hasPartialReasoningInTurn = true;
    this.emittedTurnReasoning += text;
    return [{ type: "reasoning-delta", text }];
  }

  private handleAssistant(obj: Record<string, unknown>): TutorStreamEvent[] {
    const blocks = contentBlocks(obj.message);
    const text = extractTextFromBlocks(blocks);
    const reasoning = extractReasoningFromBlocks(blocks);
    const isPartial = obj.timestamp_ms !== undefined && obj.model_call_id === undefined;
    const events: TutorStreamEvent[] = [];

    if (isPartial) {
      if (reasoning.length > 0) {
        this.hasPartialReasoningInTurn = true;
        this.emittedTurnReasoning += reasoning;
        events.push({ type: "reasoning-delta", text: reasoning });
      }
      if (text.length > 0) {
        this.hasPartialInTurn = true;
        this.emittedTurnText += text;
        this.emittedAnyText = true;
        events.push({ type: "text-delta", text });
      }
      return events;
    }

    events.push(...this.emitAssembledReasoning(reasoning));
    events.push(...this.emitAssembledText(text));
    this.resetTurn();
    return events;
  }

  private emitAssembledReasoning(fullText: string): TutorStreamEvent[] {
    if (fullText.length === 0) {
      return [];
    }
    if (this.hasPartialReasoningInTurn) {
      if (fullText.startsWith(this.emittedTurnReasoning) && fullText.length > this.emittedTurnReasoning.length) {
        return [{ type: "reasoning-delta", text: fullText.slice(this.emittedTurnReasoning.length) }];
      }
      return [];
    }
    return [{ type: "reasoning-delta", text: fullText }];
  }

  private emitAssembledText(fullText: string): TutorStreamEvent[] {
    if (this.hasPartialInTurn) {
      if (fullText.startsWith(this.emittedTurnText) && fullText.length > this.emittedTurnText.length) {
        const suffix = fullText.slice(this.emittedTurnText.length);
        this.emittedAnyText = true;
        return [{ type: "text-delta", text: suffix }];
      }
      return [];
    }
    if (fullText.length === 0) {
      return [];
    }
    this.emittedAnyText = true;
    return [{ type: "text-delta", text: fullText }];
  }

  private handleResult(obj: Record<string, unknown>): TutorStreamEvent[] {
    const isError = obj.is_error === true || asString(obj.subtype) === "error";
    if (isError) {
      return this.handleError(obj);
    }

    const events: TutorStreamEvent[] = [];
    const resultText = asString(obj.result);
    if (!this.emittedAnyText && resultText && resultText.length > 0) {
      this.emittedAnyText = true;
      events.push({ type: "text-delta", text: resultText });
    }

    const sessionId = asString(obj.session_id) ?? this.sessionId;
    events.push(sessionId ? { type: "done", sessionId } : { type: "done" });
    this.state = "done";
    this.buffer = "";
    return events;
  }

  private handleError(obj: Record<string, unknown>): TutorStreamEvent[] {
    const rawMessage = extractErrorMessage(obj);
    const message = redactSecrets(rawMessage, this.extraSecrets);
    this.state = "error";
    this.buffer = "";
    return [{ type: "error", code: mapCursorErrorCode(rawMessage), message }];
  }

  private failProtocol(message: string): TutorStreamEvent[] {
    this.state = "error";
    this.buffer = "";
    return [{ type: "error", code: "protocol", message: redactSecrets(message, this.extraSecrets) }];
  }

  private captureSessionId(obj: Record<string, unknown>): void {
    const sessionId = asString(obj.session_id);
    if (sessionId && sessionId.length > 0) {
      this.sessionId = sessionId;
    }
  }

  private resetTurn(): void {
    this.emittedTurnText = "";
    this.hasPartialInTurn = false;
    this.emittedTurnReasoning = "";
    this.hasPartialReasoningInTurn = false;
  }

  private debug(typeName: string): void {
    this.onDebug?.(redactSecrets(typeName, this.extraSecrets));
  }
}
