import {
  REDACTED_PLACEHOLDER,
  maskSecret,
  redactSecrets as coreRedactSecrets,
} from "../../core/redaction";

export { REDACTED_PLACEHOLDER, maskSecret };

const MASKED_PLACEHOLDER = "••••••••";
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{6,}/g;
const BEARER_TOKEN = /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi;
const AUTHORIZATION_HEADER = /Authorization\s*:\s*[^\r\n]*/gi;
const AUTHORIZATION_JSON = /("authorization"\s*:\s*")(?:\\.|[^"\\])*(")/gi;
const PROXY_CREDENTIALS =
  /((?:https?|socks4a?|socks5h?):\/\/)[^:\s/@]+:[^@\s/]+@/gi;
const SENSITIVE_HEADER_NAMES = new Set(["authorization", "proxy-authorization", "x-api-key"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectExtraSecrets(extraSecrets?: readonly string[]): string[] {
  if (!extraSecrets || extraSecrets.length === 0) {
    return [];
  }

  const unique = new Set<string>();
  for (const secret of extraSecrets) {
    if (typeof secret !== "string") {
      continue;
    }
    if (secret.length > 0) {
      unique.add(secret);
    }
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }

  return Array.from(unique).sort((left, right) => right.length - left.length);
}

/**
 * Redact configured secrets and OpenAI-compatible credential patterns.
 * Builds on the core redactor, then applies stricter HTTP/SSE patterns.
 */
export function redactSecrets(input: string, extraSecrets?: readonly string[]): string {
  const secrets = collectExtraSecrets(extraSecrets);
  let output = input;

  for (const secret of secrets) {
    output = output.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED_PLACEHOLDER);
  }

  output = coreRedactSecrets(output, secrets);
  output = output.replace(AUTHORIZATION_JSON, `$1${REDACTED_PLACEHOLDER}$2`);
  output = output.replace(AUTHORIZATION_HEADER, `Authorization: ${REDACTED_PLACEHOLDER}`);
  output = output.replace(BEARER_TOKEN, `Bearer ${REDACTED_PLACEHOLDER}`);
  output = output.replace(SK_TOKEN, REDACTED_PLACEHOLDER);
  output = output.replace(PROXY_CREDENTIALS, `$1${REDACTED_PLACEHOLDER}@`);

  return output;
}

/**
 * Mask an API key for UI display. Never returns the raw key or key prefix.
 */
export function maskApiKey(secret: string): string {
  if (secret.trim().length === 0) {
    return "";
  }
  return MASKED_PLACEHOLDER;
}

/**
 * Return a safe copy of HTTP headers with credential values redacted.
 */
export function redactHeaders(
  headers: Record<string, string>,
  extraSecrets?: readonly string[],
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(name.toLowerCase())) {
      safe[name] = REDACTED_PLACEHOLDER;
      continue;
    }
    safe[name] = redactSecrets(value, extraSecrets);
  }
  return safe;
}
