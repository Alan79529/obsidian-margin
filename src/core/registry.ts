import type { BackendRegistry, TutorBackend } from "./types";

export type BackendDefaultSelector = (
  backends: readonly TutorBackend[],
  get: (id: string) => TutorBackend | undefined,
) => TutorBackend | undefined;

export interface DefaultBackendRegistryOptions {
  preferredBackendId?: () => string | undefined;
  isBackendConfigured?: (id: string) => boolean;
  selectDefault?: BackendDefaultSelector;
}

/**
 * Vendor-neutral backend registry. UI code must not be imported here.
 */
export class DefaultBackendRegistry implements BackendRegistry {
  private readonly backends = new Map<string, TutorBackend>();
  private readonly options: DefaultBackendRegistryOptions;

  constructor(options: DefaultBackendRegistryOptions = {}) {
    this.options = options;
  }

  register(backend: TutorBackend): void {
    if (backend.id.trim().length === 0) {
      throw new Error("Backend id must be a non-empty string");
    }
    this.backends.set(backend.id, backend);
  }

  get(id: string): TutorBackend | undefined {
    return this.backends.get(id);
  }

  list(): TutorBackend[] {
    return Array.from(this.backends.values());
  }

  getDefault(): TutorBackend {
    const backends = this.list();

    const selected = this.options.selectDefault?.(backends, (id) => this.get(id));
    if (selected) {
      return selected;
    }

    const preferredId = this.options.preferredBackendId?.();
    if (preferredId) {
      const preferred = this.get(preferredId);
      if (preferred) {
        return preferred;
      }
    }

    const isConfigured = this.options.isBackendConfigured;
    if (isConfigured?.("openai-compatible")) {
      const openai = this.get("openai-compatible");
      if (openai) {
        return openai;
      }
    }

    const cursorCli = this.get("cursor-cli");
    if (cursorCli && (!isConfigured || isConfigured("cursor-cli"))) {
      return cursorCli;
    }

    const first = backends[0];
    if (first) {
      return first;
    }

    throw new Error("No tutor backends registered");
  }
}
