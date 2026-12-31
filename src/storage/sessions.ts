import type { LearningModeId, SessionRecord, TutorMessage } from "../core/types";

export const DEFAULT_MAX_TURNS_PER_NOTE = 40;
export const SESSION_STORE_VERSION = 1;

const LEARNING_MODE_IDS: ReadonlySet<string> = new Set(["plain", "socratic", "guard-break"]);

export interface StoredSessionTurn {
  mode: LearningModeId;
  userPrompt: string;
  assistantText: string;
  reasoning?: string;
  createdAt: number;
}

export interface NoteSessionState {
  notePath: string;
  chatIds: Record<string, string>;
  turns: StoredSessionTurn[];
  updatedAt: number;
}

export interface SerializedSessionStore {
  version: number;
  notes: Record<string, NoteSessionState>;
}

export interface SessionStoreOptions {
  maxTurnsPerNote?: number;
}

/**
 * Normalize a vault note path to a stable forward-slash key.
 */
export function normalizeNotePath(notePath: string): string {
  let value = notePath.replace(/\\/g, "/").trim();
  if (value.length === 0) {
    return "";
  }

  value = value.replace(/\/+/g, "/");
  while (value.startsWith("./")) {
    value = value.slice(2);
  }
  value = value.replace(/^\/+|\/+$/g, "");
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function isLearningModeId(value: unknown): value is LearningModeId {
  return typeof value === "string" && LEARNING_MODE_IDS.has(value);
}

function resolveMaxTurnsPerNote(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_TURNS_PER_NOTE;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("maxTurnsPerNote must be an integer >= 1");
  }
  return value;
}

function cloneTurn(turn: StoredSessionTurn): StoredSessionTurn {
  const cloned: StoredSessionTurn = {
    mode: turn.mode,
    userPrompt: turn.userPrompt,
    assistantText: turn.assistantText,
    createdAt: turn.createdAt,
  };
  if (turn.reasoning !== undefined) {
    cloned.reasoning = turn.reasoning;
  }
  return cloned;
}

function cloneChatIds(chatIds: Record<string, string>): Record<string, string> {
  return { ...chatIds };
}

function cloneNoteState(state: NoteSessionState): NoteSessionState {
  return {
    notePath: state.notePath,
    chatIds: cloneChatIds(state.chatIds),
    turns: state.turns.map(cloneTurn),
    updatedAt: state.updatedAt,
  };
}

function capTurns(turns: StoredSessionTurn[], maxTurnsPerNote: number): StoredSessionTurn[] {
  if (turns.length <= maxTurnsPerNote) {
    return turns;
  }
  return turns.slice(turns.length - maxTurnsPerNote);
}

function sanitizeChatIds(raw: unknown): Record<string, string> {
  const record = asRecord(raw);
  if (!record) {
    return {};
  }

  const chatIds: Record<string, string> = {};
  for (const [rawBackendId, rawChatId] of Object.entries(record)) {
    const backendId = rawBackendId.trim();
    if (backendId.length === 0 || typeof rawChatId !== "string") {
      continue;
    }
    const chatId = rawChatId.trim();
    if (chatId.length === 0) {
      continue;
    }
    chatIds[backendId] = chatId;
  }
  return chatIds;
}

function sanitizeTurn(raw: unknown): StoredSessionTurn | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }

  const assistantText = typeof record.assistantText === "string" ? record.assistantText : "";
  if (assistantText.trim().length === 0) {
    return null;
  }

  const turn: StoredSessionTurn = {
    mode: isLearningModeId(record.mode) ? record.mode : "plain",
    userPrompt: typeof record.userPrompt === "string" ? record.userPrompt : "",
    assistantText,
    createdAt:
      typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
        ? record.createdAt
        : 0,
  };

  if (typeof record.reasoning === "string" && record.reasoning.trim().length > 0) {
    turn.reasoning = record.reasoning;
  }

  return turn;
}

function sanitizeTurns(raw: unknown, maxTurnsPerNote: number): StoredSessionTurn[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const turns: StoredSessionTurn[] = [];
  for (const entry of raw) {
    const turn = sanitizeTurn(entry);
    if (turn) {
      turns.push(turn);
    }
  }
  return capTurns(turns, maxTurnsPerNote);
}

function isEmptyNoteState(state: NoteSessionState): boolean {
  return Object.keys(state.chatIds).length === 0 && state.turns.length === 0;
}

/**
 * In-memory per-note session store. Persistence is a JSON snapshot via toJSON/fromJSON.
 */
export class SessionStore {
  private readonly maxTurnsPerNote: number;
  private readonly notes = new Map<string, NoteSessionState>();

  constructor(options?: SessionStoreOptions) {
    this.maxTurnsPerNote = resolveMaxTurnsPerNote(options?.maxTurnsPerNote);
  }

  getChatId(notePath: string, backendId: string): string | undefined {
    const normPath = normalizeNotePath(notePath);
    const trimmedBackendId = backendId.trim();
    if (normPath.length === 0 || trimmedBackendId.length === 0) {
      return undefined;
    }
    return this.notes.get(normPath)?.chatIds[trimmedBackendId];
  }

  setChatId(notePath: string, backendId: string, chatId: string, now?: number): void {
    const normPath = normalizeNotePath(notePath);
    const trimmedBackendId = backendId.trim();
    const trimmedChatId = chatId.trim();
    if (normPath.length === 0 || trimmedBackendId.length === 0 || trimmedChatId.length === 0) {
      return;
    }

    const state = this.ensureNote(normPath);
    state.chatIds[trimmedBackendId] = trimmedChatId;
    state.updatedAt = now ?? Date.now();
  }

  getSessionRecord(notePath: string, backendId: string): SessionRecord | undefined {
    const normPath = normalizeNotePath(notePath);
    const trimmedBackendId = backendId.trim();
    if (normPath.length === 0 || trimmedBackendId.length === 0) {
      return undefined;
    }

    const state = this.notes.get(normPath);
    const chatId = state?.chatIds[trimmedBackendId];
    if (!state || chatId === undefined) {
      return undefined;
    }

    return {
      notePath: normPath,
      backendId: trimmedBackendId,
      chatId,
      updatedAt: state.updatedAt,
    };
  }

  setSessionRecord(record: SessionRecord): void {
    this.setChatId(record.notePath, record.backendId, record.chatId, record.updatedAt);
  }

  listRecords(): SessionRecord[] {
    const records: SessionRecord[] = [];
    const notePaths = Array.from(this.notes.keys()).sort();
    for (const notePath of notePaths) {
      const state = this.notes.get(notePath);
      if (!state) {
        continue;
      }
      const backendIds = Object.keys(state.chatIds).sort();
      for (const backendId of backendIds) {
        const chatId = state.chatIds[backendId];
        if (chatId === undefined) {
          continue;
        }
        records.push({
          notePath,
          backendId,
          chatId,
          updatedAt: state.updatedAt,
        });
      }
    }
    return records;
  }

  getTurns(notePath: string): StoredSessionTurn[] {
    const normPath = normalizeNotePath(notePath);
    if (normPath.length === 0) {
      return [];
    }
    const turns = this.notes.get(normPath)?.turns ?? [];
    return turns.map(cloneTurn);
  }

  getMessages(notePath: string): TutorMessage[] {
    const messages: TutorMessage[] = [];
    for (const turn of this.getTurns(notePath)) {
      messages.push({ role: "user", content: turn.userPrompt });
      messages.push({ role: "assistant", content: turn.assistantText });
    }
    return messages;
  }

  buildRequestHistory(notePath: string, hasResumedSession: boolean): TutorMessage[] | undefined {
    if (hasResumedSession) {
      return undefined;
    }
    const messages = this.getMessages(notePath);
    return messages.length > 0 ? messages : undefined;
  }

  appendTurn(
    notePath: string,
    turn: {
      mode: LearningModeId;
      userPrompt: string;
      assistantText: string;
      reasoning?: string;
      createdAt?: number;
    },
  ): void {
    const normPath = normalizeNotePath(notePath);
    if (normPath.length === 0 || turn.assistantText.trim().length === 0) {
      return;
    }

    const stored: StoredSessionTurn = {
      mode: isLearningModeId(turn.mode) ? turn.mode : "plain",
      userPrompt: turn.userPrompt,
      assistantText: turn.assistantText,
      createdAt: turn.createdAt ?? Date.now(),
    };
    if (typeof turn.reasoning === "string" && turn.reasoning.trim().length > 0) {
      stored.reasoning = turn.reasoning;
    }

    const state = this.ensureNote(normPath);
    state.turns.push(stored);
    state.turns = capTurns(state.turns, this.maxTurnsPerNote);
    state.updatedAt = stored.createdAt;
  }

  migrateRename(oldPath: string, newPath: string): boolean {
    const oldNorm = normalizeNotePath(oldPath);
    const newNorm = normalizeNotePath(newPath);
    if (oldNorm.length === 0 || newNorm.length === 0 || oldNorm === newNorm) {
      return false;
    }

    const migrations: Array<{ from: string; to: string; state: NoteSessionState }> = [];
    for (const [key, state] of this.notes.entries()) {
      if (key === oldNorm) {
        migrations.push({
          from: key,
          to: newNorm,
          state: { ...cloneNoteState(state), notePath: newNorm },
        });
        continue;
      }
      if (key.startsWith(`${oldNorm}/`)) {
        const nextKey = `${newNorm}/${key.slice(oldNorm.length + 1)}`;
        migrations.push({
          from: key,
          to: nextKey,
          state: { ...cloneNoteState(state), notePath: nextKey },
        });
      }
    }

    if (migrations.length === 0) {
      return false;
    }

    for (const migration of migrations) {
      this.notes.delete(migration.from);
    }
    for (const migration of migrations) {
      this.notes.set(migration.to, migration.state);
    }
    return true;
  }

  deleteNote(notePath: string): boolean {
    const normPath = normalizeNotePath(notePath);
    if (normPath.length === 0) {
      return false;
    }

    let removed = false;
    for (const key of Array.from(this.notes.keys())) {
      if (key === normPath || key.startsWith(`${normPath}/`)) {
        this.notes.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  clearNote(notePath: string): boolean {
    const normPath = normalizeNotePath(notePath);
    if (normPath.length === 0) {
      return false;
    }
    return this.notes.delete(normPath);
  }

  toJSON(): SerializedSessionStore {
    const notes: Record<string, NoteSessionState> = {};
    const notePaths = Array.from(this.notes.keys()).sort();
    for (const notePath of notePaths) {
      const state = this.notes.get(notePath);
      if (!state) {
        continue;
      }
      notes[notePath] = cloneNoteState(state);
    }
    return {
      version: SESSION_STORE_VERSION,
      notes,
    };
  }

  static fromJSON(raw: unknown, options?: SessionStoreOptions): SessionStore {
    const store = new SessionStore(options);
    const root = asRecord(raw);
    if (!root) {
      return store;
    }

    const notesRecord = asRecord(root.notes);
    if (!notesRecord) {
      return store;
    }

    for (const [rawKey, rawState] of Object.entries(notesRecord)) {
      const stateRecord = asRecord(rawState);
      const keyFromState =
        stateRecord && typeof stateRecord.notePath === "string" ? stateRecord.notePath : rawKey;
      const notePath = normalizeNotePath(rawKey) || normalizeNotePath(keyFromState);
      if (notePath.length === 0 || !stateRecord) {
        continue;
      }

      const nextState: NoteSessionState = {
        notePath,
        chatIds: sanitizeChatIds(stateRecord.chatIds),
        turns: sanitizeTurns(stateRecord.turns, store.maxTurnsPerNote),
        updatedAt:
          typeof stateRecord.updatedAt === "number" && Number.isFinite(stateRecord.updatedAt)
            ? stateRecord.updatedAt
            : 0,
      };

      if (isEmptyNoteState(nextState)) {
        continue;
      }

      const existing = store.notes.get(notePath);
      if (!existing) {
        store.notes.set(notePath, nextState);
        continue;
      }

      store.notes.set(notePath, {
        notePath,
        chatIds: { ...existing.chatIds, ...nextState.chatIds },
        turns: capTurns([...existing.turns, ...nextState.turns], store.maxTurnsPerNote),
        updatedAt: Math.max(existing.updatedAt, nextState.updatedAt),
      });
    }

    return store;
  }

  private ensureNote(notePath: string): NoteSessionState {
    const existing = this.notes.get(notePath);
    if (existing) {
      return existing;
    }
    const created: NoteSessionState = {
      notePath,
      chatIds: {},
      turns: [],
      updatedAt: 0,
    };
    this.notes.set(notePath, created);
    return created;
  }
}
