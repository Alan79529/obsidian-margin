import type { TutorErrorCode, TutorStreamEvent } from "../core/types";
import { redactSecrets } from "../backends/openai/redaction";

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
