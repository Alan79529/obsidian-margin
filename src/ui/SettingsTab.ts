import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_DEFAULT_MODELS,
} from "../backends/openai/OpenAICompatibleBackend";
import type { BackendRegistry } from "../core/types";
import {
  ADD_DIR_DISCLOSURE_TEXT,
  DEFAULT_CARDS_FOLDER,
  type LectioSettings,
  type OpenAIPreset,
  getApiKeyViewModel,
  parseMultilineList,
} from "../storage/settings";

export interface LectioSettingsHost {
  readonly registry: BackendRegistry;
  getSettings(): LectioSettings;
  updateSettings(mutator: (settings: LectioSettings) => void): Promise<void>;
}

/**
 * Obsidian-native Settings Tab for Lectio.
 * API keys remain masked and are stored only in Obsidian local `data.json`.
 */
export class LectioSettingTab extends PluginSettingTab {
  private readonly host: LectioSettingsHost;

  constructor(app: App, plugin: Plugin, host: LectioSettingsHost) {
    super(app, plugin);
    this.host = host;
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.host.getSettings();

    // ── General ──────────────────────────────────────────────────────────────
    new Setting(containerEl).setName("General").setHeading();

    new Setting(containerEl)
      .setName("Default backend")
      .setDesc(
        "Auto prefers OpenAI-compatible when an API key is configured, otherwise falls back to Cursor CLI.",
      )
      .addDropdown((dropdown) => {
        dropdown.addOption("", "Auto (recommended)");
        for (const backend of this.host.registry.list()) {
          dropdown.addOption(backend.id, backend.displayName);
        }
        dropdown.setValue(settings.defaultBackendId);
        dropdown.onChange(async (value) => {
          await this.host.updateSettings((draft) => {
            draft.defaultBackendId = value;
          });
        });
      });

    new Setting(containerEl)
      .setName("Cards folder")
      .setDesc("Vault-relative folder where distilled study cards are saved.")
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_CARDS_FOLDER)
          .setValue(settings.cardsFolder)
          .onChange(async (value) => {
            await this.host.updateSettings((draft) => {
              draft.cardsFolder = value.trim() || DEFAULT_CARDS_FOLDER;
            });
          });
      });

    // ── Cursor CLI (Local) ───────────────────────────────────────────────────
    new Setting(containerEl).setName("Cursor CLI (local)").setHeading();

    new Setting(containerEl)
      .setName("Cursor Agent root directory")
      .setDesc(
        "Optional override for direct node.exe resolution (defaults to PATH discovery or %LOCALAPPDATA%\\cursor-agent).",
      )
      .addText((text) => {
        text
          .setPlaceholder("Auto-detect")
          .setValue(settings.cursor.cursorAgentRoot)
          .onChange(async (value) => {
            await this.host.updateSettings((draft) => {
              draft.cursor.cursorAgentRoot = value.trim();
            });
          });
      });

    new Setting(containerEl)
      .setName("Fallback CLI path")
      .setDesc("Optional agent / agent.cmd executable path used only if direct node.exe resolution fails.")
      .addText((text) => {
        text
          .setPlaceholder("agent")
          .setValue(settings.cursor.cliPath)
          .onChange(async (value) => {
            await this.host.updateSettings((draft) => {
              draft.cursor.cliPath = value.trim();
            });
          });
      });

    new Setting(containerEl)
      .setName("Use system proxy")
      .setDesc(
        "Off by default (direct connection, clearing HTTP_PROXY/HTTPS_PROXY/ALL_PROXY). Turn on to set CURSOR_USE_PROXY=1 and preserve system proxy env vars.",
      )
      .addToggle((toggle) => {
        toggle.setValue(settings.cursor.useSystemProxy).onChange(async (value) => {
          await this.host.updateSettings((draft) => {
            draft.cursor.useSystemProxy = value;
          });
        });
      });

    // Opt-in --add-dir disclosure block
    containerEl.createDiv({
      cls: "lectio-settings-disclosure",
      text: ADD_DIR_DISCLOSURE_TEXT,
    });

    new Setting(containerEl)
      .setName("Enable --add-dir (opt-in)")
      .setDesc(ADD_DIR_DISCLOSURE_TEXT)
      .addToggle((toggle) => {
        toggle.setValue(settings.cursor.allowAddDir).onChange(async (value) => {
          await this.host.updateSettings((draft) => {
            draft.cursor.allowAddDir = value;
          });
          this.display();
        });
      });

    if (settings.cursor.allowAddDir) {
      new Setting(containerEl)
        .setName("Extra read-only directories")
        .setDesc(
          "One absolute directory path per line passed via --add-dir (read-only under --mode ask).",
        )
        .addTextArea((textarea) => {
          textarea.inputEl.addClass("lectio-settings-textarea");
          textarea
            .setPlaceholder("D:\\workspace\\reference-docs")
            .setValue(settings.cursor.extraDirs.join("\n"))
            .onChange(async (value) => {
              await this.host.updateSettings((draft) => {
                draft.cursor.extraDirs = parseMultilineList(value);
              });
            });
        });
    }

    // ── OpenAI-Compatible (DeepSeek / Custom) ────────────────────────────────
    new Setting(containerEl).setName("OpenAI-compatible (DeepSeek / Custom)").setHeading();

    new Setting(containerEl)
      .setName("Provider preset")
      .setDesc("Choose DeepSeek defaults or configure any OpenAI-compatible chat completions endpoint.")
      .addDropdown((dropdown) => {
        dropdown.addOption("deepseek", "DeepSeek");
        dropdown.addOption("custom", "Custom");
        dropdown.setValue(settings.openai.preset);
        dropdown.onChange(async (value) => {
          const preset: OpenAIPreset = value === "custom" ? "custom" : "deepseek";
          await this.host.updateSettings((draft) => {
            draft.openai.preset = preset;
            if (preset === "deepseek") {
              draft.openai.baseUrl = DEEPSEEK_BASE_URL;
              draft.openai.models = DEEPSEEK_DEFAULT_MODELS.map((model) => model.id);
            }
          });
          this.display();
        });
      });

    new Setting(containerEl)
      .setName("Base URL")
      .setDesc("OpenAI-compatible API root URL (without /chat/completions).")
      .addText((text) => {
        text
          .setPlaceholder(DEEPSEEK_BASE_URL)
          .setValue(settings.openai.baseUrl)
          .onChange(async (value) => {
            await this.host.updateSettings((draft) => {
              draft.openai.baseUrl = value.trim();
            });
          });
      });

    new Setting(containerEl)
      .setName("Models")
      .setDesc("One model ID per line shown in the sidebar model selector.")
      .addTextArea((textarea) => {
        textarea.inputEl.addClass("lectio-settings-textarea");
        textarea
          .setPlaceholder(DEEPSEEK_DEFAULT_MODELS.map((model) => model.id).join("\n"))
          .setValue(settings.openai.models.join("\n"))
          .onChange(async (value) => {
            await this.host.updateSettings((draft) => {
              draft.openai.models = parseMultilineList(value);
            });
          });
      });

    const keyVm = getApiKeyViewModel(settings);
    let pendingKeyInput = "";
    const commitApiKey = async (): Promise<void> => {
      const trimmed = pendingKeyInput.trim();
      if (trimmed.length === 0) {
        return;
      }
      pendingKeyInput = "";
      await this.host.updateSettings((draft) => {
        draft.openai.apiKey = trimmed;
      });
      this.display();
    };

    const apiKeySetting = new Setting(containerEl)
      .setName("API key")
      .setDesc(
        `${keyVm.statusLabel}. Stored only in Obsidian local data.json and never logged or written to .tmp/.`,
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.inputEl.spellcheck = false;
        text.setPlaceholder(keyVm.inputPlaceholder);
        // Never populate raw secret into DOM value; keep blank until user enters a new key.
        text.setValue("");
        text.onChange((value) => {
          pendingKeyInput = value;
        });
        text.inputEl.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void commitApiKey();
          }
        });
      })
      .addButton((button) => {
        button
          .setButtonText(keyVm.isConfigured ? "Replace key" : "Save key")
          .setCta()
          .onClick(async () => {
            await commitApiKey();
          });
      });

    if (keyVm.isConfigured) {
      apiKeySetting.addButton((button) => {
        button
          .setButtonText("Clear key")
          .setWarning()
          .onClick(async () => {
            pendingKeyInput = "";
            await this.host.updateSettings((draft) => {
              draft.openai.apiKey = "";
            });
            this.display();
          });
      });
    }
  }
}
