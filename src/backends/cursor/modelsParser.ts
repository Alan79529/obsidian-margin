import type { TutorModel } from "../../core/types";

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const FORMAT_CHARS_REGEX = /\p{Cf}/gu;
const VALID_MODEL_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * Strip ANSI escape sequences and Unicode format/zero-width characters (`\u200B`, `\uFEFF`, etc.).
 */
export function sanitizeCursorCliText(input: string): string {
  return input.replace(ANSI_ESCAPE_REGEX, "").replace(FORMAT_CHARS_REGEX, "");
}

/**
 * Parse `agent models` / `agent --list-models` output into vendor-neutral `TutorModel` entries.
 */
export function parseCursorModels(rawOutput: string, backendId = "cursor-cli"): TutorModel[] {
  const cleaned = sanitizeCursorCliText(rawOutput);
  const models: TutorModel[] = [];
  const seen = new Set<string>();

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }

    const lower = line.toLowerCase();
    if (
      lower === "available models" ||
      lower.startsWith("loading") ||
      lower.startsWith("tip:") ||
      lower.startsWith("usage:")
    ) {
      continue;
    }

    const sepIndex = line.indexOf(" - ");
    if (sepIndex <= 0) {
      continue;
    }

    const id = line.slice(0, sepIndex).trim();
    const labelPart = line.slice(sepIndex + 3).trim();
    if (!VALID_MODEL_ID_REGEX.test(id)) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }

    seen.add(id);
    models.push({
      id,
      label: labelPart.length > 0 ? labelPart : id,
      backendId,
    });
  }

  return models;
}
