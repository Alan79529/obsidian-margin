import type { DistilledCard } from "../core/types";
import { normalizeNotePath } from "../storage/sessions";

export interface RunTargetSnapshot {
  readonly token: number;
  readonly currentPath: string;
  readonly deleted: boolean;
}

export type DistillationPhase = "idle" | "distilling" | "preview" | "saving" | "saved" | "error";

export interface DistillationState {
  readonly generation: number;
  readonly phase: DistillationPhase;
  readonly sourcePath: string;
  readonly sourceDeleted: boolean;
  readonly cards: readonly DistilledCard[];
  readonly savedPaths: readonly string[];
  readonly errorMessage: string | null;
}

const SOURCE_DELETED_DISTILL_ERROR = "源笔记已删除，已取消生成卡片。";

/**
 * Rewrite `currentPath` when it equals `oldPath` or lives under that folder.
 * Always returns a normalized forward-slash path.
 */
export function rewriteScopedPath(currentPath: string, oldPath: string, newPath: string): string {
  const normCurrent = normalizeNotePath(currentPath);
  const normOld = normalizeNotePath(oldPath);
  const normNew = normalizeNotePath(newPath);
  if (normCurrent === normOld) {
    return normNew;
  }
  if (normCurrent.startsWith(`${normOld}/`)) {
    return `${normNew}/${normCurrent.slice(normOld.length + 1)}`;
  }
  return normCurrent;
}

/**
 * True when `currentPath` is `deletedPath` itself or a descendant of that folder.
 */
export function isPathWithinScope(currentPath: string, deletedPath: string): boolean {
  const normCurrent = normalizeNotePath(currentPath);
  const normDeleted = normalizeNotePath(deletedPath);
  if (normCurrent.length === 0 || normDeleted.length === 0) {
    return false;
  }
  return normCurrent === normDeleted || normCurrent.startsWith(`${normDeleted}/`);
}

function cloneCard(card: DistilledCard): DistilledCard {
  return {
    title: card.title,
    body: card.body,
    sourcePath: card.sourcePath,
    mode: card.mode,
    createdAt: card.createdAt,
  };
}

function cloneCards(cards: readonly DistilledCard[]): DistilledCard[] {
  return cards.map(cloneCard);
}

/**
 * Tracks the target note path of an in-flight chat run so rename/delete
 * events during streaming never resurrect stale or deleted session keys.
 */
export class ActiveRunTargetTracker {
  private nextToken = 0;
  private active: { token: number; currentPath: string; deleted: boolean } | null = null;

  begin(notePath: string): number {
    this.nextToken += 1;
    this.active = {
      token: this.nextToken,
      currentPath: normalizeNotePath(notePath),
      deleted: false,
    };
    return this.nextToken;
  }

  handleRename(oldPath: string, newPath: string): void {
    if (!this.active || this.active.deleted) {
      return;
    }
    this.active.currentPath = rewriteScopedPath(this.active.currentPath, oldPath, newPath);
  }

  handleDelete(deletedPath: string): void {
    if (!this.active) {
      return;
    }
    if (isPathWithinScope(this.active.currentPath, deletedPath)) {
      this.active.deleted = true;
    }
  }

  getPersistTarget(token: number): string | null {
    if (!this.active || this.active.token !== token) {
      return null;
    }
    if (this.active.deleted || this.active.currentPath.length === 0) {
      return null;
    }
    return this.active.currentPath;
  }

  getSnapshot(token: number): RunTargetSnapshot | null {
    if (!this.active || this.active.token !== token) {
      return null;
    }
    return {
      token: this.active.token,
      currentPath: this.active.currentPath,
      deleted: this.active.deleted,
    };
  }

  end(token: number): void {
    if (this.active?.token === token) {
      this.active = null;
    }
  }
}

/**
 * Pure state machine for distillation, inline preview, and async card saving.
 * Generation and save tokens invalidate late callbacks after cancel, close,
 * rename, delete, or a newer distill.
 */
export class DistillationLifecycleController {
  private generation = 0;
  private phase: DistillationPhase = "idle";
  private sourcePath = "";
  private sourceDeleted = false;
  private cards: DistilledCard[] = [];
  private savedPaths: string[] = [];
  private errorMessage: string | null = null;
  private nextSaveToken = 0;
  private activeSaveToken: number | null = null;

  getState(): DistillationState {
    return {
      generation: this.generation,
      phase: this.phase,
      sourcePath: this.sourcePath,
      sourceDeleted: this.sourceDeleted,
      cards: cloneCards(this.cards),
      savedPaths: [...this.savedPaths],
      errorMessage: this.errorMessage,
    };
  }

  isBusy(): boolean {
    return this.phase === "distilling" || this.phase === "saving";
  }

  beginDistill(sourcePath: string): number | null {
    if (this.isBusy()) {
      return null;
    }
    this.generation += 1;
    this.phase = "distilling";
    this.sourcePath = normalizeNotePath(sourcePath);
    this.sourceDeleted = false;
    this.cards = [];
    this.savedPaths = [];
    this.errorMessage = null;
    this.activeSaveToken = null;
    return this.generation;
  }

  handleRename(oldPath: string, newPath: string): boolean {
    if (this.phase === "idle" || this.sourceDeleted || this.sourcePath.length === 0) {
      return false;
    }
    const rewritten = rewriteScopedPath(this.sourcePath, oldPath, newPath);
    if (rewritten === this.sourcePath) {
      return false;
    }
    this.sourcePath = rewritten;
    this.cards = this.cards.map((card) => ({
      ...cloneCard(card),
      sourcePath: rewritten,
    }));
    return true;
  }

  handleDelete(deletedPath: string): boolean {
    if (this.phase === "idle") {
      return false;
    }
    if (!isPathWithinScope(this.sourcePath, deletedPath)) {
      return false;
    }
    this.sourceDeleted = true;
    return true;
  }

  completeDistill(generation: number, cards: readonly DistilledCard[]): boolean {
    if (generation !== this.generation || this.phase !== "distilling") {
      return false;
    }
    if (this.sourceDeleted) {
      this.phase = "error";
      this.cards = [];
      this.savedPaths = [];
      this.errorMessage = SOURCE_DELETED_DISTILL_ERROR;
      this.activeSaveToken = null;
      return false;
    }
    this.cards = cards.map((card) => ({
      ...cloneCard(card),
      sourcePath: this.sourcePath || card.sourcePath,
    }));
    this.phase = "preview";
    this.errorMessage = null;
    return true;
  }

  failDistill(generation: number, message: string): boolean {
    if (generation !== this.generation || this.phase !== "distilling") {
      return false;
    }
    this.phase = "error";
    this.errorMessage = message;
    this.activeSaveToken = null;
    return true;
  }

  cancelDistill(generation?: number): boolean {
    if (generation !== undefined && generation !== this.generation) {
      return false;
    }
    this.resetToIdle();
    return true;
  }

  beginSave(generation: number): number | null {
    if (generation !== this.generation || this.phase !== "preview" || this.sourceDeleted) {
      return null;
    }
    this.nextSaveToken += 1;
    this.activeSaveToken = this.nextSaveToken;
    this.phase = "saving";
    this.errorMessage = null;
    return this.activeSaveToken;
  }

  completeSave(generation: number, saveToken: number, savedPaths: readonly string[]): boolean {
    if (
      generation !== this.generation ||
      this.phase !== "saving" ||
      this.activeSaveToken !== saveToken
    ) {
      return false;
    }
    this.phase = "saved";
    this.savedPaths = [...savedPaths];
    this.errorMessage = null;
    this.activeSaveToken = null;
    return true;
  }

  failSave(generation: number, saveToken: number, message: string): boolean {
    if (
      generation !== this.generation ||
      this.phase !== "saving" ||
      this.activeSaveToken !== saveToken
    ) {
      return false;
    }
    this.phase = "preview";
    this.errorMessage = message;
    this.activeSaveToken = null;
    return true;
  }

  close(generation?: number): boolean {
    if (generation !== undefined && generation !== this.generation) {
      return false;
    }
    this.resetToIdle();
    return true;
  }

  private resetToIdle(): void {
    this.generation += 1;
    this.phase = "idle";
    this.sourcePath = "";
    this.sourceDeleted = false;
    this.cards = [];
    this.savedPaths = [];
    this.errorMessage = null;
    this.activeSaveToken = null;
  }
}
