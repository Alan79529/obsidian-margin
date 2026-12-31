import type { DistilledCard, LearningModeId } from "../core/types";

export const MIN_DISTILLED_CARDS = 1;
export const MAX_DISTILLED_CARDS = 3;

const MAX_RECENT_DISTILLATION_TURNS = 6;
const MAX_CARD_SLUG_LENGTH = 80;
const MAX_FILENAME_COLLISIONS = 1000;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_CHARS = /[<>:"|?*]/;
const WINDOWS_RESERVED_DEVICE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;

export interface DistillationTurnInput {
  userPrompt: string;
  assistantText: string;
}

export interface BuildDistillationPromptParams {
  notePath: string;
  mode: LearningModeId;
  turns: readonly DistillationTurnInput[];
  focusTurn?: DistillationTurnInput;
}

export interface CardVaultAdapter {
  exists(vaultPath: string): Promise<boolean>;
  createFolder(vaultPath: string): Promise<void>;
  writeFile(vaultPath: string, content: string): Promise<void>;
}

export interface WrittenCardResult {
  path: string;
  card: DistilledCard;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function sliceOuter(raw: string, open: string, close: string): string | undefined {
  const start = raw.indexOf(open);
  const end = raw.lastIndexOf(close);
  if (start < 0 || end <= start) {
    return undefined;
  }
  return raw.slice(start, end + 1);
}

function extractJsonCandidates(rawOutput: string): unknown[] {
  const candidates: unknown[] = [];
  const seen = new Set<string>();

  const pushParsed = (text: string | undefined): void => {
    if (text === undefined) {
      return;
    }
    const trimmed = text.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    const parsed = tryParseJson(trimmed);
    if (parsed !== undefined) {
      candidates.push(parsed);
    }
  };

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of rawOutput.matchAll(fencePattern)) {
    pushParsed(match[1]);
  }

  pushParsed(rawOutput);
  pushParsed(sliceOuter(rawOutput, "[", "]"));
  pushParsed(sliceOuter(rawOutput, "{", "}"));
  return candidates;
}

function cardsFromJsonValue(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  const record = asRecord(value);
  if (record && Array.isArray(record.cards)) {
    return record.cards;
  }
  return [];
}

function sanitizeSingleLineText(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[\u0085\u2028\u2029]/g, "")
    .trim();
}

function normalizeCardTitle(title: string): string {
  return sanitizeSingleLineText(title.replace(/^#+\s*/, ""));
}

function normalizeCardBody(body: string): string {
  return body.replace(/\r\n/g, "\n").trim();
}

function toDistilledCard(
  title: string,
  body: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number,
): DistilledCard | null {
  const normalizedTitle = normalizeCardTitle(title);
  const normalizedBody = normalizeCardBody(body);
  if (normalizedTitle.length === 0 || normalizedBody.length === 0) {
    return null;
  }
  return {
    title: normalizedTitle,
    body: normalizedBody,
    sourcePath,
    mode,
    createdAt,
  };
}

function parseJsonCards(
  rawOutput: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number,
): DistilledCard[] {
  for (const candidate of extractJsonCandidates(rawOutput)) {
    const cards: DistilledCard[] = [];
    for (const entry of cardsFromJsonValue(candidate)) {
      const record = asRecord(entry);
      if (!record || typeof record.title !== "string" || typeof record.body !== "string") {
        continue;
      }
      const card = toDistilledCard(record.title, record.body, sourcePath, mode, createdAt);
      if (card) {
        cards.push(card);
      }
      if (cards.length >= MAX_DISTILLED_CARDS) {
        break;
      }
    }
    if (cards.length > 0) {
      return cards;
    }
  }
  return [];
}

function cleanFallbackTitle(line: string): string {
  let title = line.trim();
  title = title.replace(/^#+\s*/, "");
  title = title.replace(/^[-*+]\s+/, "");
  title = title.replace(/\*\*/g, "");
  title = title.replace(/__/g, "");
  title = title.replace(/^\*+|\*+$/g, "");
  title = title.replace(/^_+|_+$/g, "");
  title = title.replace(/^(?:Card|卡片)\s*\d+\s*[:：.\-]\s*/i, "");
  title = title.replace(/^#+\s*/, "");
  return normalizeCardTitle(title);
}

function cardFromSection(
  section: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number,
): DistilledCard | null {
  const lines = section.replace(/\r\n/g, "\n").split("\n");
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonEmpty.length < 2) {
    return null;
  }
  const title = cleanFallbackTitle(nonEmpty[0] ?? "");
  const body = nonEmpty.slice(1).join("\n");
  return toDistilledCard(title, body, sourcePath, mode, createdAt);
}

function parseHeadingFallback(
  rawOutput: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number,
): DistilledCard[] {
  const headingPattern = /^#{2,3}\s+\S.*$/m;
  if (!headingPattern.test(rawOutput)) {
    return [];
  }

  const sections = rawOutput.replace(/\r\n/g, "\n").split(/^#{2,3}\s+/m).slice(1);
  const cards: DistilledCard[] = [];
  for (const section of sections) {
    const card = cardFromSection(section, sourcePath, mode, createdAt);
    if (card) {
      cards.push(card);
    }
    if (cards.length >= MAX_DISTILLED_CARDS) {
      break;
    }
  }
  return cards;
}

function parseSeparatorFallback(
  rawOutput: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number,
): DistilledCard[] {
  if (!/^\s*---\s*$/m.test(rawOutput)) {
    return [];
  }

  const sections = rawOutput.replace(/\r\n/g, "\n").split(/^\s*---\s*$/m);
  const cards: DistilledCard[] = [];
  for (const section of sections) {
    const card = cardFromSection(section, sourcePath, mode, createdAt);
    if (card) {
      cards.push(card);
    }
    if (cards.length >= MAX_DISTILLED_CARDS) {
      break;
    }
  }
  return cards;
}

function formatTurnBlock(label: string, turn: DistillationTurnInput): string {
  return [`### ${label}`, "", "User:", turn.userPrompt, "", "Assistant:", turn.assistantText].join(
    "\n",
  );
}

function noteBaseName(sourcePath: string): string {
  const normalized = sourcePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? "";
  const stripped = last.endsWith(".md") ? last.slice(0, -3) : last;
  return stripped.length > 0 ? stripped : "Untitled";
}

function formatUtcDate(createdAt: number): string {
  let date = new Date(createdAt);
  if (!Number.isFinite(createdAt) || Number.isNaN(date.getTime())) {
    date = new Date(0);
  }
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function escapeYamlDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\u0085/g, "\\N")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function singleLineTitle(title: string): string {
  return sanitizeSingleLineText(title);
}

function isWindowsReservedDeviceName(value: string): boolean {
  return WINDOWS_RESERVED_DEVICE.test(value);
}

function folderPrefixes(folderPath: string): string[] {
  const segments = folderPath.split("/");
  const prefixes: string[] = [];
  let current = "";
  for (const segment of segments) {
    current = current.length === 0 ? segment : `${current}/${segment}`;
    prefixes.push(current);
  }
  return prefixes;
}

/**
 * Build a distillation prompt that asks the backend for 1-3 atomic study cards.
 */
export function buildDistillationPrompt(params: BuildDistillationPromptParams): string {
  const recentTurns = params.turns.slice(-MAX_RECENT_DISTILLATION_TURNS);
  const sections: string[] = [
    "Distill the discussion into 1 to 3 crisp atomic study cards.",
    "Each card must be 3-5 lines long, self-contained, and grounded in the Q&A.",
    "Return strict output as a fenced JSON array and nothing else:",
    "```json",
    "[",
    '  { "title": "Concise card title", "body": "3-5 lines of crisp atomic explanation or key takeaway" }',
    "]",
    "```",
    "",
    `Note path: ${params.notePath}`,
    `Learning mode: ${params.mode}`,
  ];

  if (params.focusTurn) {
    sections.push("", formatTurnBlock("Focus turn", params.focusTurn));
  }

  if (recentTurns.length > 0) {
    sections.push("", "## Recent turns");
    recentTurns.forEach((turn, index) => {
      sections.push("", formatTurnBlock(`Turn ${index + 1}`, turn));
    });
  }

  return sections.join("\n");
}

/**
 * Parse distilled cards from model output. Never throws; returns [] when unparseable.
 */
export function parseDistilledCards(
  rawOutput: string,
  sourcePath: string,
  mode: LearningModeId,
  createdAt: number = Date.now(),
): DistilledCard[] {
  if (typeof rawOutput !== "string" || rawOutput.trim().length === 0) {
    return [];
  }

  const jsonCards = parseJsonCards(rawOutput, sourcePath, mode, createdAt);
  if (jsonCards.length > 0) {
    return jsonCards.slice(0, MAX_DISTILLED_CARDS);
  }

  const headingCards = parseHeadingFallback(rawOutput, sourcePath, mode, createdAt);
  if (headingCards.length > 0) {
    return headingCards.slice(0, MAX_DISTILLED_CARDS);
  }

  return parseSeparatorFallback(rawOutput, sourcePath, mode, createdAt).slice(
    0,
    MAX_DISTILLED_CARDS,
  );
}

/**
 * Format a distilled card as Markdown with YAML frontmatter.
 */
export function formatCardMarkdown(card: DistilledCard): string {
  const escapedNoteBaseName = escapeYamlDoubleQuoted(noteBaseName(card.sourcePath));
  const escapedSourcePath = escapeYamlDoubleQuoted(card.sourcePath);
  const title = singleLineTitle(card.title);
  const body = card.body.replace(/\r\n/g, "\n").trim();

  return [
    "---",
    `source: "[[${escapedNoteBaseName}]]"`,
    `source_path: "${escapedSourcePath}"`,
    `mode: ${card.mode}`,
    `created: ${formatUtcDate(card.createdAt)}`,
    "tags: [lectio-card]",
    "---",
    "",
    `# ${title}`,
    "",
    body,
    "",
  ].join("\n");
}

/**
 * Normalize and validate a vault-relative cards folder path.
 */
export function normalizeVaultFolderPath(folderPath: string): string {
  const trimmed = folderPath.trim();
  if (trimmed.length === 0) {
    throw new Error("cards folder path must be a non-empty vault-relative path");
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new Error("cards folder path contains control characters");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    throw new Error("cards folder path must be vault-relative");
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/g, "");
  if (normalized.length === 0) {
    throw new Error("cards folder path must be a non-empty vault-relative path");
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new Error("cards folder path contains an invalid segment");
    }
    if (WINDOWS_RESERVED_CHARS.test(segment) || CONTROL_CHARS.test(segment)) {
      throw new Error("cards folder path contains reserved characters");
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new Error("cards folder path contains an invalid Windows segment");
    }
    if (isWindowsReservedDeviceName(segment)) {
      throw new Error("cards folder path contains a reserved Windows device name");
    }
  }

  return segments.join("/");
}

/**
 * Convert a card title into a vault-safe filename stem. Unicode titles stay readable.
 */
export function sanitizeCardFilenameSlug(title: string): string {
  let slug = title.replace(/\r\n/g, "\n");
  slug = slug.replace(/[\\/]/g, "-");
  slug = slug.replace(/\.\./g, "-");
  slug = slug.replace(/[<>:"|?*]/g, "-");
  slug = slug.replace(/[\x00-\x1f\x7f]/g, "-");
  slug = slug.replace(/\s+/g, "-");
  slug = slug.replace(/-+/g, "-");
  slug = slug.replace(/^[.\s-]+|[.\s-]+$/g, "");
  if (slug.length > MAX_CARD_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_CARD_SLUG_LENGTH).replace(/[.\s-]+$/g, "");
  }
  if (slug.length === 0 || slug === "." || slug === ".." || isWindowsReservedDeviceName(slug)) {
    return "lectio-card";
  }
  return slug;
}

/**
 * Write distilled cards into the vault, creating folders and avoiding filename collisions.
 */
export async function writeDistilledCards(
  vaultAdapter: CardVaultAdapter,
  cardsFolder: string,
  cards: readonly DistilledCard[],
): Promise<WrittenCardResult[]> {
  const normalizedFolder = normalizeVaultFolderPath(cardsFolder);
  if (cards.length === 0) {
    return [];
  }

  for (const prefix of folderPrefixes(normalizedFolder)) {
    if (!(await vaultAdapter.exists(prefix))) {
      await vaultAdapter.createFolder(prefix);
    }
  }

  const reservedPaths = new Set<string>();
  const written: WrittenCardResult[] = [];

  for (const card of cards) {
    const stem = sanitizeCardFilenameSlug(card.title);
    let chosenPath: string | undefined;

    for (let suffix = 1; suffix <= MAX_FILENAME_COLLISIONS; suffix += 1) {
      const fileName = suffix === 1 ? `${stem}.md` : `${stem}-${suffix}.md`;
      const candidate = `${normalizedFolder}/${fileName}`;
      if (reservedPaths.has(candidate) || (await vaultAdapter.exists(candidate))) {
        continue;
      }
      chosenPath = candidate;
      break;
    }

    if (!chosenPath) {
      throw new Error("unable to allocate a unique card filename");
    }
    if (
      !chosenPath.startsWith(`${normalizedFolder}/`) ||
      chosenPath.split("/").some((segment) => segment === "..")
    ) {
      throw new Error("card path escaped the cards folder");
    }

    reservedPaths.add(chosenPath);
    await vaultAdapter.writeFile(chosenPath, formatCardMarkdown(card));
    written.push({ path: chosenPath, card });
  }

  return written;
}
