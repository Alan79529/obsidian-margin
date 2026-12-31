import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_DEFAULT_MODELS,
  DEFAULT_OPENAI_TIMEOUT_MS,
} from "../backends/openai/OpenAICompatibleBackend";
import { maskApiKey as redactMaskApiKey } from "../backends/openai/redaction";

export type OpenAIPreset = "deepseek" | "custom";

export interface CursorSettings {
  cursorAgentRoot: string;
  cliPath: string;
  useSystemProxy: boolean;
  allowAddDir: boolean;
  extraDirs: string[];
}

export interface OpenAISettings {
  preset: OpenAIPreset;
  baseUrl: string;
  models: string[];
  apiKey: string;
  timeoutMs: number;
}

export interface LectioSettings {
  defaultBackendId: string;
  selectedModelByBackend: Record<string, string>;
  cursor: CursorSettings;
  openai: OpenAISettings;
  cardsFolder: string;
}

export interface ApiKeyViewModel {
  isConfigured: boolean;
  maskedPlaceholder: string;
  inputPlaceholder: string;
  statusLabel: string;
}

export const ADD_DIR_DISCLOSURE_TEXT =
  "Opt-in: enables --add-dir so Cursor CLI may read vault-external files outside the vault. --mode ask keeps that access read-only.";

export const DEFAULT_CARDS_FOLDER = "cards";

const DEFAULT_DEEPSEEK_MODEL_IDS: readonly string[] = DEEPSEEK_DEFAULT_MODELS.map((model) => model.id);

export const DEFAULT_SETTINGS: LectioSettings = {
  defaultBackendId: "",
  selectedModelByBackend: {},
  cursor: {
    cursorAgentRoot: "",
    cliPath: "",
    useSystemProxy: false,
    allowAddDir: false,
    extraDirs: [],
  },
  openai: {
    preset: "deepseek",
    baseUrl: DEEPSEEK_BASE_URL,
    models: DEFAULT_DEEPSEEK_MODEL_IDS.map((id) => id),
    apiKey: "",
    timeoutMs: DEFAULT_OPENAI_TIMEOUT_MS,
  },
  cardsFolder: DEFAULT_CARDS_FOLDER,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function trimString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function sanitizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function uniqueTrimmedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function sanitizePreset(value: unknown): OpenAIPreset {
  return value === "custom" ? "custom" : "deepseek";
}

function sanitizeTimeoutMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return DEFAULT_OPENAI_TIMEOUT_MS;
}

function sanitizeSelectedModels(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (!record) {
    return {};
  }

  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const key = rawKey.trim();
    if (key.length === 0 || typeof rawValue !== "string") {
      continue;
    }
    const modelId = rawValue.trim();
    if (modelId.length === 0) {
      continue;
    }
    result[key] = modelId;
  }
  return result;
}

function cloneDefaultSettings(): LectioSettings {
  return {
    defaultBackendId: DEFAULT_SETTINGS.defaultBackendId,
    selectedModelByBackend: { ...DEFAULT_SETTINGS.selectedModelByBackend },
    cursor: {
      ...DEFAULT_SETTINGS.cursor,
      extraDirs: DEFAULT_SETTINGS.cursor.extraDirs.slice(),
    },
    openai: {
      ...DEFAULT_SETTINGS.openai,
      models: DEFAULT_SETTINGS.openai.models.slice(),
    },
    cardsFolder: DEFAULT_SETTINGS.cardsFolder,
  };
}

/**
 * Mask an API key for UI display. Never returns the raw key or a key prefix.
 */
export function maskApiKey(apiKey: string): string {
  if (apiKey.trim().length === 0) {
    return "";
  }
  const masked = redactMaskApiKey(apiKey);
  return masked.length > 0 ? masked : "••••••••";
}

/**
 * Split a multiline textarea into unique, trimmed, non-empty entries.
 */
export function parseMultilineList(raw: string): string[] {
  return uniqueTrimmedStrings(raw.split(/\r?\n/));
}

/**
 * Merge arbitrary loaded `data.json` with defaults without mutating `DEFAULT_SETTINGS`.
 */
export function mergeSettings(loaded: unknown): LectioSettings {
  const defaults = cloneDefaultSettings();
  const root = asRecord(loaded);
  if (!root) {
    return defaults;
  }

  const cursor = asRecord(root.cursor);
  const openai = asRecord(root.openai);
  const preset = sanitizePreset(openai?.preset);
  const sanitizedModels = uniqueTrimmedStrings(openai?.models);
  const models =
    sanitizedModels.length > 0
      ? sanitizedModels
      : preset === "deepseek"
        ? defaults.openai.models.slice()
        : [];

  const cardsFolder = trimString(root.cardsFolder, defaults.cardsFolder);

  return {
    defaultBackendId: trimString(root.defaultBackendId, defaults.defaultBackendId),
    selectedModelByBackend: sanitizeSelectedModels(root.selectedModelByBackend),
    cursor: {
      cursorAgentRoot: trimString(cursor?.cursorAgentRoot, defaults.cursor.cursorAgentRoot),
      cliPath: trimString(cursor?.cliPath, defaults.cursor.cliPath),
      useSystemProxy: sanitizeBoolean(cursor?.useSystemProxy, defaults.cursor.useSystemProxy),
      allowAddDir: sanitizeBoolean(cursor?.allowAddDir, defaults.cursor.allowAddDir),
      extraDirs: uniqueTrimmedStrings(cursor?.extraDirs),
    },
    openai: {
      preset,
      baseUrl: trimString(openai?.baseUrl, defaults.openai.baseUrl),
      models,
      apiKey: trimString(openai?.apiKey, defaults.openai.apiKey),
      timeoutMs: sanitizeTimeoutMs(openai?.timeoutMs),
    },
    cardsFolder: cardsFolder.length > 0 ? cardsFolder : DEFAULT_CARDS_FOLDER,
  };
}

/**
 * Return a clean deep-copied settings object suitable for Obsidian `saveData()`.
 */
export function serializeSettings(settings: LectioSettings): LectioSettings {
  return mergeSettings(settings);
}

export function hasConfiguredOpenAIKey(settings: LectioSettings): boolean {
  return settings.openai.apiKey.trim().length > 0;
}

export function getConfiguredSecrets(settings: LectioSettings): string[] {
  const apiKey = settings.openai.apiKey.trim();
  return apiKey.length > 0 ? [apiKey] : [];
}

/**
 * Settings-tab view model for the API key field. Never includes the raw key.
 */
export function getApiKeyViewModel(settings: LectioSettings): ApiKeyViewModel {
  if (hasConfiguredOpenAIKey(settings)) {
    return {
      isConfigured: true,
      maskedPlaceholder: maskApiKey(settings.openai.apiKey),
      inputPlaceholder: "•••••••• (saved — enter new key to replace)",
      statusLabel: "Saved locally in Obsidian data.json (masked)",
    };
  }

  return {
    isConfigured: false,
    maskedPlaceholder: "",
    inputPlaceholder: "Enter API key",
    statusLabel: "Not configured",
  };
}
