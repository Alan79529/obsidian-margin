import type { TutorStreamEvent } from "../../core/types";
import { mapEmbeddedStreamError } from "./errors";
import { redactSecrets } from "./redaction";

export type OpenAISseParserState = "active" | "done" | "error" | "cancelled";

export interface OpenAISseParserOptions {
  extraSecrets?: readonly string[];
  onDebug?: (info: string) => void;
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

function parseSseField(line: string): { field: string; value: string } {
  const colon = line.indexOf(":");
  if (colon === -1) {
    return { field: line, value: "" };
  }
  let value = line.slice(colon + 1);
  if (value.startsWith(" ")) {
    value = value.slice(1);
  }
  return { field: line.slice(0, colon), value };
}

/**
 * Pure incremental parser for OpenAI-compatible / DeepSeek SSE streams.
 */
export class OpenAISseParser {
  private state: OpenAISseParserState = "active";
  private buffer = "";
  private dataLines: string[] = [];
  private eventName = "";
  private sawFirstChunk = false;
  private readonly extraSecrets: readonly string[] | undefined;
  private readonly onDebug: ((info: string) => void) | undefined;

  constructor(options: OpenAISseParserOptions = {}) {
    this.extraSecrets = options.extraSecrets;
    this.onDebug = options.onDebug;
  }

  getState(): OpenAISseParserState {
    return this.state;
  }

  cancel(): void {
    if (this.state === "active") {
      this.state = "cancelled";
      this.clearBuffers();
    }
  }

  feed(chunk: string): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    let text = chunk;
    if (!this.sawFirstChunk && text.length > 0) {
      this.sawFirstChunk = true;
      if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
      }
    }

    this.buffer += text;
    return this.drainLines(false);
  }

  flush(): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    const events = this.drainLines(true);
    if (this.state !== "active") {
      return events;
    }

    if (this.buffer.length > 0) {
      const trailing = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      events.push(...this.processLine(trailing));
      if (this.state !== "active") {
        return events;
      }
    }

    events.push(...this.dispatchEvent());
    return events;
  }

  private drainLines(flushing: boolean): TutorStreamEvent[] {
    const events: TutorStreamEvent[] = [];

    while (this.state === "active") {
      const newlineIndex = this.buffer.indexOf("\n");
      const returnIndex = this.buffer.indexOf("\r");

      if (newlineIndex === -1 && returnIndex === -1) {
        break;
      }

      if (returnIndex !== -1 && (newlineIndex === -1 || returnIndex < newlineIndex)) {
        if (returnIndex === this.buffer.length - 1 && !flushing) {
          break;
        }
        const line = this.buffer.slice(0, returnIndex);
        const skip = this.buffer[returnIndex + 1] === "\n" ? 2 : 1;
        this.buffer = this.buffer.slice(returnIndex + skip);
        events.push(...this.processLine(line));
        continue;
      }

      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      events.push(...this.processLine(line.endsWith("\r") ? line.slice(0, -1) : line));
    }

    return events;
  }

  private processLine(line: string): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    if (line.length === 0) {
      return this.dispatchEvent();
    }

    if (line.startsWith(":")) {
      return [];
    }

    const { field, value } = parseSseField(line);
    if (field === "data") {
      this.dataLines.push(value);
      return [];
    }
    if (field === "event") {
      this.eventName = value;
      return [];
    }

    this.debug(`ignored-field:${field}`);
    return [];
  }

  private dispatchEvent(): TutorStreamEvent[] {
    if (this.state !== "active") {
      return [];
    }

    if (this.dataLines.length === 0) {
      this.eventName = "";
      return [];
    }

    const payload = this.dataLines.join("\n");
    const eventName = this.eventName;
    this.dataLines = [];
    this.eventName = "";
    return this.handlePayload(payload, eventName);
  }

  private handlePayload(payload: string, eventName: string): TutorStreamEvent[] {
    if (payload.trim() === "[DONE]") {
      this.state = "done";
      this.clearBuffers();
      return [{ type: "done" }];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return this.failProtocol("Invalid JSON payload from OpenAI-compatible stream");
    }

    const obj = asRecord(parsed);
    if (!obj) {
      return this.failProtocol("OpenAI-compatible stream payload was not a JSON object");
    }

    if (obj.error != null || eventName === "error") {
      const mapped = mapEmbeddedStreamError(obj, { extraSecrets: this.extraSecrets });
      this.state = "error";
      this.clearBuffers();
      return [{ type: "error", code: mapped.code, message: mapped.message }];
    }

    return this.emitChoiceDeltas(obj);
  }

  private emitChoiceDeltas(obj: Record<string, unknown>): TutorStreamEvent[] {
    if (!Array.isArray(obj.choices) || obj.choices.length === 0) {
      this.debug("empty-choices");
      return [];
    }

    const first = asRecord(obj.choices[0]);
    const delta = first ? asRecord(first.delta) : null;
    if (!delta) {
      this.debug("missing-delta");
      return [];
    }

    const events: TutorStreamEvent[] = [];
    const reasoning = asString(delta.reasoning_content);
    if (reasoning && reasoning.length > 0) {
      events.push({ type: "reasoning-delta", text: reasoning });
    }

    const content = asString(delta.content);
    if (content && content.length > 0) {
      events.push({ type: "text-delta", text: content });
    }

    return events;
  }

  private failProtocol(message: string): TutorStreamEvent[] {
    this.state = "error";
    this.clearBuffers();
    return [{ type: "error", code: "protocol", message: redactSecrets(message, this.extraSecrets) }];
  }

  private clearBuffers(): void {
    this.buffer = "";
    this.dataLines = [];
    this.eventName = "";
  }

  private debug(info: string): void {
    this.onDebug?.(redactSecrets(info, this.extraSecrets));
  }
}
