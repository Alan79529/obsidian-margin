import { redactSecrets } from "../core/redaction";
import type {
  TutorBackend,
  TutorErrorCode,
  TutorMessage,
  TutorModel,
  TutorRequest,
  TutorRunHandle,
  TutorStreamEvent,
} from "../core/types";

export interface SelectionRange {
  fromLine: number;
  toLine: number;
}

export interface SelectionSnapshot {
  text: string;
  lineRange?: SelectionRange;
  charCount: number;
}

export interface ContextChipSnapshot {
  notePath: string | null;
  noteTitle: string | null;
  includeNote: boolean;
  selection: SelectionSnapshot | null;
}

export interface EditorContextInput {
  notePath: string | null;
  noteTitle?: string | null;
  selectionText?: string;
  lineRange?: SelectionRange;
  hasEditorFocus: boolean;
  clearSelectionWhenEmpty?: boolean;
}

export interface ThrottledRendererOptions {
  intervalMs?: number;
  render: (markdown: string) => void | Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface FriendlyError {
  code: TutorErrorCode;
  title: string;
  message: string;
}

export type TurnStatus = "streaming" | "done" | "error" | "cancelled";

export interface AssistantTurnState {
  runId: string;
  status: TurnStatus;
  text: string;
  reasoning: string;
  reasoningOpen: boolean;
  reasoningUserToggled: boolean;
  statusMessage: string | null;
  error: FriendlyError | null;
  sessionId?: string;
}

const DEFAULT_THROTTLE_MS = 80;

const FRIENDLY_ERRORS: Record<TutorErrorCode, { title: string; message: string }> = {
  auth: {
    title: "Authentication failed",
    message: "The API key is missing or was rejected. Check the key in Lectio Settings and retry.",
  },
  quota: {
    title: "Quota or billing issue",
    message: "The provider reported insufficient quota or balance. Check the account billing page and retry.",
  },
  "rate-limit": {
    title: "Rate limit exceeded",
    message: "Too many requests were sent. Wait a moment and retry.",
  },
  timeout: {
    title: "Request timed out",
    message: "The tutor did not respond in time. Check the connection and retry.",
  },
  offline: {
    title: "Unable to reach the provider",
    message: "The network request failed. Check the connection and retry.",
  },
  "cli-missing": {
    title: "Cursor CLI not found",
    message: "Lectio could not find the local Cursor CLI. Install it or set the CLI path in Settings.",
  },
  cancelled: {
    title: "Request cancelled",
    message: "The current tutor run was stopped.",
  },
  protocol: {
    title: "Unexpected response",
    message: "The backend returned data Lectio could not parse. Retry, or switch model or backend.",
  },
  unknown: {
    title: "Something went wrong",
    message: "The tutor run failed. Retry, or check Settings if the problem continues.",
  },
};

function cloneSelection(selection: SelectionSnapshot | null): SelectionSnapshot | null {
  if (!selection) {
    return null;
  }
  return {
    text: selection.text,
    lineRange: selection.lineRange
      ? { fromLine: selection.lineRange.fromLine, toLine: selection.lineRange.toLine }
      : undefined,
    charCount: selection.charCount,
  };
}

function cloneChipSnapshot(snapshot: ContextChipSnapshot): ContextChipSnapshot {
  return {
    notePath: snapshot.notePath,
    noteTitle: snapshot.noteTitle,
    includeNote: snapshot.includeNote,
    selection: cloneSelection(snapshot.selection),
  };
}

function snapshotsEqual(left: ContextChipSnapshot, right: ContextChipSnapshot): boolean {
  if (
    left.notePath !== right.notePath ||
    left.noteTitle !== right.noteTitle ||
    left.includeNote !== right.includeNote
  ) {
    return false;
  }
  if (left.selection === null || right.selection === null) {
    return left.selection === right.selection;
  }
  if (
    left.selection.text !== right.selection.text ||
    left.selection.charCount !== right.selection.charCount
  ) {
    return false;
  }
  const leftRange = left.selection.lineRange;
  const rightRange = right.selection.lineRange;
  if (!leftRange || !rightRange) {
    return leftRange === rightRange;
  }
  return leftRange.fromLine === rightRange.fromLine && leftRange.toLine === rightRange.toLine;
}

function createEmptyChipSnapshot(): ContextChipSnapshot {
  return {
    notePath: null,
    noteTitle: null,
    includeNote: true,
    selection: null,
  };
}

function stripStackTraces(text: string): string {
  const match = /^\s*at\s+/m.exec(text);
  if (!match || match.index === undefined) {
    return text;
  }
  return text.slice(0, match.index);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sanitizeErrorText(text: string, extraSecrets?: readonly string[]): string {
  return collapseWhitespace(redactSecrets(stripStackTraces(text), extraSecrets));
}

/**
 * Extract a note title from a vault path by dropping the trailing `.md` suffix.
 */
export function deriveNoteTitle(notePath: string): string {
  const normalized = notePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const filename = segments[segments.length - 1] ?? notePath;
  return filename.endsWith(".md") ? filename.slice(0, -3) : filename;
}

/**
 * Format a selection chip label such as `L12–18 · 240 chars`.
 */
export function formatSelectionLabel(selection: SelectionSnapshot): string {
  const chars = `${selection.charCount} chars`;
  if (!selection.lineRange) {
    return chars;
  }
  const { fromLine, toLine } = selection.lineRange;
  if (fromLine === toLine) {
    return `L${fromLine} · ${chars}`;
  }
  return `L${fromLine}–${toLine} · ${chars}`;
}

/**
 * Holds the last valid note/selection snapshot so chips survive editor focus loss.
 */
export class ContextChipStore {
  private state: ContextChipSnapshot = createEmptyChipSnapshot();
  private readonly listeners = new Set<(snapshot: ContextChipSnapshot) => void>();

  getSnapshot(): ContextChipSnapshot {
    return cloneChipSnapshot(this.state);
  }

  subscribe(listener: (snapshot: ContextChipSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  updateFromEditor(input: EditorContextInput): void {
    if (!input.hasEditorFocus) {
      return;
    }

    const notePath = input.notePath?.trim() ?? "";
    if (notePath.length === 0) {
      return;
    }

    const previous = cloneChipSnapshot(this.state);
    const noteChanged = this.state.notePath !== notePath;
    const noteTitle = input.noteTitle?.trim() || deriveNoteTitle(notePath);
    this.state.notePath = notePath;
    this.state.noteTitle = noteTitle;

    const selectionText = input.selectionText;
    if (typeof selectionText === "string" && selectionText.trim().length > 0) {
      this.state.selection = {
        text: selectionText,
        lineRange: input.lineRange
          ? { fromLine: input.lineRange.fromLine, toLine: input.lineRange.toLine }
          : undefined,
        charCount: selectionText.length,
      };
    } else if (noteChanged || input.clearSelectionWhenEmpty === true) {
      this.state.selection = null;
    }

    this.notifyIfChanged(previous);
  }

  captureNote(notePath: string, noteTitle?: string): void {
    this.updateFromEditor({ notePath, noteTitle, hasEditorFocus: true });
  }

  captureSelection(
    text: string,
    lineRange?: SelectionRange,
    notePath?: string,
    noteTitle?: string,
  ): void {
    if (text.trim().length === 0) {
      return;
    }

    if (typeof notePath === "string" && notePath.trim().length > 0) {
      this.updateFromEditor({
        notePath,
        noteTitle,
        selectionText: text,
        lineRange,
        hasEditorFocus: true,
      });
      return;
    }

    const previous = cloneChipSnapshot(this.state);
    this.state.selection = {
      text,
      lineRange: lineRange ? { fromLine: lineRange.fromLine, toLine: lineRange.toLine } : undefined,
      charCount: text.length,
    };
    if (typeof noteTitle === "string" && noteTitle.trim().length > 0) {
      this.state.noteTitle = noteTitle.trim();
    }
    this.notifyIfChanged(previous);
  }

  onEditorBlur(): void {
    // Preserve the last valid snapshot when the editor loses focus.
  }

  toggleIncludeNote(): boolean {
    this.state.includeNote = !this.state.includeNote;
    this.notifyListeners();
    return this.state.includeNote;
  }

  clearSelection(): void {
    if (this.state.selection === null) {
      return;
    }
    this.state.selection = null;
    this.notifyListeners();
  }

  handleNoteRename(oldPath: string, newPath: string, newTitle?: string): void {
    if (this.state.notePath !== oldPath) {
      return;
    }
    const previous = cloneChipSnapshot(this.state);
    this.state.notePath = newPath;
    this.state.noteTitle = newTitle?.trim() || deriveNoteTitle(newPath);
    this.notifyIfChanged(previous);
  }

  handleNoteDelete(deletedPath: string): void {
    if (this.state.notePath !== deletedPath) {
      return;
    }
    const previous = cloneChipSnapshot(this.state);
    this.state.notePath = null;
    this.state.noteTitle = null;
    this.state.selection = null;
    this.notifyIfChanged(previous);
  }

  reset(): void {
    const previous = cloneChipSnapshot(this.state);
    this.state = createEmptyChipSnapshot();
    this.notifyIfChanged(previous);
  }

  private notifyIfChanged(previous: ContextChipSnapshot): void {
    if (snapshotsEqual(previous, this.state)) {
      return;
    }
    this.notifyListeners();
  }

  private notifyListeners(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

/**
 * Coalesces markdown renders onto a leading/trailing throttle with async re-entrancy safety.
 */
export class ThrottledRenderer {
  private readonly intervalMs: number;
  private readonly render: (markdown: string) => void | Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private latestMarkdown = "";
  private lastRendered: string | null = null;
  private lastRenderAt: number | null = null;
  private dirty = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightPromise: Promise<void> | null = null;

  constructor(options: ThrottledRendererOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_THROTTLE_MS;
    this.render = options.render;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  schedule(markdown: string): void {
    if (this.disposed) {
      return;
    }
    this.latestMarkdown = markdown;
    this.dirty = true;
    this.pump();
  }

  async flush(): Promise<void> {
    if (this.disposed) {
      if (this.inFlightPromise) {
        await this.inFlightPromise;
      }
      return;
    }

    this.cancelTimer();

    while (this.dirty && !this.disposed) {
      if (this.inFlightPromise) {
        await this.inFlightPromise;
        continue;
      }
      await this.startRender();
    }

    if (this.inFlightPromise) {
      await this.inFlightPromise;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  getLastRendered(): string | null {
    return this.lastRendered;
  }

  private pump(): void {
    if (this.disposed || !this.dirty) {
      return;
    }
    if (this.inFlightPromise !== null) {
      return;
    }

    if (this.lastRenderAt === null || this.now() - this.lastRenderAt >= this.intervalMs) {
      void this.startRender();
      return;
    }

    if (this.timer !== null) {
      return;
    }

    const waitMs = Math.max(0, this.intervalMs - (this.now() - this.lastRenderAt));
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.pump();
    }, waitMs);
  }

  private startRender(): Promise<void> {
    this.cancelTimer();
    const markdown = this.latestMarkdown;
    this.dirty = false;
    this.lastRenderAt = this.now();
    this.lastRendered = markdown;

    let renderResult: void | Promise<void>;
    try {
      renderResult = this.render(markdown);
    } catch {
      renderResult = undefined;
    }

    const inFlight = Promise.resolve(renderResult)
      .catch(() => {
        // Keep the renderer usable after a failed paint.
      })
      .finally(() => {
        if (this.inFlightPromise === inFlight) {
          this.inFlightPromise = null;
        }
        if (!this.disposed && this.dirty) {
          this.pump();
        }
      });

    this.inFlightPromise = inFlight;
    return inFlight;
  }

  private cancelTimer(): void {
    if (this.timer === null) {
      return;
    }
    this.clearTimer(this.timer);
    this.timer = null;
  }
}

const MAX_FRIENDLY_ERROR_DETAIL_CHARS = 240;

/**
 * Map a backend error onto a friendly banner with secrets and stack traces removed.
 */
export function formatFriendlyError(
  code: TutorErrorCode,
  rawMessage?: string,
  extraSecrets?: readonly string[],
): FriendlyError {
  const friendly = FRIENDLY_ERRORS[code];
  const sanitizedRaw = rawMessage
    ? sanitizeErrorText(rawMessage, extraSecrets).slice(0, MAX_FRIENDLY_ERROR_DETAIL_CHARS).trim()
    : "";
  const message =
    sanitizedRaw.length > 0 && sanitizedRaw !== friendly.message
      ? `${friendly.message} ${sanitizedRaw}`
      : friendly.message;

  return {
    code,
    title: sanitizeErrorText(friendly.title, extraSecrets),
    message: sanitizeErrorText(message, extraSecrets),
  };
}

export function createAssistantTurnState(runId: string): AssistantTurnState {
  return {
    runId,
    status: "streaming",
    text: "",
    reasoning: "",
    reasoningOpen: false,
    reasoningUserToggled: false,
    statusMessage: null,
    error: null,
  };
}

export function applyStreamEventToTurn(
  state: AssistantTurnState,
  event: TutorStreamEvent,
  extraSecrets?: readonly string[],
): AssistantTurnState {
  if (state.status !== "streaming") {
    return state;
  }

  switch (event.type) {
    case "status":
      return {
        ...state,
        statusMessage: redactSecrets(event.message, extraSecrets),
      };
    case "reasoning-delta":
      return {
        ...state,
        reasoning: state.reasoning + event.text,
        reasoningOpen: state.reasoningUserToggled ? state.reasoningOpen : true,
      };
    case "text-delta":
      return {
        ...state,
        text: state.text + event.text,
        statusMessage: null,
      };
    case "done":
      return {
        ...state,
        status: "done",
        sessionId: event.sessionId ?? state.sessionId,
        reasoningOpen: false,
        statusMessage: null,
      };
    case "error":
      return {
        ...state,
        status: "error",
        error: formatFriendlyError(event.code, event.message, extraSecrets),
        reasoningOpen: false,
        statusMessage: null,
      };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function cancelAssistantTurn(state: AssistantTurnState): AssistantTurnState {
  if (state.status !== "streaming") {
    return state;
  }
  return {
    ...state,
    status: "cancelled",
    reasoningOpen: false,
    statusMessage: null,
  };
}

export function toggleTurnReasoning(state: AssistantTurnState): AssistantTurnState {
  return {
    ...state,
    reasoningOpen: !state.reasoningOpen,
    reasoningUserToggled: true,
  };
}

/**
 * Isolates conversation history and session IDs per `(backendId, notePath)` key
 * and migrates/deletes entries on note rename or deletion.
 */
export class ConversationStore {
  private readonly historyByKey = new Map<string, TutorMessage[]>();
  private readonly sessionIdByKey = new Map<string, string>();

  private static makeKey(backendId: string, notePath: string): string {
    return `${backendId}::${notePath}`;
  }

  getHistory(backendId: string, notePath: string): TutorMessage[] {
    const entries = this.historyByKey.get(ConversationStore.makeKey(backendId, notePath));
    return entries ? entries.map((message) => ({ ...message })) : [];
  }

  appendTurn(
    backendId: string,
    notePath: string,
    userPrompt: string,
    assistantText: string,
  ): void {
    const key = ConversationStore.makeKey(backendId, notePath);
    const existing = this.historyByKey.get(key) ?? [];
    existing.push(
      { role: "user", content: userPrompt },
      { role: "assistant", content: assistantText },
    );
    this.historyByKey.set(key, existing);
  }

  getSessionId(backendId: string, notePath: string): string | undefined {
    if (notePath.length === 0) {
      return undefined;
    }
    return this.sessionIdByKey.get(ConversationStore.makeKey(backendId, notePath));
  }

  setSessionId(backendId: string, notePath: string, sessionId: string): void {
    if (notePath.length === 0 || sessionId.trim().length === 0) {
      return;
    }
    this.sessionIdByKey.set(ConversationStore.makeKey(backendId, notePath), sessionId.trim());
  }

  buildRequestHistory(
    backendId: string,
    notePath: string,
    hasResumedSession: boolean,
  ): TutorMessage[] | undefined {
    if (hasResumedSession) {
      return undefined;
    }
    const history = this.getHistory(backendId, notePath);
    return history.length > 0 ? history : undefined;
  }

  clear(backendId: string, notePath: string): void {
    const key = ConversationStore.makeKey(backendId, notePath);
    this.historyByKey.delete(key);
    this.sessionIdByKey.delete(key);
  }

  handleNoteRename(oldPath: string, newPath: string): void {
    if (oldPath.length === 0 || newPath.length === 0 || oldPath === newPath) {
      return;
    }
    const suffix = `::${oldPath}`;
    for (const [key, value] of Array.from(this.historyByKey.entries())) {
      if (key.endsWith(suffix)) {
        const backendId = key.slice(0, key.length - suffix.length);
        this.historyByKey.delete(key);
        this.historyByKey.set(ConversationStore.makeKey(backendId, newPath), value);
      }
    }
    for (const [key, value] of Array.from(this.sessionIdByKey.entries())) {
      if (key.endsWith(suffix)) {
        const backendId = key.slice(0, key.length - suffix.length);
        this.sessionIdByKey.delete(key);
        this.sessionIdByKey.set(ConversationStore.makeKey(backendId, newPath), value);
      }
    }
  }

  handleNoteDelete(deletedPath: string): void {
    if (deletedPath.length === 0) {
      return;
    }
    const suffix = `::${deletedPath}`;
    for (const key of Array.from(this.historyByKey.keys())) {
      if (key.endsWith(suffix)) {
        this.historyByKey.delete(key);
      }
    }
    for (const key of Array.from(this.sessionIdByKey.keys())) {
      if (key.endsWith(suffix)) {
        this.sessionIdByKey.delete(key);
      }
    }
  }
}

export interface ModelDiscoveryState {
  backendId: string;
  models: TutorModel[];
  activeModelId: string;
  isLoading: boolean;
  errorMessage: string | null;
}

/**
 * Pure async model-discovery coordinator preventing stale backend-switch races.
 */
export class ModelDiscoveryController {
  private state: ModelDiscoveryState = {
    backendId: "",
    models: [],
    activeModelId: "",
    isLoading: false,
    errorMessage: null,
  };
  private loadSeq = 0;
  private disposed = false;

  getState(): ModelDiscoveryState {
    return {
      ...this.state,
      models: this.state.models.map((model) => ({ ...model })),
    };
  }

  selectModel(modelId: string): void {
    this.state = {
      ...this.state,
      activeModelId: modelId,
    };
  }

  async loadForBackend(
    backend: TutorBackend | undefined,
    savedModelId?: string,
    onStateChange?: (state: ModelDiscoveryState) => void,
  ): Promise<ModelDiscoveryState> {
    const seq = ++this.loadSeq;

    if (!backend) {
      this.state = {
        backendId: "",
        models: [],
        activeModelId: "",
        isLoading: false,
        errorMessage: "No backend available",
      };
      const snapshot = this.getState();
      onStateChange?.(snapshot);
      return snapshot;
    }

    // Immediately clear previous backend's activeModelId so it can never leak into a new backend.
    this.state = {
      backendId: backend.id,
      models: [],
      activeModelId: "",
      isLoading: true,
      errorMessage: null,
    };
    onStateChange?.(this.getState());

    try {
      const models = await backend.listModels();
      if (this.disposed || seq !== this.loadSeq) {
        return this.getState();
      }
      const matchedSaved =
        savedModelId && models.some((model) => model.id === savedModelId)
          ? savedModelId
          : undefined;
      this.state = {
        backendId: backend.id,
        models: models.map((model) => ({ ...model })),
        activeModelId: matchedSaved ?? models[0]?.id ?? "",
        isLoading: false,
        errorMessage: null,
      };
      const snapshot = this.getState();
      onStateChange?.(snapshot);
      return snapshot;
    } catch {
      if (this.disposed || seq !== this.loadSeq) {
        return this.getState();
      }
      const trimmedSaved = savedModelId?.trim() ?? "";
      this.state = {
        backendId: backend.id,
        models: [],
        activeModelId: trimmedSaved,
        isLoading: false,
        errorMessage: trimmedSaved.length > 0 ? null : "Default model (unavailable)",
      };
      const snapshot = this.getState();
      onStateChange?.(snapshot);
      return snapshot;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.loadSeq += 1;
  }
}

export interface RunExecutionCallbacks {
  onStateChange: (state: AssistantTurnState) => void;
  onTextDelta?: (fullText: string) => void;
  onDone?: (state: AssistantTurnState) => Promise<void> | void;
  onError?: (state: AssistantTurnState) => Promise<void> | void;
}

export interface RunStartParams {
  runId: string;
  backend: TutorBackend;
  request: TutorRequest;
  extraSecrets?: readonly string[];
  callbacks: RunExecutionCallbacks;
}

interface InternalActiveRun {
  runId: string;
  token: number;
  handle: TutorRunHandle | null;
  state: AssistantTurnState;
  callbacks: RunExecutionCallbacks;
  aborted: boolean;
}

/**
 * Pure concurrent run-lifecycle controller enforcing single active run,
 * abort-during-start safety, late-token suppression, and clean disposal.
 */
export class RunLifecycleController {
  private activeRun: InternalActiveRun | null = null;
  private tokenCounter = 0;
  private disposed = false;

  isStreaming(): boolean {
    return this.activeRun !== null;
  }

  getActiveRunId(): string | null {
    return this.activeRun?.runId ?? null;
  }

  async startRun(params: RunStartParams): Promise<AssistantTurnState | null> {
    if (this.disposed || this.activeRun !== null) {
      return null;
    }

    const token = ++this.tokenCounter;
    const currentRun: InternalActiveRun = {
      runId: params.runId,
      token,
      handle: null,
      state: createAssistantTurnState(params.runId),
      callbacks: params.callbacks,
      aborted: false,
    };
    this.activeRun = currentRun;
    params.callbacks.onStateChange(currentRun.state);

    let handle: TutorRunHandle;
    try {
      handle = await params.backend.start(params.request);
    } catch (error) {
      if (!this.disposed && !currentRun.aborted && this.activeRun?.token === token) {
        const raw = error instanceof Error ? error.message : String(error);
        currentRun.state = applyStreamEventToTurn(
          currentRun.state,
          { type: "error", code: "unknown", message: raw },
          params.extraSecrets,
        );
        params.callbacks.onStateChange(currentRun.state);
        await params.callbacks.onError?.(currentRun.state);
      }
      if (this.activeRun?.token === token) {
        this.activeRun = null;
      }
      return currentRun.state;
    }

    currentRun.handle = handle;

    if (this.disposed || currentRun.aborted || this.activeRun?.token !== token) {
      try {
        await handle.abort();
      } catch {
        // Best-effort abort when cancelled while backend.start() was still in-flight.
      }
      return currentRun.state;
    }

    try {
      for await (const event of handle.events) {
        if (this.disposed || currentRun.aborted || this.activeRun?.token !== token) {
          break;
        }

        currentRun.state = applyStreamEventToTurn(
          currentRun.state,
          event,
          params.extraSecrets,
        );
        params.callbacks.onStateChange(currentRun.state);

        if (event.type === "text-delta") {
          params.callbacks.onTextDelta?.(currentRun.state.text);
        } else if (event.type === "done") {
          await params.callbacks.onDone?.(currentRun.state);
        } else if (event.type === "error") {
          await params.callbacks.onError?.(currentRun.state);
        }
      }

      if (
        !this.disposed &&
        !currentRun.aborted &&
        this.activeRun?.token === token &&
        currentRun.state.status === "streaming"
      ) {
        currentRun.state = applyStreamEventToTurn(
          currentRun.state,
          { type: "done" },
          params.extraSecrets,
        );
        params.callbacks.onStateChange(currentRun.state);
        await params.callbacks.onDone?.(currentRun.state);
      }
    } catch (error) {
      if (!this.disposed && !currentRun.aborted && this.activeRun?.token === token) {
        const raw = error instanceof Error ? error.message : String(error);
        currentRun.state = applyStreamEventToTurn(
          currentRun.state,
          { type: "error", code: "unknown", message: raw },
          params.extraSecrets,
        );
        params.callbacks.onStateChange(currentRun.state);
        await params.callbacks.onError?.(currentRun.state);
      }
    } finally {
      if (this.activeRun?.token === token) {
        this.activeRun = null;
      }
    }

    return currentRun.state;
  }

  async abortActiveRun(): Promise<void> {
    const run = this.activeRun;
    if (!run) {
      return;
    }
    run.aborted = true;
    this.activeRun = null;
    run.state = cancelAssistantTurn(run.state);
    run.callbacks.onStateChange(run.state);

    if (run.handle) {
      try {
        await run.handle.abort();
      } catch {
        // Best-effort abort; controller state is already idle.
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.abortActiveRun();
  }
}
