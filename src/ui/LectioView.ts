import { Component, ItemView, MarkdownRenderer, setIcon, WorkspaceLeaf } from "obsidian";
import { LEARNING_MODES, getLearningMode } from "../core/modes";
import type {
  BackendRegistry,
  LearningModeId,
  TutorBackend,
  TutorMessage,
  TutorModel,
  TutorRunHandle,
} from "../core/types";
import type { LectioSettings } from "../storage/settings";
import {
  type AssistantTurnState,
  type ContextChipSnapshot,
  type ContextChipStore,
  type FriendlyError,
  ThrottledRenderer,
  applyStreamEventToTurn,
  cancelAssistantTurn,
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
  getSettings(): LectioSettings;
  getConfiguredSecrets(): string[];
  getExtraDirs(backend: TutorBackend): string[];
  readNoteBody(notePath: string): Promise<string>;
  rememberModel(backendId: string, modelId: string): Promise<void>;
}

interface UserTranscriptEntry {
  kind: "user";
  mode: LearningModeId;
  prompt: string;
}

interface AssistantTranscriptEntry {
  kind: "assistant";
  sourcePath: string;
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
  renderComponent: Component | null;
  renderer: ThrottledRenderer;
}

type TranscriptEntry = UserTranscriptEntry | AssistantTranscriptEntry;

interface ActiveRun {
  runId: string;
  token: number;
  handle: TutorRunHandle | null;
  entry: AssistantTranscriptEntry;
  aborted: boolean;
}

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

function flashCopiedFeedback(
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

  window.setTimeout(() => {
    if (!button.isConnected) {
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
}

/**
 * Right-sidebar Obsidian ItemView for Lectio.
 * Talks exclusively to `BackendRegistry`, `TutorBackend`, `TutorStreamEvent`, and capability flags.
 */
export class LectioView extends ItemView {
  private readonly host: LectioViewHost;

  private activeBackendId = "";
  private activeModelId = "";
  private activeMode: LearningModeId = "plain";
  private discoveredModels: TutorModel[] = [];
  private isLoadingModels = false;
  private modelLoadSeq = 0;

  private entries: TranscriptEntry[] = [];
  private history: TutorMessage[] = [];
  private activeSessionByBackendNote = new Map<string, string>();
  private activeRun: ActiveRun | null = null;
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
    this.renderContextChips(this.host.contextStore.getSnapshot());
    this.renderModeSelection();
    this.renderErrorBanner();
    this.renderEmptyStateIfNeeded();
    this.syncComposerControls();

    this.unsubscribeContext = this.host.contextStore.subscribe((snapshot) => {
      this.renderContextChips(snapshot);
    });

    await this.loadModelsForActiveBackend();
  }

  override async onClose(): Promise<void> {
    this.isClosed = true;
    this.unsubscribeContext?.();
    this.unsubscribeContext = null;
    await this.abortActiveRun();
    this.disposeTranscriptEntries();
  }

  /**
   * Called by the plugin when settings are updated in SettingsTab.
   */
  async onSettingsUpdated(): Promise<void> {
    if (this.isClosed || !this.backendSelectEl) {
      return;
    }
    const existing = this.host.registry.get(this.activeBackendId);
    if (!existing) {
      this.activeBackendId = this.safeGetDefaultBackend()?.id ?? "";
    }
    this.renderBackendOptions();
    this.renderContextChips(this.host.contextStore.getSnapshot());
    await this.loadModelsForActiveBackend();
  }

  /**
   * Trigger a learning mode from commands or UI.
   */
  async triggerMode(modeId: LearningModeId): Promise<void> {
    this.activeMode = modeId;
    this.renderModeSelection();
    if (this.activeRun) {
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
   * Abort any in-flight tutor run cleanly.
   */
  async abortActiveRun(): Promise<void> {
    const run = this.activeRun;
    if (!run) {
      return;
    }
    run.aborted = true;
    this.activeRun = null;

    run.entry.state = cancelAssistantTurn(run.entry.state);
    this.syncAssistantTurnDom(run.entry);
    this.syncComposerControls();

    try {
      if (run.handle) {
        await run.handle.abort();
      }
    } catch {
      // Best-effort abort; UI is already restored to idle.
    } finally {
      await run.entry.renderer.flush();
      run.entry.renderer.dispose();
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
    const backendWrapEl = controlsEl.createDiv({ cls: "lectio-select-wrap lectio-select-wrap-backend" });
    this.backendSelectEl = backendWrapEl.createEl("select", {
      cls: "lectio-select",
      attr: { "aria-label": "Backend" },
    });
    this.backendSelectEl.addEventListener("change", () => {
      this.activeBackendId = this.backendSelectEl.value;
      this.renderContextChips(this.host.contextStore.getSnapshot());
      void this.loadModelsForActiveBackend();
    });

    const modelWrapEl = controlsEl.createDiv({ cls: "lectio-select-wrap lectio-select-wrap-model" });
    this.modelSelectEl = modelWrapEl.createEl("select", {
      cls: "lectio-select",
      attr: { "aria-label": "Model" },
    });
    this.modelSelectEl.addEventListener("change", () => {
      this.activeModelId = this.modelSelectEl.value;
      if (this.activeBackendId && this.activeModelId) {
        void this.host.rememberModel(this.activeBackendId, this.activeModelId);
      }
    });

    this.refreshModelsBtnEl = controlsEl.createEl("button", {
      cls: "lectio-icon-btn",
      attr: { type: "button", "aria-label": "Refresh models", title: "Refresh models" },
    });
    setIcon(this.refreshModelsBtnEl, "refresh-cw");
    this.refreshModelsBtnEl.addEventListener("click", () => {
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
    const seq = ++this.modelLoadSeq;

    if (!backend) {
      this.discoveredModels = [];
      this.activeModelId = "";
      this.renderModelOptions("No backend available");
      return;
    }

    this.refreshModelsBtnEl.style.display = backend.capabilities.modelDiscovery ? "" : "none";
    this.isLoadingModels = true;
    this.refreshModelsBtnEl.addClass("is-loading");
    this.refreshModelsBtnEl.disabled = true;
    this.renderModelOptions("Loading models…");

    try {
      const models = await backend.listModels();
      if (this.isClosed || seq !== this.modelLoadSeq) {
        return;
      }
      this.discoveredModels = models;
      const savedModel = this.host.getSettings().selectedModelByBackend[backend.id];
      const matchedSaved = savedModel && models.some((m) => m.id === savedModel) ? savedModel : undefined;
      this.activeModelId = matchedSaved ?? models[0]?.id ?? "";
      this.renderModelOptions();
    } catch {
      if (this.isClosed || seq !== this.modelLoadSeq) {
        return;
      }
      this.discoveredModels = [];
      const fallbackSaved = this.host.getSettings().selectedModelByBackend[backend.id] ?? "";
      this.activeModelId = fallbackSaved;
      this.renderModelOptions(fallbackSaved ? undefined : "Default model (unavailable)");
    } finally {
      if (!this.isClosed && seq === this.modelLoadSeq) {
        this.isLoadingModels = false;
        this.refreshModelsBtnEl.removeClass("is-loading");
        this.refreshModelsBtnEl.disabled = false;
        this.syncComposerControls();
      }
    }
  }

  private renderModelOptions(placeholderLabel?: string): void {
    this.modelSelectEl.empty();

    if (this.isLoadingModels && placeholderLabel) {
      this.modelSelectEl.createEl("option", { value: "", text: placeholderLabel });
      this.modelSelectEl.disabled = true;
      return;
    }

    if (this.discoveredModels.length === 0) {
      const value = this.activeModelId;
      this.modelSelectEl.createEl("option", {
        value,
        text: value || placeholderLabel || "Default model",
      });
      this.modelSelectEl.disabled = false;
      return;
    }

    for (const model of this.discoveredModels) {
      const option = this.modelSelectEl.createEl("option", {
        value: model.id,
        text: model.label || model.id,
      });
      if (model.id === this.activeModelId) {
        option.selected = true;
      }
    }
    this.modelSelectEl.disabled = false;
    this.modelSelectEl.value = this.activeModelId;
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

    if (this.activeRun) {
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

  private appendUserMessage(mode: LearningModeId, prompt: string): void {
    this.clearEmptyState();
    const entry: UserTranscriptEntry = { kind: "user", mode, prompt };
    this.entries.push(entry);

    const card = this.transcriptEl.createDiv({ cls: "lectio-msg lectio-msg-user" });
    const meta = card.createDiv({ cls: "lectio-msg-user-meta" });
    meta.createSpan({ cls: "lectio-msg-mode-tag", text: getLearningMode(mode).label });
    card.createEl("p", { cls: "lectio-msg-user-text", text: prompt });
    this.scrollTranscriptToBottom(true);
  }

  private createAssistantMessage(runId: string, sourcePath: string): AssistantTranscriptEntry {
    this.clearEmptyState();
    const rootEl = this.transcriptEl.createDiv({ cls: "lectio-msg lectio-msg-assistant" });

    // Collapsible reasoning section
    const reasoningEl = rootEl.createEl("details", { cls: "lectio-reasoning" });
    reasoningEl.style.display = "none";
    const summaryEl = reasoningEl.createEl("summary", { cls: "lectio-reasoning-summary" });
    const chevronEl = summaryEl.createSpan({ cls: "lectio-reasoning-chevron" });
    setIcon(chevronEl, "chevron-right");
    const reasoningSummaryTextEl = summaryEl.createSpan({ text: "Thinking…" });
    const reasoningBodyEl = reasoningEl.createDiv({ cls: "lectio-reasoning-body" });

    // Streaming status indicator
    const statusEl = rootEl.createDiv({ cls: "lectio-status-line" });
    statusEl.createSpan({ cls: "lectio-pulse-dot" });
    const statusTextEl = statusEl.createSpan({ text: "Thinking…" });

    // Markdown body
    const bodyEl = rootEl.createDiv({ cls: "lectio-msg-body markdown-rendered" });

    // Cancelled note
    const cancelledEl = rootEl.createDiv({
      cls: "lectio-msg-cancelled",
      text: "Stopped",
    });
    cancelledEl.style.display = "none";

    // Footer (1-click Copy + reserved extension slot for Issue #5 Distill Cards)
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

    const entry: AssistantTranscriptEntry = {
      kind: "assistant",
      sourcePath,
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
          flashCopiedFeedback(copyBtnEl, "Copy", "copy");
        }
      });
    });

    this.entries.push(entry);
    this.scrollTranscriptToBottom(true);
    return entry;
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
            flashCopiedFeedback(btn, "Copy");
          }
        });
      });
      pre.appendChild(btn);
    }
  }

  private syncAssistantTurnDom(entry: AssistantTranscriptEntry): void {
    const { state } = entry;

    // Reasoning section visibility & open/collapsed sync
    if (state.reasoning.length > 0) {
      entry.reasoningEl.style.display = "";
      entry.reasoningEl.open = state.reasoningOpen;
      entry.reasoningSummaryTextEl.textContent =
        state.status === "streaming" ? "Thinking…" : "Thought process";
      entry.reasoningBodyEl.textContent = state.reasoning;
    } else {
      entry.reasoningEl.style.display = "none";
    }

    // Status line while streaming and awaiting text
    if (state.status === "streaming" && state.text.length === 0) {
      entry.statusEl.style.display = "";
      entry.statusTextEl.textContent = state.statusMessage ?? "Thinking…";
    } else {
      entry.statusEl.style.display = "none";
    }

    // Cancelled indicator
    entry.cancelledEl.style.display = state.status === "cancelled" ? "" : "none";

    // Footer visible once finished (or cancelled with partial text)
    const showFooter = state.status !== "streaming" && state.text.trim().length > 0;
    entry.footerEl.style.display = showFooter ? "" : "none";
  }

  // ── Submission & Streaming Loop ──────────────────────────────────────────────

  private async handleSendClick(): Promise<void> {
    if (this.activeRun) {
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
    if (this.activeRun) {
      return;
    }

    const backend = this.getActiveBackend();
    if (!backend) {
      this.setError(
        formatFriendlyError("unknown", "No tutor backend is registered."),
      );
      return;
    }

    this.setError(null);

    const snapshot = this.host.contextStore.getSnapshot();
    const notePath = snapshot.notePath ?? "";
    const token = ++this.runCounter;
    const runId = `lectio-${Date.now()}-${token}`;
    const mode = this.activeMode;
    const sessionKey = `${backend.id}::${notePath}`;
    const existingSessionId = backend.capabilities.sessionResume
      ? this.activeSessionByBackendNote.get(sessionKey)
      : undefined;
    const extraDirs = backend.capabilities.addDir ? this.host.getExtraDirs(backend) : undefined;

    this.appendUserMessage(mode, prompt);
    const assistantEntry = this.createAssistantMessage(runId, notePath);

    // Reserve activeRun BEFORE async note read and backend.start() so rapid double-clicks
    // cannot launch overlapping runs and Stop during startup cancels cleanly.
    const currentRun: ActiveRun = {
      runId,
      token,
      handle: null,
      entry: assistantEntry,
      aborted: false,
    };
    this.activeRun = currentRun;
    this.syncComposerControls();

    const secrets = this.host.getConfiguredSecrets();
    let noteBody = "";
    if (snapshot.includeNote && notePath.length > 0) {
      try {
        noteBody = await this.host.readNoteBody(notePath);
      } catch {
        noteBody = "";
      }
    }

    if (this.isClosed || currentRun.aborted || this.activeRun?.token !== token) {
      assistantEntry.renderer.dispose();
      return;
    }

    let handle: TutorRunHandle;
    try {
      handle = await backend.start({
        runId,
        notePath: notePath || "Untitled.md",
        noteBody,
        selection: snapshot.selection?.text,
        mode,
        userPrompt: prompt,
        modelId: this.activeModelId,
        sessionId: existingSessionId,
        history: this.history.slice(),
        extraDirs,
      });
    } catch (error) {
      if (!this.isClosed && !currentRun.aborted && this.activeRun?.token === token) {
        const raw = error instanceof Error ? error.message : String(error);
        const friendly = formatFriendlyError("unknown", raw, secrets);
        assistantEntry.state = applyStreamEventToTurn(
          assistantEntry.state,
          { type: "error", code: friendly.code, message: friendly.message },
          secrets,
        );
        this.syncAssistantTurnDom(assistantEntry);
        this.setError(friendly);
      }
      assistantEntry.renderer.dispose();
      if (this.activeRun?.token === token) {
        this.activeRun = null;
      }
      if (!this.isClosed) {
        this.syncComposerControls();
      }
      return;
    }

    currentRun.handle = handle;

    if (this.isClosed || currentRun.aborted || this.activeRun?.token !== token) {
      try {
        await handle.abort();
      } catch {
        // Best-effort abort when user stopped while backend.start() was in-flight.
      }
      assistantEntry.renderer.dispose();
      return;
    }

    try {
      for await (const event of handle.events) {
        if (this.isClosed || currentRun.aborted || this.activeRun?.token !== token) {
          break;
        }

        assistantEntry.state = applyStreamEventToTurn(assistantEntry.state, event, secrets);
        this.syncAssistantTurnDom(assistantEntry);

        if (event.type === "text-delta") {
          assistantEntry.renderer.schedule(assistantEntry.state.text);
        } else if (event.type === "done") {
          await assistantEntry.renderer.flush();
          if (event.sessionId && notePath.length > 0) {
            this.activeSessionByBackendNote.set(sessionKey, event.sessionId);
          }
          if (assistantEntry.state.text.length > 0) {
            this.history.push(
              { role: "user", content: prompt },
              { role: "assistant", content: assistantEntry.state.text },
            );
          }
        } else if (event.type === "error") {
          await assistantEntry.renderer.flush();
          if (assistantEntry.state.error) {
            this.setError(assistantEntry.state.error);
          }
        }
      }

      // If stream ended cleanly without an explicit done/error event and was not aborted
      if (
        !this.isClosed &&
        !currentRun.aborted &&
        this.activeRun?.token === token &&
        assistantEntry.state.status === "streaming"
      ) {
        assistantEntry.state = applyStreamEventToTurn(
          assistantEntry.state,
          { type: "done" },
          secrets,
        );
        this.syncAssistantTurnDom(assistantEntry);
        await assistantEntry.renderer.flush();
      }
    } catch (error) {
      if (!this.isClosed && !currentRun.aborted && this.activeRun?.token === token) {
        const raw = error instanceof Error ? error.message : String(error);
        const friendly = formatFriendlyError("unknown", raw, secrets);
        assistantEntry.state = applyStreamEventToTurn(
          assistantEntry.state,
          { type: "error", code: friendly.code, message: friendly.message },
          secrets,
        );
        this.syncAssistantTurnDom(assistantEntry);
        await assistantEntry.renderer.flush();
        this.setError(friendly);
      }
    } finally {
      assistantEntry.renderer.dispose();
      if (this.activeRun?.token === token) {
        this.activeRun = null;
      }
      if (!this.isClosed) {
        this.syncAssistantTurnDom(assistantEntry);
        this.syncComposerControls();
      }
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
    this.history = [];
    const notePath = this.host.contextStore.getSnapshot().notePath ?? "";
    if (this.activeBackendId) {
      this.activeSessionByBackendNote.delete(`${this.activeBackendId}::${notePath}`);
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
    const streaming = this.activeRun !== null;
    this.sendBtnEl.style.display = streaming ? "none" : "";
    this.stopBtnEl.style.display = streaming ? "" : "none";
    this.sendBtnEl.disabled = streaming || this.composerInputEl.value.trim().length === 0;
    this.backendSelectEl.disabled = streaming;
    this.modelSelectEl.disabled = streaming || this.isLoadingModels;

    for (const btn of this.modeButtons.values()) {
      btn.disabled = streaming;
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
