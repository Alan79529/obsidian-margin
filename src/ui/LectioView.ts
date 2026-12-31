import { Component, ItemView, MarkdownRenderer, Notice, setIcon, WorkspaceLeaf } from "obsidian";
import { LEARNING_MODES, getLearningMode } from "../core/modes";
import type { BackendRegistry, DistilledCard, LearningModeId, TutorBackend } from "../core/types";
import {
  type WrittenCardResult,
  buildDistillationPrompt,
  parseDistilledCards,
} from "../storage/cards";
import { type SessionStore, normalizeNotePath } from "../storage/sessions";
import type { LectioSettings } from "../storage/settings";
import {
  ActiveRunTargetTracker,
  DistillationLifecycleController,
  isPathWithinScope,
  rewriteScopedPath,
} from "./sessionLifecycle";
import {
  type AssistantTurnState,
  type ContextChipSnapshot,
  type ContextChipStore,
  type FriendlyError,
  ModelDiscoveryController,
  type ModelDiscoveryState,
  RunLifecycleController,
  ThrottledRenderer,
  createAssistantTurnState,
  formatFriendlyError,
  formatSelectionLabel,
  toggleTurnReasoning,
} from "./contextState";

export const VIEW_TYPE_LECTIO = "lectio-sidebar";

const RENDER_THROTTLE_MS = 80;
const COPY_FEEDBACK_MS = 1500;
const MAX_COMPOSER_HEIGHT_PX = 160;

const MODE_QUICK_PROMPTS: Record<LearningModeId, string> = {
  plain: "请用白话把当前内容讲透。",
  socratic: "请用反问一步步考考我是否真的理解。",
  "guard-break": "如果删掉这里的关键守卫或边界条件，哪里会崩？",
};

export interface LectioViewHost {
  readonly registry: BackendRegistry;
  readonly contextStore: ContextChipStore;
  readonly sessionStore: SessionStore;
  getSettings(): LectioSettings;
  getConfiguredSecrets(): string[];
  getExtraDirs(backend: TutorBackend): string[];
  readNoteBody(notePath: string): Promise<string>;
  rememberModel(backendId: string, modelId: string): Promise<void>;
  persistSessions(): Promise<void>;
  writeDistilledCards(cards: readonly DistilledCard[]): Promise<WrittenCardResult[]>;
  openVaultFile?(vaultPath: string): Promise<void>;
}

interface UserTranscriptEntry {
  kind: "user";
  mode: LearningModeId;
  prompt: string;
}

interface AssistantTranscriptEntry {
  kind: "assistant";
  sourcePath: string;
  mode: LearningModeId;
  userPrompt: string;
  state: AssistantTurnState;
  rootEl: HTMLElement;
  reasoningEl: HTMLDetailsElement;
  reasoningSummaryTextEl: HTMLElement;
  reasoningBodyEl: HTMLElement;
  statusEl: HTMLElement;
  statusTextEl: HTMLElement;
  bodyEl: HTMLElement;
  cancelledEl: HTMLElement;
  footerEl: HTMLElement;
  copyBtnEl: HTMLButtonElement;
  actionsSlotEl: HTMLElement;
  distillBtnEl: HTMLButtonElement;
  distillContainerEl: HTMLElement;
  renderComponent: Component | null;
  renderer: ThrottledRenderer;
}

interface EditableCardDraft {
  card: DistilledCard;
  selected: boolean;
  title: string;
  body: string;
}

type TranscriptEntry = UserTranscriptEntry | AssistantTranscriptEntry;

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy fallback.
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Right-sidebar Obsidian ItemView for Lectio.
 * Talks exclusively to `BackendRegistry`, `TutorBackend`, `TutorStreamEvent`, and capability flags.
 */
export class LectioView extends ItemView {
  private readonly host: LectioViewHost;
  private readonly modelDiscovery = new ModelDiscoveryController();
  private readonly runController = new RunLifecycleController();
  private readonly distillController = new RunLifecycleController();
  private readonly runTargetTracker = new ActiveRunTargetTracker();
  private readonly distillLifecycle = new DistillationLifecycleController();
  private readonly copyTimers = new Set<number>();

  private activeBackendId = "";
  private activeMode: LearningModeId = "plain";
  private transcriptNotePath = "";
  private entries: TranscriptEntry[] = [];
  private activeAssistantEntry: AssistantTranscriptEntry | null = null;
  private activeDistillEntry: AssistantTranscriptEntry | null = null;
  private activeDistillPanelEntry: AssistantTranscriptEntry | null = null;
  private isPreparingRun = false;
  private isPreparingDistill = false;
  private runCounter = 0;
  private activeError: FriendlyError | null = null;
  private isClosed = false;

  private unsubscribeContext: (() => void) | null = null;

  // DOM references
  private rootEl!: HTMLElement;
  private backendSelectEl!: HTMLSelectElement;
  private modelSelectEl!: HTMLSelectElement;
  private refreshModelsBtnEl!: HTMLButtonElement;
  private newChatBtnEl!: HTMLButtonElement;
  private contextBarEl!: HTMLElement;
  private modeButtons = new Map<LearningModeId, HTMLButtonElement>();
  private transcriptEl!: HTMLElement;
  private errorBannerEl!: HTMLElement;
  private composerInputEl!: HTMLTextAreaElement;
  private sendBtnEl!: HTMLButtonElement;
  private stopBtnEl!: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, host: LectioViewHost) {
    super(leaf);
    this.host = host;
  }

  override getViewType(): string {
    return VIEW_TYPE_LECTIO;
  }

  override getDisplayText(): string {
    return "Lectio";
  }

  override getIcon(): string {
    return "book-open";
  }

  override async onOpen(): Promise<void> {
    this.isClosed = false;
    this.contentEl.empty();
    this.contentEl.addClass("lectio-view-container");

    this.buildLayout();

    const defaultBackend = this.safeGetDefaultBackend();
    this.activeBackendId = defaultBackend?.id ?? "";
    this.renderBackendOptions();
    const initialSnapshot = this.host.contextStore.getSnapshot();
    this.renderContextChips(initialSnapshot);
    this.renderModeSelection();
    this.renderErrorBanner();
    this.restoreTranscriptForNote(initialSnapshot.notePath);
    this.syncComposerControls();

    this.unsubscribeContext = this.host.contextStore.subscribe((snapshot) => {
      this.renderContextChips(snapshot);
      const nextNorm = normalizeNotePath(snapshot.notePath ?? "");
      if (
        nextNorm !== this.transcriptNotePath &&
        !this.isBusyStreaming() &&
        !this.isDistilling()
      ) {
        this.restoreTranscriptForNote(snapshot.notePath);
      }
    });

    await this.loadModelsForActiveBackend();
  }

  override async onClose(): Promise<void> {
    this.isClosed = true;
    this.unsubscribeContext?.();
    this.unsubscribeContext = null;
    this.clearCopyTimers();
    this.modelDiscovery.dispose();
    this.distillLifecycle.close();
    await this.abortActiveRun();
    await this.runController.dispose();
    await this.distillController.dispose();
    this.disposeTranscriptEntries();
  }

  /**
   * Called by the plugin when settings are updated in SettingsTab.
   */
  async onSettingsUpdated(options?: { refreshModels?: boolean }): Promise<void> {
    if (this.isClosed || !this.backendSelectEl) {
      return;
    }
    const previousBackendId = this.activeBackendId;
    const existing = this.host.registry.get(this.activeBackendId);
    if (!existing) {
      this.activeBackendId = this.safeGetDefaultBackend()?.id ?? "";
    }
    this.renderBackendOptions();
    this.renderContextChips(this.host.contextStore.getSnapshot());

    const backendChanged = previousBackendId !== this.activeBackendId;
    if (
      (options?.refreshModels === true || backendChanged) &&
      !this.isBusyStreaming() &&
      !this.isDistilling()
    ) {
      await this.loadModelsForActiveBackend();
    }
  }

  /**
   * Update active transcript, in-flight run target, and distillation source paths on rename.
   */
  handleNoteRename(oldPath: string, newPath: string): void {
    const oldNorm = normalizeNotePath(oldPath);
    const newNorm = normalizeNotePath(newPath);
    if (oldNorm.length === 0 || newNorm.length === 0 || oldNorm === newNorm) {
      return;
    }

    this.runTargetTracker.handleRename(oldNorm, newNorm);
    this.distillLifecycle.handleRename(oldNorm, newNorm);

    if (this.transcriptNotePath.length > 0) {
      this.transcriptNotePath = rewriteScopedPath(this.transcriptNotePath, oldNorm, newNorm);
    }
    for (const entry of this.entries) {
      if (entry.kind === "assistant" && entry.sourcePath.length > 0) {
        entry.sourcePath = rewriteScopedPath(entry.sourcePath, oldNorm, newNorm);
      }
    }
  }

  /**
   * Suppress stale session persistence / distillation and clear idle transcript on delete.
   */
  handleNoteDelete(deletedPath: string): void {
    const delNorm = normalizeNotePath(deletedPath);
    if (delNorm.length === 0) {
      return;
    }

    this.runTargetTracker.handleDelete(delNorm);
    this.distillLifecycle.handleDelete(delNorm);

    if (
      isPathWithinScope(this.transcriptNotePath, delNorm) &&
      !this.isBusyStreaming() &&
      !this.isDistilling()
    ) {
      this.distillLifecycle.close();
      this.activeDistillPanelEntry = null;
      this.disposeTranscriptEntries();
      this.entries = [];
      this.transcriptNotePath = "";
      this.transcriptEl?.empty();
      this.renderEmptyStateIfNeeded();
      this.syncComposerControls();
    }
  }

  /**
   * Trigger a learning mode from commands or UI.
   */
  async triggerMode(modeId: LearningModeId): Promise<void> {
    this.activeMode = modeId;
    this.renderModeSelection();
    if (this.isBusyStreaming() || this.isDistilling() || this.modelDiscovery.getState().isLoading) {
      return;
    }
    const snapshot = this.host.contextStore.getSnapshot();
    const hasContext = Boolean(snapshot.notePath || snapshot.selection);
    const currentInput = this.composerInputEl?.value.trim() ?? "";
    if (currentInput.length === 0 && hasContext) {
      await this.submitPrompt(MODE_QUICK_PROMPTS[modeId]);
      return;
    }
    this.composerInputEl?.focus();
  }

  /**
   * Abort any in-flight tutor or distillation run cleanly.
   */
  async abortActiveRun(): Promise<void> {
    const entry = this.activeAssistantEntry;
    this.isPreparingRun = false;
    await this.runController.abortActiveRun();
    if (entry) {
      await entry.renderer.flush();
      entry.renderer.dispose();
      if (this.activeAssistantEntry === entry) {
        this.activeAssistantEntry = null;
      }
    }
    await this.abortDistillation();
    if (!this.isClosed) {
      this.syncComposerControls();
    }
  }

  private async abortDistillation(): Promise<void> {
    const distillEntry = this.activeDistillEntry ?? this.activeDistillPanelEntry;
    this.isPreparingDistill = false;
    this.distillLifecycle.cancelDistill();
    await this.distillController.abortActiveRun();
    if (this.activeDistillEntry === distillEntry) {
      this.activeDistillEntry = null;
    }
    if (this.activeDistillPanelEntry === distillEntry) {
      this.activeDistillPanelEntry = null;
    }
    if (distillEntry && !this.isClosed && distillEntry.distillContainerEl.isConnected) {
      distillEntry.distillContainerEl.empty();
      distillEntry.distillContainerEl.style.display = "none";
    }
    if (!this.isClosed) {
      this.syncComposerControls();
    }
  }

  // ── Layout construction ──────────────────────────────────────────────────────

  private buildLayout(): void {
    this.rootEl = this.contentEl.createDiv({ cls: "lectio-root" });

    // 1. Compact Header
    const headerEl = this.rootEl.createDiv({ cls: "lectio-header" });
    const headerTopEl = headerEl.createDiv({ cls: "lectio-header-top" });

    const brandEl = headerTopEl.createDiv({ cls: "lectio-brand" });
    const brandIconEl = brandEl.createSpan({ cls: "lectio-brand-icon" });
    setIcon(brandIconEl, "book-open");
    brandEl.createSpan({ cls: "lectio-title", text: "Lectio" });
    brandEl.createSpan({ cls: "lectio-subtitle", text: "页边伴读" });

    const headerActionsEl = headerTopEl.createDiv({ cls: "lectio-header-actions" });
    this.newChatBtnEl = headerActionsEl.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "New chat", title: "New chat" },
    });
    setIcon(this.newChatBtnEl, "square-pen");
    this.newChatBtnEl.addEventListener("click", () => {
      void this.clearConversation();
    });

    const controlsEl = headerEl.createDiv({ cls: "lectio-controls" });
    const backendWrapEl = controlsEl.createDiv({
      cls: "lectio-select-wrap lectio-select-wrap-backend",
    });
    this.backendSelectEl = backendWrapEl.createEl("select", {
      cls: "lectio-select",
      attr: { "aria-label": "Backend" },
    });
    this.backendSelectEl.addEventListener("change", () => {
      if (this.isBusyStreaming() || this.isDistilling()) {
        this.backendSelectEl.value = this.activeBackendId;
        return;
      }
      this.activeBackendId = this.backendSelectEl.value;
      this.renderContextChips(this.host.contextStore.getSnapshot());
      void this.loadModelsForActiveBackend();
    });

    const modelWrapEl = controlsEl.createDiv({
      cls: "lectio-select-wrap lectio-select-wrap-model",
    });
    this.modelSelectEl = modelWrapEl.createEl("select", {
      cls: "lectio-select",
      attr: { "aria-label": "Model" },
    });
    this.modelSelectEl.addEventListener("change", () => {
      const selected = this.modelSelectEl.value;
      this.modelDiscovery.selectModel(selected);
      if (this.activeBackendId && selected) {
        void this.host.rememberModel(this.activeBackendId, selected);
      }
    });

    this.refreshModelsBtnEl = controlsEl.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "Refresh models", title: "Refresh models" },
    });
    setIcon(this.refreshModelsBtnEl, "refresh-cw");
    this.refreshModelsBtnEl.addEventListener("click", () => {
      if (this.isBusyStreaming() || this.isDistilling()) {
        return;
      }
      void this.loadModelsForActiveBackend();
    });

    // 2. Context Chip Bar
    this.contextBarEl = this.rootEl.createDiv({ cls: "lectio-context-bar" });

    // 3. Learning Mode Row
    const modeRowEl = this.rootEl.createDiv({ cls: "lectio-mode-row" });
    this.modeButtons.clear();
    for (const mode of LEARNING_MODES) {
      const btn = modeRowEl.createEl("button", {
        cls: "lectio-mode-pill",
        text: mode.label,
        attr: {
          type: "button",
          title: mode.shortDescription,
          "aria-pressed": "false",
          "data-mode": mode.id,
        },
      });
      btn.addEventListener("click", () => {
        void this.handleModeClick(mode.id);
      });
      this.modeButtons.set(mode.id, btn);
    }

    // 4. Transcript
    this.transcriptEl = this.rootEl.createDiv({ cls: "lectio-transcript" });

    // 5. Friendly Error Banner (hidden when no error)
    this.errorBannerEl = this.rootEl.createDiv({ cls: "lectio-error-banner" });
    this.errorBannerEl.style.display = "none";

    // 6. Composer
    const composerWrapEl = this.rootEl.createDiv({ cls: "lectio-composer-wrap" });
    const composerBoxEl = composerWrapEl.createDiv({ cls: "lectio-composer-box" });

    this.composerInputEl = composerBoxEl.createEl("textarea", {
      cls: "lectio-composer-input",
      attr: {
        rows: "1",
        placeholder: "Ask about this note… (Enter to send, Shift+Enter for newline)",
        "aria-label": "Tutor prompt",
      },
    });
    this.composerInputEl.addEventListener("input", () => {
      this.autoResizeComposer();
      this.syncComposerControls();
    });
    this.composerInputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.handleSendClick();
      }
    });

    const composerBarEl = composerBoxEl.createDiv({ cls: "lectio-composer-bar" });
    composerBarEl.createSpan({
      cls: "lectio-composer-hint",
      text: "Enter to send · Shift+Enter newline",
    });

    const composerActionsEl = composerBarEl.createDiv({ cls: "lectio-composer-actions" });

    this.sendBtnEl = composerActionsEl.createEl("button", {
      cls: "lectio-btn-primary",
      attr: { type: "button", "aria-label": "Send" },
    });
    const sendIcon = this.sendBtnEl.createSpan();
    setIcon(sendIcon, "arrow-up");
    this.sendBtnEl.createSpan({ text: "Send" });
    this.sendBtnEl.addEventListener("click", () => {
      void this.handleSendClick();
    });

    this.stopBtnEl = composerActionsEl.createEl("button", {
      cls: "lectio-btn-stop",
      attr: { type: "button", "aria-label": "Stop" },
    });
    const stopIcon = this.stopBtnEl.createSpan();
    setIcon(stopIcon, "square");
    this.stopBtnEl.createSpan({ text: "Stop" });
    this.stopBtnEl.style.display = "none";
    this.stopBtnEl.addEventListener("click", () => {
      void this.abortActiveRun();
    });
  }

  // ── Backend & Model Discovery ────────────────────────────────────────────────

  private safeGetDefaultBackend(): TutorBackend | undefined {
    try {
      return this.host.registry.getDefault();
    } catch {
      return this.host.registry.list()[0];
    }
  }

  private getActiveBackend(): TutorBackend | undefined {
    return this.host.registry.get(this.activeBackendId) ?? this.safeGetDefaultBackend();
  }

  private isBusyStreaming(): boolean {
    return this.isPreparingRun || this.runController.isStreaming();
  }

  private isDistilling(): boolean {
    return (
      this.isPreparingDistill ||
      this.distillController.isStreaming() ||
      this.distillLifecycle.isBusy()
    );
  }

  private persistSessionsSafely(): void {
    void this.host.persistSessions().catch(() => {
      // Non-fatal background persistence error; keep UI responsive.
    });
  }

  private renderBackendOptions(): void {
    const backends = this.host.registry.list();
    this.backendSelectEl.empty();

    for (const backend of backends) {
      const option = this.backendSelectEl.createEl("option", {
        value: backend.id,
        text: backend.displayName,
      });
      if (backend.id === this.activeBackendId) {
        option.selected = true;
      }
    }

    const active = this.getActiveBackend();
    if (active) {
      this.activeBackendId = active.id;
      this.backendSelectEl.value = active.id;
      this.refreshModelsBtnEl.style.display = active.capabilities.modelDiscovery ? "" : "none";
    } else {
      this.refreshModelsBtnEl.style.display = "none";
    }
  }

  private async loadModelsForActiveBackend(): Promise<void> {
    const backend = this.getActiveBackend();
    const savedModelId = backend
      ? this.host.getSettings().selectedModelByBackend[backend.id]
      : undefined;

    this.refreshModelsBtnEl.style.display = backend?.capabilities.modelDiscovery ? "" : "none";
    await this.modelDiscovery.loadForBackend(backend, savedModelId, (state) => {
      if (!this.isClosed) {
        this.renderModelDiscoveryState(state);
      }
    });
  }

  private renderModelDiscoveryState(state: ModelDiscoveryState): void {
    this.modelSelectEl.empty();

    this.refreshModelsBtnEl.toggleClass("is-loading", state.isLoading);

    if (state.isLoading) {
      this.modelSelectEl.createEl("option", { value: "", text: "Loading models…" });
      this.syncComposerControls();
      return;
    }

    if (state.models.length === 0) {
      this.modelSelectEl.createEl("option", {
        value: state.activeModelId,
        text: state.activeModelId || state.errorMessage || "Default model",
      });
      this.syncComposerControls();
      return;
    }

    for (const model of state.models) {
      const option = this.modelSelectEl.createEl("option", {
        value: model.id,
        text: model.label || model.id,
      });
      if (model.id === state.activeModelId) {
        option.selected = true;
      }
    }
    this.modelSelectEl.value = state.activeModelId;
    this.syncComposerControls();
  }

  // ── Context Chips & Learning Mode Row ────────────────────────────────────────

  private renderContextChips(snapshot: ContextChipSnapshot): void {
    if (!this.contextBarEl) {
      return;
    }
    this.contextBarEl.empty();

    if (snapshot.notePath) {
      const noteChip = this.contextBarEl.createEl("button", {
        cls: `lectio-chip lectio-chip-note ${snapshot.includeNote ? "is-active" : "is-excluded"}`,
        attr: {
          type: "button",
          "aria-pressed": String(snapshot.includeNote),
          title: snapshot.includeNote
            ? `Active note attached: ${snapshot.notePath} (click to exclude full note)`
            : `Note excluded: ${snapshot.notePath} (click to include full note)`,
        },
      });
      const iconEl = noteChip.createSpan({ cls: "lectio-chip-icon" });
      setIcon(iconEl, "file-text");
      noteChip.createSpan({
        cls: "lectio-chip-label",
        text: snapshot.noteTitle ?? snapshot.notePath,
      });
      noteChip.addEventListener("click", () => {
        this.host.contextStore.toggleIncludeNote();
      });
    } else {
      const emptyChip = this.contextBarEl.createDiv({ cls: "lectio-chip lectio-chip-empty" });
      const iconEl = emptyChip.createSpan({ cls: "lectio-chip-icon" });
      setIcon(iconEl, "file-text");
      emptyChip.createSpan({
        cls: "lectio-chip-label",
        text: "Open a note to attach context",
      });
    }

    if (snapshot.selection) {
      const selChip = this.contextBarEl.createDiv({
        cls: "lectio-chip lectio-chip-selection",
        attr: { title: snapshot.selection.text.slice(0, 200) },
      });
      const selIcon = selChip.createSpan({ cls: "lectio-chip-icon" });
      setIcon(selIcon, "text-select");
      selChip.createSpan({
        cls: "lectio-chip-label",
        text: formatSelectionLabel(snapshot.selection),
      });

      const clearBtn = selChip.createEl("button", {
        cls: "lectio-chip-clear",
        attr: { type: "button", "aria-label": "Clear selection", title: "Clear selection" },
      });
      setIcon(clearBtn, "x");
      clearBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        this.host.contextStore.clearSelection();
      });
    }

    const backend = this.getActiveBackend();
    if (backend?.capabilities.addDir) {
      const extraDirs = this.host.getExtraDirs(backend);
      if (extraDirs.length > 0) {
        const badge = this.contextBarEl.createDiv({
          cls: "lectio-chip lectio-chip-badge",
          attr: {
            title: `Read-only external directories enabled (--mode ask):\n${extraDirs.join("\n")}`,
          },
        });
        const badgeIcon = badge.createSpan({ cls: "lectio-chip-icon" });
        setIcon(badgeIcon, "folder-lock");
        badge.createSpan({
          cls: "lectio-chip-label",
          text: `Read-only +${extraDirs.length} ${extraDirs.length === 1 ? "dir" : "dirs"}`,
        });
      }
    }
  }

  private renderModeSelection(): void {
    for (const [modeId, btn] of this.modeButtons) {
      const isActive = modeId === this.activeMode;
      btn.toggleClass("is-active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    }
  }

  private async handleModeClick(modeId: LearningModeId): Promise<void> {
    this.activeMode = modeId;
    this.renderModeSelection();

    if (this.isBusyStreaming() || this.isDistilling() || this.modelDiscovery.getState().isLoading) {
      return;
    }

    const currentInput = this.composerInputEl.value.trim();
    const snapshot = this.host.contextStore.getSnapshot();
    if (currentInput.length === 0 && (snapshot.notePath || snapshot.selection)) {
      await this.submitPrompt(MODE_QUICK_PROMPTS[modeId]);
    }
  }

  // ── Transcript & Streaming ───────────────────────────────────────────────────

  private renderEmptyStateIfNeeded(): void {
    if (this.entries.length > 0) {
      return;
    }
    this.transcriptEl.empty();
    const emptyEl = this.transcriptEl.createDiv({ cls: "lectio-empty-state" });
    const iconWrap = emptyEl.createDiv({ cls: "lectio-empty-icon" });
    setIcon(iconWrap, "book-open");
    emptyEl.createEl("h4", { cls: "lectio-empty-title", text: "Lectio · 页边伴读" });
    emptyEl.createEl("p", {
      cls: "lectio-empty-desc",
      text: "Select a passage or keep any note open, then choose a learning mode or ask a question below.",
    });
  }

  private clearEmptyState(): void {
    const emptyEl = this.transcriptEl.querySelector(".lectio-empty-state");
    emptyEl?.remove();
  }

  private appendUserMessage(mode: LearningModeId, prompt: string, scroll = true): void {
    this.clearEmptyState();
    const entry: UserTranscriptEntry = { kind: "user", mode, prompt };
    this.entries.push(entry);

    const card = this.transcriptEl.createDiv({ cls: "lectio-msg lectio-msg-user" });
    const meta = card.createDiv({ cls: "lectio-msg-user-meta" });
    meta.createSpan({ cls: "lectio-msg-mode-tag", text: getLearningMode(mode).label });
    card.createEl("p", { cls: "lectio-msg-user-text", text: prompt });
    if (scroll) {
      this.scrollTranscriptToBottom(true);
    }
  }

  private createAssistantMessage(
    runId: string,
    sourcePath: string,
    mode: LearningModeId,
    userPrompt: string,
    scroll = true,
  ): AssistantTranscriptEntry {
    this.clearEmptyState();
    const rootEl = this.transcriptEl.createDiv({ cls: "lectio-msg lectio-msg-assistant" });

    const reasoningEl = rootEl.createEl("details", { cls: "lectio-reasoning" });
    reasoningEl.style.display = "none";
    const summaryEl = reasoningEl.createEl("summary", { cls: "lectio-reasoning-summary" });
    const chevronEl = summaryEl.createSpan({ cls: "lectio-reasoning-chevron" });
    setIcon(chevronEl, "chevron-right");
    const reasoningSummaryTextEl = summaryEl.createSpan({ text: "Thinking…" });
    const reasoningBodyEl = reasoningEl.createDiv({ cls: "lectio-reasoning-body" });

    const statusEl = rootEl.createDiv({ cls: "lectio-status-line" });
    statusEl.createSpan({ cls: "lectio-pulse-dot" });
    const statusTextEl = statusEl.createSpan({ text: "Thinking…" });

    const bodyEl = rootEl.createDiv({ cls: "lectio-msg-body markdown-rendered" });

    const cancelledEl = rootEl.createDiv({
      cls: "lectio-msg-cancelled",
      text: "Stopped",
    });
    cancelledEl.style.display = "none";

    const footerEl = rootEl.createDiv({ cls: "lectio-msg-footer" });
    footerEl.style.display = "none";
    const leftActionsEl = footerEl.createDiv({ cls: "lectio-msg-actions-left" });
    const copyBtnEl = leftActionsEl.createEl("button", {
      cls: "lectio-subtle-btn",
      attr: { type: "button", "aria-label": "Copy response", title: "Copy response" },
    });
    const copyIcon = copyBtnEl.createSpan();
    setIcon(copyIcon, "copy");
    copyBtnEl.createSpan({ text: "Copy" });

    const actionsSlotEl = footerEl.createDiv({
      cls: "lectio-msg-actions-slot",
      attr: { "data-slot": "assistant-actions" },
    });

    const distillBtnEl = actionsSlotEl.createEl("button", {
      cls: "lectio-subtle-btn lectio-distill-btn",
      attr: { type: "button", "aria-label": "沉淀卡片", title: "将本次讨论提炼为 1–3 张原子卡片" },
    });
    const distillIcon = distillBtnEl.createSpan();
    setIcon(distillIcon, "layers");
    distillBtnEl.createSpan({ text: "沉淀卡片" });

    const distillContainerEl = rootEl.createDiv({ cls: "lectio-distill-container" });
    distillContainerEl.style.display = "none";

    const entry: AssistantTranscriptEntry = {
      kind: "assistant",
      sourcePath,
      mode,
      userPrompt,
      state: createAssistantTurnState(runId),
      rootEl,
      reasoningEl,
      reasoningSummaryTextEl,
      reasoningBodyEl,
      statusEl,
      statusTextEl,
      bodyEl,
      cancelledEl,
      footerEl,
      copyBtnEl,
      actionsSlotEl,
      distillBtnEl,
      distillContainerEl,
      renderComponent: null,
      renderer: new ThrottledRenderer({
        intervalMs: RENDER_THROTTLE_MS,
        render: (markdown) => this.renderAssistantMarkdown(entry, markdown),
      }),
    };

    summaryEl.addEventListener("click", (event) => {
      event.preventDefault();
      entry.state = toggleTurnReasoning(entry.state);
      entry.reasoningEl.open = entry.state.reasoningOpen;
    });

    copyBtnEl.addEventListener("click", () => {
      const content = entry.state.text;
      if (!content) {
        return;
      }
      void copyTextToClipboard(content).then((ok) => {
        if (ok) {
          this.flashCopiedFeedback(copyBtnEl, "Copy", "copy");
        }
      });
    });

    distillBtnEl.addEventListener("click", () => {
      void this.distillCardsForEntry(entry);
    });

    this.entries.push(entry);
    if (scroll) {
      this.scrollTranscriptToBottom(true);
    }
    return entry;
  }

  private restoreTranscriptForNote(notePath: string | null): void {
    if (!this.transcriptEl) {
      return;
    }
    const normPath = normalizeNotePath(notePath ?? "");
    this.distillLifecycle.close();
    this.activeDistillPanelEntry = null;
    this.disposeTranscriptEntries();
    this.entries = [];
    this.transcriptNotePath = normPath;
    this.transcriptEl.empty();

    if (normPath.length === 0) {
      this.renderEmptyStateIfNeeded();
      this.syncComposerControls();
      return;
    }

    const turns = this.host.sessionStore.getTurns(normPath);
    if (turns.length === 0) {
      this.renderEmptyStateIfNeeded();
      this.syncComposerControls();
      return;
    }

    turns.forEach((turn, index) => {
      this.appendUserMessage(turn.mode, turn.userPrompt, false);
      const entry = this.createAssistantMessage(
        `restored-${index}-${turn.createdAt}`,
        normPath,
        turn.mode,
        turn.userPrompt,
        false,
      );
      entry.state = {
        runId: entry.state.runId,
        status: "done",
        text: turn.assistantText,
        reasoning: turn.reasoning ?? "",
        reasoningOpen: false,
        reasoningUserToggled: false,
        statusMessage: null,
        error: null,
      };
      this.syncAssistantTurnDom(entry);
      void this.renderAssistantMarkdown(entry, turn.assistantText);
    });

    this.scrollTranscriptToBottom(true);
    this.syncComposerControls();
  }

  private async renderAssistantMarkdown(
    entry: AssistantTranscriptEntry,
    markdown: string,
  ): Promise<void> {
    if (this.isClosed || !entry.bodyEl.isConnected) {
      return;
    }

    const wasNearBottom = this.isTranscriptNearBottom();
    const nextComponent = new Component();
    this.addChild(nextComponent);
    const staging = document.createElement("div");

    try {
      await MarkdownRenderer.render(
        this.app,
        markdown,
        staging,
        entry.sourcePath,
        nextComponent,
      );
    } catch {
      this.removeChild(nextComponent);
      return;
    }

    if (this.isClosed || !entry.bodyEl.isConnected) {
      this.removeChild(nextComponent);
      return;
    }

    const previousComponent = entry.renderComponent;
    entry.renderComponent = nextComponent;
    entry.bodyEl.replaceChildren(...Array.from(staging.childNodes));
    if (previousComponent) {
      this.removeChild(previousComponent);
    }

    this.attachCodeBlockCopyButtons(entry.bodyEl);
    if (wasNearBottom) {
      this.scrollTranscriptToBottom(false);
    }
  }

  private attachCodeBlockCopyButtons(container: HTMLElement): void {
    const preBlocks = container.querySelectorAll("pre");
    for (const pre of Array.from(preBlocks)) {
      const codeEl = pre.querySelector("code");
      if (!codeEl || pre.querySelector(".lectio-code-copy-btn")) {
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lectio-code-copy-btn";
      btn.setAttribute("aria-label", "Copy code");
      btn.textContent = "Copy";
      btn.addEventListener("click", () => {
        const codeText = codeEl.textContent ?? "";
        void copyTextToClipboard(codeText).then((ok) => {
          if (ok) {
            this.flashCopiedFeedback(btn, "Copy");
          }
        });
      });
      pre.appendChild(btn);
    }
  }

  private flashCopiedFeedback(
    button: HTMLButtonElement,
    defaultLabel: string,
    defaultIcon?: string,
  ): void {
    button.addClass("is-copied");
    button.empty();
    if (defaultIcon) {
      const iconSpan = button.createSpan();
      setIcon(iconSpan, "check");
    }
    button.createSpan({ text: "Copied" });

    const timerId = window.setTimeout(() => {
      this.copyTimers.delete(timerId);
      if (this.isClosed || !button.isConnected) {
        return;
      }
      button.removeClass("is-copied");
      button.empty();
      if (defaultIcon) {
        const iconSpan = button.createSpan();
        setIcon(iconSpan, defaultIcon);
      }
      button.createSpan({ text: defaultLabel });
    }, COPY_FEEDBACK_MS);
    this.copyTimers.add(timerId);
  }

  private clearCopyTimers(): void {
    for (const timerId of this.copyTimers) {
      window.clearTimeout(timerId);
    }
    this.copyTimers.clear();
  }

  private syncAssistantTurnDom(entry: AssistantTranscriptEntry): void {
    const { state } = entry;

    if (state.reasoning.length > 0) {
      entry.reasoningEl.style.display = "";
      entry.reasoningEl.open = state.reasoningOpen;
      entry.reasoningSummaryTextEl.textContent =
        state.status === "streaming" ? "Thinking…" : "Thought process";
      entry.reasoningBodyEl.textContent = state.reasoning;
    } else {
      entry.reasoningEl.style.display = "none";
    }

    if (state.status === "streaming" && state.text.length === 0) {
      entry.statusEl.style.display = "";
      entry.statusTextEl.textContent = state.statusMessage ?? "Thinking…";
    } else {
      entry.statusEl.style.display = "none";
    }

    entry.cancelledEl.style.display = state.status === "cancelled" ? "" : "none";

    const showFooter = state.status !== "streaming" && state.text.trim().length > 0;
    entry.footerEl.style.display = showFooter ? "" : "none";
  }

  // ── Submission & Streaming Loop ──────────────────────────────────────────────

  private async handleSendClick(): Promise<void> {
    if (this.isBusyStreaming() || this.isDistilling() || this.modelDiscovery.getState().isLoading) {
      return;
    }
    const prompt = this.composerInputEl.value.trim();
    if (prompt.length === 0) {
      return;
    }
    this.composerInputEl.value = "";
    this.autoResizeComposer();
    await this.submitPrompt(prompt);
  }

  private async submitPrompt(prompt: string): Promise<void> {
    if (this.isBusyStreaming() || this.isDistilling() || this.modelDiscovery.getState().isLoading) {
      return;
    }

    const backend = this.getActiveBackend();
    if (!backend) {
      this.setError(formatFriendlyError("unknown", "No tutor backend is registered."));
      return;
    }

    const modelState = this.modelDiscovery.getState();
    if (modelState.backendId !== backend.id || modelState.isLoading) {
      return;
    }

    this.setError(null);

    const snapshot = this.host.contextStore.getSnapshot();
    const notePath = snapshot.notePath ?? "";
    const normNotePath = normalizeNotePath(notePath);
    if (normNotePath !== this.transcriptNotePath) {
      this.restoreTranscriptForNote(snapshot.notePath);
    }

    const token = ++this.runCounter;
    const runId = `lectio-${Date.now()}-${token}`;
    const mode = this.activeMode;

    const existingSessionId =
      backend.capabilities.sessionResume && normNotePath.length > 0
        ? this.host.sessionStore.getChatId(normNotePath, backend.id)
        : undefined;
    const requestHistory =
      normNotePath.length > 0
        ? this.host.sessionStore.buildRequestHistory(normNotePath, Boolean(existingSessionId))
        : undefined;
    const extraDirs = backend.capabilities.addDir ? this.host.getExtraDirs(backend) : undefined;

    this.appendUserMessage(mode, prompt);
    const assistantEntry = this.createAssistantMessage(runId, normNotePath, mode, prompt);
    const runTargetToken = this.runTargetTracker.begin(normNotePath);
    this.activeAssistantEntry = assistantEntry;
    this.isPreparingRun = true;
    this.syncComposerControls();

    let noteBody = "";
    if (snapshot.includeNote && notePath.length > 0) {
      try {
        noteBody = await this.host.readNoteBody(notePath);
      } catch {
        noteBody = "";
      }
    }

    if (this.isClosed || !this.isPreparingRun || this.activeAssistantEntry !== assistantEntry) {
      this.runTargetTracker.end(runTargetToken);
      assistantEntry.renderer.dispose();
      return;
    }
    this.isPreparingRun = false;

    const secrets = this.host.getConfiguredSecrets();
    try {
      await this.runController.startRun({
        runId,
        backend,
        extraSecrets: secrets,
        request: {
          runId,
          notePath: notePath || "Untitled.md",
          noteBody,
          selection: snapshot.selection?.text,
          mode,
          userPrompt: prompt,
          modelId: modelState.activeModelId,
          sessionId: existingSessionId,
          history: requestHistory,
          extraDirs,
        },
        callbacks: {
          onStateChange: (nextState) => {
            assistantEntry.state = nextState;
            if (!this.isClosed) {
              this.syncAssistantTurnDom(assistantEntry);
              this.syncComposerControls();
            }
          },
          onTextDelta: (fullText) => {
            assistantEntry.renderer.schedule(fullText);
          },
          onDone: async (doneState) => {
            await assistantEntry.renderer.flush();
            const persistTarget = this.runTargetTracker.getPersistTarget(runTargetToken);
            if (!persistTarget) {
              return;
            }
            let shouldPersist = false;
            if (doneState.sessionId) {
              this.host.sessionStore.setChatId(persistTarget, backend.id, doneState.sessionId);
              shouldPersist = true;
            }
            if (doneState.text.length > 0) {
              this.host.sessionStore.appendTurn(persistTarget, {
                mode,
                userPrompt: prompt,
                assistantText: doneState.text,
                reasoning: doneState.reasoning || undefined,
              });
              shouldPersist = true;
            }
            if (shouldPersist) {
              this.persistSessionsSafely();
            }
          },
          onError: async (errorState) => {
            await assistantEntry.renderer.flush();
            if (errorState.error) {
              this.setError(errorState.error);
            }
          },
        },
      });
    } finally {
      this.runTargetTracker.end(runTargetToken);
      assistantEntry.renderer.dispose();
      if (this.activeAssistantEntry === assistantEntry) {
        this.activeAssistantEntry = null;
      }
      if (!this.isClosed) {
        this.syncAssistantTurnDom(assistantEntry);
        this.syncComposerControls();
      }
    }
  }

  // ── Inline Card Distillation ─────────────────────────────────────────────────

  private async distillCardsForEntry(entry: AssistantTranscriptEntry): Promise<void> {
    if (
      this.isBusyStreaming() ||
      this.isDistilling() ||
      this.modelDiscovery.getState().isLoading ||
      entry.state.text.trim().length === 0
    ) {
      return;
    }

    const backend = this.getActiveBackend();
    if (!backend) {
      this.setError(formatFriendlyError("unknown", "No tutor backend is registered."));
      return;
    }

    const modelState = this.modelDiscovery.getState();
    if (modelState.backendId !== backend.id || modelState.isLoading) {
      return;
    }

    const initialSourcePath =
      entry.sourcePath || this.host.contextStore.getSnapshot().notePath || "";
    const normSourcePath = normalizeNotePath(initialSourcePath);
    const generation = this.distillLifecycle.beginDistill(normSourcePath);
    if (generation === null) {
      return;
    }

    if (
      this.activeDistillPanelEntry &&
      this.activeDistillPanelEntry !== entry &&
      this.activeDistillPanelEntry.distillContainerEl.isConnected
    ) {
      this.activeDistillPanelEntry.distillContainerEl.empty();
      this.activeDistillPanelEntry.distillContainerEl.style.display = "none";
    }
    this.activeDistillPanelEntry = entry;

    const storedTurns =
      normSourcePath.length > 0 ? this.host.sessionStore.getTurns(normSourcePath) : [];
    const focusTurn = { userPrompt: entry.userPrompt, assistantText: entry.state.text };
    const turnsForPrompt =
      storedTurns.length > 0
        ? storedTurns.map((turn) => ({
            userPrompt: turn.userPrompt,
            assistantText: turn.assistantText,
          }))
        : [focusTurn];

    const distillPrompt = buildDistillationPrompt({
      notePath: normSourcePath || "Untitled.md",
      mode: entry.mode,
      turns: turnsForPrompt,
      focusTurn,
    });

    const token = ++this.runCounter;
    const runId = `lectio-distill-${Date.now()}-${token}`;
    const extraDirs = backend.capabilities.addDir ? this.host.getExtraDirs(backend) : undefined;

    this.activeDistillEntry = entry;
    this.isPreparingDistill = true;
    this.renderDistillLoading(entry);
    this.syncComposerControls();

    let noteBody = "";
    const snapshot = this.host.contextStore.getSnapshot();
    if (snapshot.includeNote && normSourcePath.length > 0) {
      try {
        noteBody = await this.host.readNoteBody(normSourcePath);
      } catch {
        noteBody = "";
      }
    }

    const afterReadState = this.distillLifecycle.getState();
    if (
      this.isClosed ||
      !this.isPreparingDistill ||
      this.activeDistillEntry !== entry ||
      afterReadState.generation !== generation ||
      !entry.distillContainerEl.isConnected
    ) {
      this.isPreparingDistill = false;
      if (this.activeDistillEntry === entry) {
        this.activeDistillEntry = null;
      }
      if (!this.isClosed) {
        this.syncComposerControls();
      }
      return;
    }
    this.isPreparingDistill = false;

    if (afterReadState.sourceDeleted) {
      this.distillLifecycle.completeDistill(generation, []);
      if (this.activeDistillEntry === entry) {
        this.activeDistillEntry = null;
      }
      this.renderDistillMessage(
        entry,
        generation,
        this.distillLifecycle.getState().errorMessage ?? "源笔记已删除，已取消生成卡片。",
        false,
      );
      this.syncComposerControls();
      return;
    }

    const secrets = this.host.getConfiguredSecrets();
    let finalState: AssistantTurnState | null = null;
    try {
      finalState = await this.distillController.startRun({
        runId,
        backend,
        extraSecrets: secrets,
        request: {
          runId,
          notePath: afterReadState.sourcePath || "Untitled.md",
          noteBody,
          mode: entry.mode,
          userPrompt: distillPrompt,
          modelId: modelState.activeModelId,
          // Keep distillation isolated from the note's main chat session/history.
          sessionId: undefined,
          history: undefined,
          extraDirs,
        },
        callbacks: {
          onStateChange: () => {
            // Loading state stays calm until full JSON/Markdown cards arrive.
          },
        },
      });
    } finally {
      if (this.activeDistillEntry === entry) {
        this.activeDistillEntry = null;
      }
      if (!this.isClosed) {
        this.syncComposerControls();
      }
    }

    if (
      this.isClosed ||
      !entry.distillContainerEl.isConnected ||
      !finalState ||
      this.distillLifecycle.getState().generation !== generation
    ) {
      return;
    }

    if (finalState.status === "cancelled") {
      this.distillLifecycle.cancelDistill(generation);
      entry.distillContainerEl.empty();
      entry.distillContainerEl.style.display = "none";
      this.syncComposerControls();
      return;
    }

    if (finalState.status === "error") {
      const err = finalState.error ?? formatFriendlyError("unknown", "Card distillation failed.");
      const message = `${err.title}: ${err.message}`;
      this.distillLifecycle.failDistill(generation, message);
      this.renderDistillMessage(entry, generation, message, true);
      this.syncComposerControls();
      return;
    }

    const liveSourcePath = this.distillLifecycle.getState().sourcePath || "Untitled.md";
    const cards = parseDistilledCards(finalState.text, liveSourcePath, entry.mode);
    if (cards.length === 0) {
      const message = "未能解析出有效卡片，请重试或补充对话后再沉淀。";
      this.distillLifecycle.failDistill(generation, message);
      this.renderDistillMessage(entry, generation, message, true);
      this.syncComposerControls();
      return;
    }

    const accepted = this.distillLifecycle.completeDistill(generation, cards);
    if (!accepted) {
      const errorMsg =
        this.distillLifecycle.getState().errorMessage ?? "源笔记已删除，已取消生成卡片。";
      this.renderDistillMessage(entry, generation, errorMsg, false);
      this.syncComposerControls();
      return;
    }

    this.renderDistillPreview(entry, generation, this.distillLifecycle.getState().cards);
    this.syncComposerControls();
    this.scrollTranscriptToBottom(false);
  }

  private renderDistillLoading(entry: AssistantTranscriptEntry): void {
    const container = entry.distillContainerEl;
    container.empty();
    container.style.display = "";

    const panel = container.createDiv({ cls: "lectio-distill-panel" });
    const row = panel.createDiv({ cls: "lectio-distill-loading" });
    const left = row.createDiv({ cls: "lectio-status-line" });
    left.createSpan({ cls: "lectio-pulse-dot" });
    left.createSpan({ text: "正在提炼 1–3 张原子卡片…" });

    const cancelBtn = row.createEl("button", {
      cls: "lectio-subtle-btn",
      text: "取消",
      attr: { type: "button", "aria-label": "取消提炼" },
    });
    cancelBtn.addEventListener("click", () => {
      void this.abortDistillation();
    });
  }

  private renderDistillMessage(
    entry: AssistantTranscriptEntry,
    generation: number,
    message: string,
    allowRetry: boolean,
  ): void {
    const container = entry.distillContainerEl;
    container.empty();
    container.style.display = "";

    const panel = container.createDiv({ cls: "lectio-distill-panel" });
    const row = panel.createDiv({ cls: "lectio-distill-message-row" });
    row.createSpan({ cls: "lectio-distill-message", text: message });

    const actions = row.createDiv({ cls: "lectio-distill-footer-actions" });
    if (allowRetry) {
      const retryBtn = actions.createEl("button", {
        cls: "lectio-subtle-btn",
        text: "重试",
        attr: { type: "button" },
      });
      retryBtn.addEventListener("click", () => {
        void this.distillCardsForEntry(entry);
      });
    }
    const closeBtn = actions.createEl("button", {
      cls: "lectio-subtle-btn",
      text: "关闭",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => {
      this.distillLifecycle.close(generation);
      if (this.activeDistillPanelEntry === entry) {
        this.activeDistillPanelEntry = null;
      }
      container.empty();
      container.style.display = "none";
      this.syncComposerControls();
    });
  }

  private renderDistillPreview(
    entry: AssistantTranscriptEntry,
    generation: number,
    cards: readonly DistilledCard[],
  ): void {
    const container = entry.distillContainerEl;
    container.empty();
    container.style.display = "";

    const drafts: EditableCardDraft[] = cards.map((card) => ({
      card,
      selected: true,
      title: card.title,
      body: card.body,
    }));

    const resolveCardsFolder = (): string => this.host.getSettings().cardsFolder || "cards";
    const panel = container.createDiv({ cls: "lectio-distill-panel" });

    const header = panel.createDiv({ cls: "lectio-distill-header" });
    const headerTitle = header.createDiv({ cls: "lectio-distill-header-title" });
    headerTitle.createSpan({ text: "沉淀卡片预览" });
    const countBadge = headerTitle.createSpan({ cls: "lectio-distill-count" });

    const closePreview = (): void => {
      this.distillLifecycle.close(generation);
      if (this.activeDistillPanelEntry === entry) {
        this.activeDistillPanelEntry = null;
      }
      container.empty();
      container.style.display = "none";
      this.syncComposerControls();
    };

    const closeBtn = header.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "关闭预览", title: "关闭预览" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", closePreview);

    const listEl = panel.createDiv({ cls: "lectio-distill-list" });
    const inlineErrorEl = panel.createDiv({ cls: "lectio-distill-inline-error" });
    inlineErrorEl.style.display = "none";

    const footer = panel.createDiv({ cls: "lectio-distill-footer" });
    const folderHintEl = footer.createSpan({
      cls: "lectio-distill-folder-hint",
      text: `目录：${resolveCardsFolder()}/`,
    });

    const footerActions = footer.createDiv({ cls: "lectio-distill-footer-actions" });
    const cancelBtn = footerActions.createEl("button", {
      cls: "lectio-subtle-btn",
      text: "取消",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", closePreview);

    const saveBtn = footerActions.createEl("button", {
      cls: "lectio-btn-primary lectio-distill-save-btn",
      text: `保存到 ${resolveCardsFolder()}/`,
      attr: { type: "button" },
    });

    const syncPreviewControls = (): void => {
      const state = this.distillLifecycle.getState();
      const saving = state.generation === generation && state.phase === "saving";
      const targetFolder = resolveCardsFolder();
      const selectedValidCount = drafts.filter(
        (draft) =>
          draft.selected && draft.title.trim().length > 0 && draft.body.trim().length > 0,
      ).length;
      countBadge.textContent = `已选 ${selectedValidCount} / ${drafts.length}`;
      folderHintEl.textContent = `目录：${targetFolder}/`;
      saveBtn.disabled = saving || selectedValidCount === 0;
      saveBtn.textContent = saving ? "保存中…" : `保存到 ${targetFolder}/`;
      cancelBtn.disabled = saving;
      closeBtn.disabled = saving;
    };

    drafts.forEach((draft, index) => {
      const cardEl = listEl.createDiv({ cls: "lectio-distill-card" });
      const cardHeader = cardEl.createDiv({ cls: "lectio-distill-card-header" });

      const checkbox = cardHeader.createEl("input", {
        cls: "lectio-distill-checkbox",
        attr: {
          type: "checkbox",
          "aria-label": `选择卡片 ${index + 1}`,
        },
      });
      checkbox.checked = draft.selected;
      checkbox.addEventListener("change", () => {
        draft.selected = checkbox.checked;
        cardEl.toggleClass("is-unchecked", !draft.selected);
        syncPreviewControls();
      });

      const titleInput = cardHeader.createEl("input", {
        cls: "lectio-distill-title-input",
        attr: {
          type: "text",
          placeholder: "卡片标题",
          "aria-label": `卡片 ${index + 1} 标题`,
        },
      });
      titleInput.value = draft.title;
      titleInput.addEventListener("input", () => {
        draft.title = titleInput.value;
        syncPreviewControls();
      });

      const bodyInput = cardEl.createEl("textarea", {
        cls: "lectio-distill-body-input",
        attr: {
          rows: "4",
          placeholder: "卡片正文（3–5 行原子知识）",
          "aria-label": `卡片 ${index + 1} 内容`,
        },
      });
      bodyInput.value = draft.body;
      bodyInput.addEventListener("input", () => {
        draft.body = bodyInput.value;
        syncPreviewControls();
      });
    });

    syncPreviewControls();

    saveBtn.addEventListener("click", () => {
      const liveState = this.distillLifecycle.getState();
      if (liveState.generation !== generation) {
        return;
      }
      if (liveState.sourceDeleted) {
        inlineErrorEl.textContent = "保存失败：源笔记已删除，请关闭预览。";
        inlineErrorEl.style.display = "";
        return;
      }

      const liveSourcePath = liveState.sourcePath;
      const cardsToSave: DistilledCard[] = drafts
        .filter(
          (draft) =>
            draft.selected && draft.title.trim().length > 0 && draft.body.trim().length > 0,
        )
        .map((draft) => ({
          ...draft.card,
          sourcePath: liveSourcePath || draft.card.sourcePath,
          title: draft.title.trim(),
          body: draft.body.trim(),
          createdAt: Date.now(),
        }));
      if (cardsToSave.length === 0) {
        return;
      }

      const saveToken = this.distillLifecycle.beginSave(generation);
      if (saveToken === null) {
        return;
      }
      inlineErrorEl.style.display = "none";
      syncPreviewControls();
      this.syncComposerControls();

      void this.host
        .writeDistilledCards(cardsToSave)
        .then((written) => {
          const committed = this.distillLifecycle.completeSave(
            generation,
            saveToken,
            written.map((item) => item.path),
          );
          if (!committed || this.isClosed || !container.isConnected) {
            return;
          }
          const targetFolder = resolveCardsFolder();
          new Notice(`Lectio: 已保存 ${written.length} 张卡片到 ${targetFolder}/`);
          this.renderDistillSaved(entry, generation, written);
        })
        .catch((error) => {
          const raw = error instanceof Error ? error.message : String(error);
          const friendly = formatFriendlyError("unknown", raw, this.host.getConfiguredSecrets());
          const applied = this.distillLifecycle.failSave(generation, saveToken, friendly.message);
          if (!applied || this.isClosed || !inlineErrorEl.isConnected) {
            return;
          }
          inlineErrorEl.textContent = `保存失败：${friendly.message}`;
          inlineErrorEl.style.display = "";
          syncPreviewControls();
        })
        .finally(() => {
          if (!this.isClosed) {
            this.syncComposerControls();
          }
        });
    });
  }

  private renderDistillSaved(
    entry: AssistantTranscriptEntry,
    generation: number,
    written: WrittenCardResult[],
  ): void {
    const container = entry.distillContainerEl;
    container.empty();
    container.style.display = "";

    const panel = container.createDiv({ cls: "lectio-distill-panel lectio-distill-saved" });
    const header = panel.createDiv({ cls: "lectio-distill-header" });
    const titleWrap = header.createDiv({ cls: "lectio-distill-header-title" });
    const icon = titleWrap.createSpan({ cls: "lectio-accent" });
    setIcon(icon, "check");
    titleWrap.createSpan({ text: `已保存 ${written.length} 张卡片` });

    const closeBtn = header.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "关闭提示", title: "关闭" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => {
      this.distillLifecycle.close(generation);
      if (this.activeDistillPanelEntry === entry) {
        this.activeDistillPanelEntry = null;
      }
      container.empty();
      container.style.display = "none";
      this.syncComposerControls();
    });

    const linksEl = panel.createDiv({ cls: "lectio-distill-saved-links" });
    for (const item of written) {
      const linkBtn = linksEl.createEl("button", {
        cls: "lectio-distill-link",
        text: item.path,
        attr: { type: "button", title: `打开 ${item.path}` },
      });
      linkBtn.addEventListener("click", () => {
        void this.host.openVaultFile?.(item.path);
      });
    }
  }

  // ── Error Banner, Clear, Scroll & Composer Helpers ───────────────────────────

  private setError(error: FriendlyError | null): void {
    this.activeError = error;
    this.renderErrorBanner();
  }

  private renderErrorBanner(): void {
    if (!this.errorBannerEl) {
      return;
    }
    this.errorBannerEl.empty();

    if (!this.activeError) {
      this.errorBannerEl.style.display = "none";
      return;
    }

    this.errorBannerEl.style.display = "";
    const contentEl = this.errorBannerEl.createDiv({ cls: "lectio-error-content" });
    const iconEl = contentEl.createSpan({ cls: "lectio-error-icon" });
    setIcon(iconEl, "alert-circle");

    const textEl = contentEl.createDiv({ cls: "lectio-error-text" });
    textEl.createDiv({ cls: "lectio-error-title", text: this.activeError.title });
    textEl.createDiv({ cls: "lectio-error-message", text: this.activeError.message });

    const dismissBtn = this.errorBannerEl.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "Dismiss error", title: "Dismiss" },
    });
    setIcon(dismissBtn, "x");
    dismissBtn.addEventListener("click", () => {
      this.setError(null);
    });
  }

  private async clearConversation(): Promise<void> {
    await this.abortActiveRun();
    this.disposeTranscriptEntries();
    this.entries = [];
    const notePath = this.host.contextStore.getSnapshot().notePath ?? this.transcriptNotePath;
    if (notePath.length > 0 && this.host.sessionStore.clearNote(notePath)) {
      this.persistSessionsSafely();
    }
    this.setError(null);
    this.transcriptEl.empty();
    this.renderEmptyStateIfNeeded();
    this.syncComposerControls();
  }

  private disposeTranscriptEntries(): void {
    for (const entry of this.entries) {
      if (entry.kind === "assistant") {
        entry.renderer.dispose();
        if (entry.renderComponent) {
          this.removeChild(entry.renderComponent);
          entry.renderComponent = null;
        }
      }
    }
  }

  private syncComposerControls(): void {
    if (!this.sendBtnEl || !this.stopBtnEl || !this.composerInputEl) {
      return;
    }
    const streaming = this.isBusyStreaming();
    const distilling = this.isDistilling();
    const loadingModels = this.modelDiscovery.getState().isLoading;

    this.sendBtnEl.style.display = streaming ? "none" : "";
    this.stopBtnEl.style.display = streaming ? "" : "none";
    this.sendBtnEl.disabled =
      streaming || distilling || loadingModels || this.composerInputEl.value.trim().length === 0;
    this.backendSelectEl.disabled = streaming || distilling;
    this.modelSelectEl.disabled = streaming || distilling || loadingModels;
    this.refreshModelsBtnEl.disabled = streaming || distilling || loadingModels;

    for (const btn of this.modeButtons.values()) {
      btn.disabled = streaming || distilling || loadingModels;
    }

    for (const entry of this.entries) {
      if (entry.kind === "assistant") {
        entry.distillBtnEl.disabled =
          streaming || distilling || loadingModels || entry.state.text.trim().length === 0;
      }
    }
  }

  private autoResizeComposer(): void {
    if (!this.composerInputEl) {
      return;
    }
    this.composerInputEl.style.height = "auto";
    const nextHeight = Math.min(this.composerInputEl.scrollHeight, MAX_COMPOSER_HEIGHT_PX);
    this.composerInputEl.style.height = `${nextHeight}px`;
  }

  private isTranscriptNearBottom(): boolean {
    if (!this.transcriptEl) {
      return true;
    }
    const distance =
      this.transcriptEl.scrollHeight -
      this.transcriptEl.scrollTop -
      this.transcriptEl.clientHeight;
    return distance < 48;
  }

  private scrollTranscriptToBottom(force: boolean): void {
    if (!this.transcriptEl) {
      return;
    }
    if (force || this.isTranscriptNearBottom()) {
      this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
    }
  }
}
