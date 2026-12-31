import type { CardExportHook } from "./types";

/**
 * Typed v0.2 extension-point registry for card export hooks.
 * v0.1 writes Markdown locally and does not invoke registered hooks automatically.
 */
export class CardExportHookRegistry {
  private readonly hooks = new Map<string, CardExportHook>();

  register(hook: CardExportHook): () => void {
    const id = hook.id.trim();
    if (id.length === 0) {
      throw new Error("Card export hook id must be a non-empty string");
    }

    this.hooks.set(id, hook);

    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      if (this.hooks.get(id) === hook) {
        this.hooks.delete(id);
      }
    };
  }

  unregister(id: string): boolean {
    return this.hooks.delete(id.trim());
  }

  get(id: string): CardExportHook | undefined {
    return this.hooks.get(id.trim());
  }

  list(): readonly CardExportHook[] {
    return Array.from(this.hooks.values());
  }

  clear(): void {
    this.hooks.clear();
  }

  get size(): number {
    return this.hooks.size;
  }
}
