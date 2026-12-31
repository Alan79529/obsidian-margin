import { Plugin } from "obsidian";

/**
 * Lectio v0.1 plugin entrypoint scaffold.
 * Sidebar view, storage, and vendor-neutral backends are added in follow-up slices.
 */
export default class LectioPlugin extends Plugin {
  override async onload(): Promise<void> {
    // Minimal scaffold entrypoint; view registration and backend wiring arrive next.
  }

  override onunload(): void {
    // Nothing to clean up in the minimal scaffold.
  }
}
