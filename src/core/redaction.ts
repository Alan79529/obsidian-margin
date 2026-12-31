export const REDACTED_PLACEHOLDER = "[REDACTED]";

const MASKED_PLACEHOLDER = "••••••••";
const AUTHORIZATION_HEADER = /Authorization\s*:\s*(?:(Bearer|Basic|Token|Digest)\s+)?[^\r\n]+/gi;
const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._-]{8,}/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{8,}/g;
const PROXY_CREDENTIALS = /((?:https?|socks(?:4a?|5h?)?):\/\/)[^:\s/@]+:[^@\s/]+@/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace configured secrets and common credential patterns with a redacted placeholder.
 */
export function redactSecrets(input: string, extraSecrets?: readonly string[]): string {
  let output = input;

  if (extraSecrets && extraSecrets.length > 0) {
    const secrets = extraSecrets
      .filter((secret) => secret.length > 0)
      .slice()
      .sort((left, right) => right.length - left.length);

    for (const secret of secrets) {
      output = output.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED_PLACEHOLDER);
    }
  }

  output = output.replace(AUTHORIZATION_HEADER, (_match, scheme?: string) =>
    scheme ? `Authorization: ${scheme} ${REDACTED_PLACEHOLDER}` : `Authorization: ${REDACTED_PLACEHOLDER}`,
  );
  output = output.replace(BEARER_TOKEN, `Bearer ${REDACTED_PLACEHOLDER}`);
  output = output.replace(SK_TOKEN, REDACTED_PLACEHOLDER);
  output = output.replace(PROXY_CREDENTIALS, `$1${REDACTED_PLACEHOLDER}@`);

  return output;
}

/**
 * Mask a secret for UI display. Never returns the raw key or key prefix.
 */
export function maskSecret(secret: string): string {
  if (secret.trim().length === 0) {
    return "";
  }
  return MASKED_PLACEHOLDER;
}
