import type { TutorErrorCode } from "../../core/types";
import { redactSecrets } from "./redaction";

export interface MappedTutorError {
  code: TutorErrorCode;
  message: string;
}

export interface OpenAIErrorMappingOptions {
  extraSecrets?: readonly string[];
}

const MAX_ERROR_SNIPPET_CHARS = 240;
const AUTH_HINT =
  /\b(401|unauthorized|unauthenticated|invalid[\s_-]?api[\s_-]?key|authentication[\s_-]?error|invalid[\s_-]?authentication)\b/i;
const QUOTA_HINT = /\b(402|quota|billing|insufficient[\s_-]?quota|insufficient[\s_-]?balance|payment)\b/i;
const RATE_LIMIT_HINT = /\b(429|rate[\s_-]?limit(?:ed|[\s_-]?exceeded)?)\b/i;
const TIMEOUT_HINT = /\b(408|504|timeout|timed out|etimedout)\b/i;
const OFFLINE_HINT =
  /\b(fetch failed|failed to fetch|network|offline|enotfound|econnrefused|econnreset|eai_again|err_network)\b/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function collapseSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_SNIPPET_CHARS);
}

function finalize(
  code: TutorErrorCode,
  message: string,
  extraSecrets?: readonly string[],
): MappedTutorError {
  return {
    code,
    message: redactSecrets(message, extraSecrets),
  };
}

function withOptionalDetail(
  base: string,
  detail: string | undefined,
  extraSecrets?: readonly string[],
): string {
  if (!detail) {
    return base;
  }
  const redactedDetail = redactSecrets(detail, extraSecrets);
  const snippet = collapseSnippet(redactedDetail);
  if (snippet.length === 0) {
    return base;
  }
  return `${base} ${snippet}`;
}

function readCause(error: unknown): unknown {
  if (error !== null && typeof error === "object" && "cause" in error) {
    return error.cause;
  }
  return undefined;
}

function readErrorName(error: unknown): string {
  if (error !== null && typeof error === "object" && "name" in error && typeof error.name === "string") {
    return error.name;
  }
  return "";
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error ?? "");
}

function readErrorCode(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error && error.code != null) {
    return String(error.code);
  }
  return "";
}

function collectErrorText(error: unknown): string {
  const parts = [readErrorName(error), readErrorMessage(error), readErrorCode(error)];
  const cause = readCause(error);
  if (cause !== undefined) {
    parts.push(readErrorName(cause), readErrorMessage(cause), readErrorCode(cause));
  }
  return parts.filter((part) => part.length > 0).join(" ");
}

function classifyHint(text: string): TutorErrorCode | undefined {
  if (AUTH_HINT.test(text)) {
    return "auth";
  }
  if (QUOTA_HINT.test(text)) {
    return "quota";
  }
  if (RATE_LIMIT_HINT.test(text)) {
    return "rate-limit";
  }
  if (TIMEOUT_HINT.test(text)) {
    return "timeout";
  }
  return undefined;
}

/**
 * Extract a concise error message from an HTTP error body.
 */
export function extractErrorMessageFromBody(
  bodyText: string,
  extraSecrets?: readonly string[],
): string | undefined {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    const obj = asRecord(parsed);
    if (!obj) {
      return undefined;
    }

    const nestedError = asRecord(obj.error);
    const nestedMessage = nestedError ? asString(nestedError.message) : undefined;
    if (nestedMessage && nestedMessage.trim().length > 0) {
      return redactSecrets(nestedMessage.trim(), extraSecrets);
    }

    if (typeof obj.error === "string" && obj.error.trim().length > 0) {
      return redactSecrets(obj.error.trim(), extraSecrets);
    }

    const direct = asString(obj.message);
    if (direct && direct.trim().length > 0) {
      return redactSecrets(direct.trim(), extraSecrets);
    }

    return undefined;
  } catch {
    const snippet = collapseSnippet(redactSecrets(trimmed, extraSecrets));
    return snippet.length > 0 ? snippet : undefined;
  }
}

/**
 * Map an HTTP status and optional body onto a friendly TutorErrorCode.
 */
export function mapHttpStatusError(
  status: number,
  bodyText?: string,
  options?: OpenAIErrorMappingOptions,
): MappedTutorError {
  const extraSecrets = options?.extraSecrets;
  const detail = bodyText !== undefined ? extractErrorMessageFromBody(bodyText, extraSecrets) : undefined;
  const hintSource = `${detail ?? ""} ${bodyText ?? ""}`;

  if (status === 401) {
    return finalize(
      "auth",
      withOptionalDetail(
        "Authentication failed (HTTP 401): API key is missing or rejected. Check your API key in Lectio Settings.",
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  if (status === 402) {
    return finalize(
      "quota",
      withOptionalDetail(
        "Insufficient quota or billing balance (HTTP 402). Check your provider account balance.",
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  if (status === 429) {
    return finalize(
      "rate-limit",
      withOptionalDetail(
        "Rate limit exceeded (HTTP 429). Please wait a moment and retry.",
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  if (status === 408 || status === 504) {
    return finalize(
      "timeout",
      withOptionalDetail(
        `The request timed out (HTTP ${String(status)}). Please retry.`,
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  if (status >= 500 && status <= 599) {
    return finalize(
      "unknown",
      withOptionalDetail(
        `The provider returned a server error (HTTP ${String(status)}). Please retry later.`,
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  if (status >= 400 && status <= 499) {
    const hinted = classifyHint(hintSource);
    if (hinted === "auth") {
      return finalize(
        "auth",
        withOptionalDetail(
          "Authentication failed: API key is missing or rejected. Check your API key in Lectio Settings.",
          detail,
          extraSecrets,
        ),
        extraSecrets,
      );
    }
    if (hinted === "quota") {
      return finalize(
        "quota",
        withOptionalDetail(
          "Insufficient quota or billing balance. Check your provider account balance.",
          detail,
          extraSecrets,
        ),
        extraSecrets,
      );
    }
    if (hinted === "rate-limit") {
      return finalize(
        "rate-limit",
        withOptionalDetail("Rate limit exceeded. Please wait a moment and retry.", detail, extraSecrets),
        extraSecrets,
      );
    }
    if (hinted === "timeout") {
      return finalize(
        "timeout",
        withOptionalDetail("The request timed out. Please retry.", detail, extraSecrets),
        extraSecrets,
      );
    }

    const code: TutorErrorCode = status === 400 || status === 422 ? "protocol" : "unknown";
    return finalize(
      code,
      withOptionalDetail(
        `The provider rejected the request (HTTP ${String(status)}).`,
        detail,
        extraSecrets,
      ),
      extraSecrets,
    );
  }

  return finalize(
    "unknown",
    withOptionalDetail(`Unexpected provider response (HTTP ${String(status)}).`, detail, extraSecrets),
    extraSecrets,
  );
}

function extractEmbeddedFields(payload: unknown): {
  message: string;
  code?: string;
  type?: string;
  status?: number;
} {
  const obj = asRecord(payload);
  if (!obj) {
    return { message: "OpenAI-compatible stream error" };
  }

  const nested = asRecord(obj.error);
  if (nested) {
    const message =
      asString(nested.message)?.trim() ||
      asString(obj.message)?.trim() ||
      "OpenAI-compatible stream error";
    return {
      message,
      code: asString(nested.code) ?? (nested.code != null ? String(nested.code) : undefined),
      type: asString(nested.type),
      status: asStatus(nested.status) ?? asStatus(obj.status),
    };
  }

  if (typeof obj.error === "string" && obj.error.trim().length > 0) {
    return {
      message: obj.error.trim(),
      code: asString(obj.code) ?? (obj.code != null ? String(obj.code) : undefined),
      type: asString(obj.type),
      status: asStatus(obj.status),
    };
  }

  const message = asString(obj.message)?.trim();
  return {
    message: message && message.length > 0 ? message : "OpenAI-compatible stream error",
    code: asString(obj.code) ?? (obj.code != null ? String(obj.code) : undefined),
    type: asString(obj.type),
    status: asStatus(obj.status),
  };
}

/**
 * Map an embedded SSE/JSON error payload onto a friendly TutorErrorCode.
 */
export function mapEmbeddedStreamError(
  payload: unknown,
  options?: OpenAIErrorMappingOptions,
): MappedTutorError {
  const extraSecrets = options?.extraSecrets;
  const fields = extractEmbeddedFields(payload);
  const haystack = [fields.message, fields.code, fields.type, fields.status !== undefined ? String(fields.status) : ""]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");

  let code: TutorErrorCode = "protocol";
  if (
    fields.status === 401 ||
    fields.code === "401" ||
    /invalid[\s_-]?api[\s_-]?key/i.test(haystack) ||
    /authentication[\s_-]?error/i.test(haystack)
  ) {
    code = "auth";
  } else if (
    fields.status === 402 ||
    fields.code === "402" ||
    /insufficient[\s_-]?quota/i.test(haystack) ||
    /insufficient[\s_-]?balance/i.test(haystack)
  ) {
    code = "quota";
  } else if (
    fields.status === 429 ||
    fields.code === "429" ||
    /rate[\s_-]?limit[\s_-]?exceeded/i.test(haystack)
  ) {
    code = "rate-limit";
  } else if (
    fields.status === 408 ||
    fields.status === 504 ||
    /timeout/i.test(haystack) ||
    /timed out/i.test(haystack)
  ) {
    code = "timeout";
  }

  const friendly =
    code === "auth"
      ? withOptionalDetail(
          "Authentication failed: API key is missing or rejected. Check your API key in Lectio Settings.",
          fields.message,
          extraSecrets,
        )
      : code === "quota"
        ? withOptionalDetail(
            "Insufficient quota or billing balance. Check your provider account balance.",
            fields.message,
            extraSecrets,
          )
        : code === "rate-limit"
          ? withOptionalDetail(
              "Rate limit exceeded. Please wait a moment and retry.",
              fields.message,
              extraSecrets,
            )
          : code === "timeout"
            ? withOptionalDetail("The request timed out. Please retry.", fields.message, extraSecrets)
            : collapseSnippet(redactSecrets(fields.message, extraSecrets));

  return finalize(code, friendly, extraSecrets);
}

/**
 * Map a fetch/network failure onto a friendly TutorErrorCode.
 */
export function mapFetchError(
  error: unknown,
  context?: { isAbortedByUser?: boolean; isTimedOut?: boolean; extraSecrets?: readonly string[] },
): MappedTutorError {
  const extraSecrets = context?.extraSecrets;
  const name = readErrorName(error);
  const text = collectErrorText(error);

  if (context?.isTimedOut === true || name === "TimeoutError") {
    return finalize("timeout", "The request timed out. Please retry.", extraSecrets);
  }

  if (context?.isAbortedByUser === true || name === "AbortError") {
    return finalize("cancelled", "Request cancelled.", extraSecrets);
  }

  if (/\bETIMEDOUT\b/i.test(text) || /timed out/i.test(text)) {
    return finalize("timeout", "The request timed out. Please retry.", extraSecrets);
  }

  if (error instanceof TypeError || OFFLINE_HINT.test(text)) {
    return finalize(
      "offline",
      "Unable to reach the provider. Check your network connection and retry.",
      extraSecrets,
    );
  }

  const detail = collapseSnippet(redactSecrets(readErrorMessage(error), extraSecrets));
  return finalize(
    "unknown",
    detail.length > 0 ? `The request failed: ${detail}` : "The request failed. Please retry.",
    extraSecrets,
  );
}
