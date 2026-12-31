import { FileSystemAdapter, MarkdownView, Plugin, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { CursorCliBackend } from "./backends/cursor/CursorCliBackend";
import { getLectioTmpDir, sweepStaleTmpFiles } from "./backends/cursor/tmpContext";
import { OpenAICompatibleBackend } from "./backends/openai/OpenAICompatibleBackend";
import { DefaultBackendRegistry } from "./core/registry";
import type { DistilledCard, LearningModeId, TutorBackend } from "./core/types";
import {
  type CardVaultAdapter,
  type WrittenCardResult,
  writeDistilledCards,
} from "./storage/cards";
import { SessionStore } from "./storage/sessions";
import {
  DEFAULT_SETTINGS,
  type LectioSettings,
  getConfiguredSecrets,
  hasConfiguredOpenAIKey,
  mergeSettings,
  serializeSettings,
} from "./storage/settings";
import { LectioView, type LectioViewHost, VIEW_TYPE_LECTIO } from "./ui/LectioView";
import {
  LectioSettingTab,
  type LectioSettingsHost,
  type UpdateSettingsOptions,
} from "./ui/SettingsTab";
import { ContextChipStore, type SelectionRange } from "./ui/contextState";

/**
 * Lectio v0.1 Obsidian Desktop plugin entrypoint.
 */
export default class LectioPlugin extends Plugin {
  private lectioSettings: LectioSettings = mergeSettings(DEFAULT_SETTINGS);
  private sessionStore: SessionStore = new SessionStore();
  private readonly contextStore = new ContextChipStore();
  private readonly registry: DefaultBackendRegistry;
  private dataSaveChain: Promise<void> = Promise.resolve();

  constructor(...args: ConstructorParameters<typeof Plugin>) {
    super(...args);
    this.registry = new DefaultBackendRegistry({
      preferredBackendId: () => this.lectioSettings.defaultBackendId || undefined,
      isBackendConfigured: (id) => {
        if (id === "openai-compatible") {
          return hasConfiguredOpenAIKey(this.lectioSettings);
        }
        return true;
      },
    });
  }

  override async onload(): Promise<void> {
    const rawData: unknown = await this.loadData();
    this.lectioSettings = mergeSettings(rawData);
    const rawSessions =
      rawData !== null && typeof rawData === "object" && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>).sessions
        : undefined;
    this.sessionStore = SessionStore.fromJSON(rawSessions);

    // Await stale .tmp/*.md sweep before registering views/commands so it never races with a new run.
    const vaultRoot = this.getVaultRoot();
    if (vaultRoot) {
      try {
        await sweepStaleTmpFiles(getLectioTmpDir(vaultRoot));
      } catch {
        // Non-fatal startup sweep.
      }
    }

    this.syncBackends();

    const viewHost: LectioViewHost = {
      registry: this.registry,
      contextStore: this.contextStore,
      sessionStore: this.sessionStore,
      getSettings: () => this.lectioSettings,
      getConfiguredSecrets: () => getConfiguredSecrets(this.lectioSettings),
      getExtraDirs: (backend) => this.resolveExtraDirsForBackend(backend),
      readNoteBody: (notePath) => this.readNoteBody(notePath),
      rememberModel: async (backendId, modelId) => {
        await this.updateSettings(
          (draft) => {
            draft.selectedModelByBackend[backendId] = modelId;
          },
          { refreshModels: false },
        );
      },
      persistSessions: () => this.persistPluginData(),
      writeDistilledCards: (cards) => this.saveDistilledCards(cards),
      openVaultFile: (vaultPath) => this.openVaultFile(vaultPath),
    };

    const settingsHost: LectioSettingsHost = {
      registry: this.registry,
      getSettings: () => this.lectioSettings,
      updateSettings: (mutator, options) => this.updateSettings(mutator, options),
    };

    this.registerView(VIEW_TYPE_LECTIO, (leaf) => new LectioView(leaf, viewHost));

    this.addRibbonIcon("book-open", "Open Lectio", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-lectio-sidebar",
      name: "Open Lectio sidebar",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "lectio-mode-plain",
      name: "Ask Lectio: 白话讲透",
      callback: () => {
        void this.openAndTriggerMode("plain");
      },
    });

    this.addCommand({
      id: "lectio-mode-socratic",
      name: "Ask Lectio: 反问考我",
      callback: () => {
        void this.openAndTriggerMode("socratic");
      },
    });

    this.addCommand({
      id: "lectio-mode-guard-break",
      name: "Ask Lectio: 删守卫会崩哪",
      callback: () => {
        void this.openAndTriggerMode("guard-break");
      },
    });

    this.addSettingTab(new LectioSettingTab(this.app, this, settingsHost));

    // Track active Markdown note & selection while preserving snapshots when editor loses focus.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.captureFromLeaf(leaf, false);
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file && file.extension === "md") {
          this.contextStore.captureNote(file.path, file.basename);
        }
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        if (info instanceof MarkdownView) {
          this.captureFromMarkdownView(info, false);
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        const isMarkdownFile = file instanceof TFile && file.extension === "md";
        const isFolder = !(file instanceof TFile);
        if (!isMarkdownFile && !isFolder) {
          return;
        }
        if (isMarkdownFile) {
          this.contextStore.handleNoteRename(oldPath, file.path, file.basename);
        } else {
          const snap = this.contextStore.getSnapshot();
          const oldPrefix = `${oldPath}/`;
          if (snap.notePath && snap.notePath.startsWith(oldPrefix)) {
            const migratedPath = `${file.path}/${snap.notePath.slice(oldPrefix.length)}`;
            this.contextStore.handleNoteRename(snap.notePath, migratedPath);
          }
        }
        if (this.sessionStore.migrateRename(oldPath, file.path)) {
          void this.persistPluginData().catch(() => {
            // Non-fatal background session persistence error.
          });
        }
        for (const view of this.getOpenLectioViews()) {
          view.handleNoteRename(oldPath, file.path);
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("delete", (file: TAbstractFile) => {
        const snap = this.contextStore.getSnapshot();
        const deletedPrefix = `${file.path}/`;
        if (
          snap.notePath === file.path ||
          (snap.notePath && snap.notePath.startsWith(deletedPrefix))
        ) {
          this.contextStore.handleNoteDelete(snap.notePath);
        }
        if (this.sessionStore.deleteNote(file.path)) {
          void this.persistPluginData().catch(() => {
            // Non-fatal background session persistence error.
          });
        }
        for (const view of this.getOpenLectioViews()) {
          view.handleNoteDelete(file.path);
        }
      }),
    );

    this.registerDomEvent(document, "selectionchange", () => {
      const activeMarkdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!activeMarkdownView) {
        this.contextStore.onEditorBlur();
        return;
      }
      this.captureFromMarkdownView(activeMarkdownView, false);
    });

    // Capture initially active Markdown note if already open when plugin loads.
    this.captureFromLeaf(this.app.workspace.getActiveViewOfType(MarkdownView)?.leaf ?? null, false);
  }

  override onunload(): void {
    for (const view of this.getOpenLectioViews()) {
      void view.abortActiveRun();
    }
  }

  private getVaultRoot(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return "";
  }

  private syncBackends(): void {
    const vaultRoot = this.getVaultRoot();
    const extraSecrets = () => getConfiguredSecrets(this.lectioSettings);

    // Only register CursorCliBackend when a real filesystem vault root exists so `.tmp/`
    // never escapes `<vault>/.obsidian/plugins/lectio/.tmp/`.
    if (vaultRoot.length > 0) {
      const cursorBackend = new CursorCliBackend({
        vaultRoot,
        cursorAgentRoot: this.lectioSettings.cursor.cursorAgentRoot || undefined,
        cliPath: this.lectioSettings.cursor.cliPath || undefined,
        useSystemProxy: this.lectioSettings.cursor.useSystemProxy,
        allowAddDir: this.lectioSettings.cursor.allowAddDir,
        extraSecrets,
      });
      this.registry.register(cursorBackend);
    }

    const openaiBackend = new OpenAICompatibleBackend({
      apiKey: () => this.lectioSettings.openai.apiKey,
      baseUrl: this.lectioSettings.openai.baseUrl || undefined,
      models: this.lectioSettings.openai.models,
      timeoutMs: this.lectioSettings.openai.timeoutMs,
      extraSecrets,
      displayName:
        this.lectioSettings.openai.preset === "deepseek"
          ? "DeepSeek (OpenAI-compatible)"
          : "OpenAI-Compatible (Custom)",
    });

    this.registry.register(openaiBackend);
  }

  private resolveExtraDirsForBackend(backend: TutorBackend): string[] {
    if (!backend.capabilities.addDir || !this.lectioSettings.cursor.allowAddDir) {
      return [];
    }
    return this.lectioSettings.cursor.extraDirs.slice();
  }

  private persistPluginData(): Promise<void> {
    // Snapshot both settings and sessions atomically so concurrent callers never clobber data.json.
    const payload = {
      ...serializeSettings(this.lectioSettings),
      sessions: this.sessionStore.toJSON(),
    };
    const saveTask = this.dataSaveChain
      .catch(() => {
        // Keep queue alive after a transient write error.
      })
      .then(() => this.saveData(payload));
    this.dataSaveChain = saveTask;
    return saveTask;
  }

  private async saveDistilledCards(cards: readonly DistilledCard[]): Promise<WrittenCardResult[]> {
    const adapter: CardVaultAdapter = {
      exists: async (vaultPath: string) => {
        if (this.app.vault.getAbstractFileByPath(vaultPath) !== null) {
          return true;
        }
        return this.app.vault.adapter.exists(vaultPath);
      },
      createFolder: async (vaultPath: string) => {
        try {
          await this.app.vault.createFolder(vaultPath);
        } catch (error) {
          if (this.app.vault.getAbstractFileByPath(vaultPath) === null) {
            throw error;
          }
        }
      },
      writeFile: async (vaultPath: string, content: string) => {
        await this.app.vault.create(vaultPath, content);
      },
    };
    return writeDistilledCards(adapter, this.lectioSettings.cardsFolder, cards);
  }

  private async openVaultFile(vaultPath: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
  }

  private async updateSettings(
    mutator: (draft: LectioSettings) => void,
    options?: UpdateSettingsOptions,
  ): Promise<void> {
    // Apply synchronously in-memory so rapid edits compose cleanly without lost updates.
    const draft = serializeSettings(this.lectioSettings);
    mutator(draft);
    this.lectioSettings = mergeSettings(draft);
    this.syncBackends();

    await this.persistPluginData();

    for (const view of this.getOpenLectioViews()) {
      await view.onSettingsUpdated({ refreshModels: options?.refreshModels === true });
    }
  }

  private async readNoteBody(notePath: string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (file instanceof TFile && file.extension === "md") {
      return this.app.vault.cachedRead(file);
    }
    return "";
  }

  private captureFromLeaf(leaf: WorkspaceLeaf | null, clearSelectionWhenEmpty: boolean): void {
    if (!leaf) {
      this.contextStore.onEditorBlur();
      return;
    }
    const view = leaf.view;
    if (view instanceof MarkdownView) {
      this.captureFromMarkdownView(view, clearSelectionWhenEmpty);
      return;
    }
    // Non-Markdown leaf focused (e.g. Lectio sidebar): retain last valid snapshot.
    this.contextStore.onEditorBlur();
  }

  private captureFromMarkdownView(
    view: MarkdownView,
    clearSelectionWhenEmpty: boolean,
  ): void {
    const file = view.file;
    if (!file || file.extension !== "md") {
      return;
    }
    const editor = view.editor;
    const selectionText = editor ? editor.getSelection() : "";
    let lineRange: SelectionRange | undefined;
    if (editor && selectionText.trim().length > 0) {
      const from = editor.getCursor("from");
      const to = editor.getCursor("to");
      lineRange = {
        fromLine: Math.min(from.line, to.line) + 1,
        toLine: Math.max(from.line, to.line) + 1,
      };
    }

    this.contextStore.updateFromEditor({
      notePath: file.path,
      noteTitle: file.basename,
      selectionText,
      lineRange,
      hasEditorFocus: true,
      clearSelectionWhenEmpty,
    });
  }

  private getOpenLectioViews(): LectioView[] {
    const views: LectioView[] = [];
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_LECTIO)) {
      if (leaf.view instanceof LectioView) {
        views.push(leaf.view);
      }
    }
    return views;
  }

  private async activateView(): Promise<LectioView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_LECTIO)[0] ?? null;

    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) {
        return null;
      }
      await leaf.setViewState({ type: VIEW_TYPE_LECTIO, active: true });
    }

    await workspace.revealLeaf(leaf);
    return leaf.view instanceof LectioView ? leaf.view : null;
  }

  private async openAndTriggerMode(modeId: LearningModeId): Promise<void> {
    // Capture current Markdown view context BEFORE revealing the sidebar leaf.
    const activeMarkdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeMarkdownView) {
      this.captureFromMarkdownView(activeMarkdownView, false);
    }
    const view = await this.activateView();
    if (view) {
      await view.triggerMode(modeId);
    }
  }
}
