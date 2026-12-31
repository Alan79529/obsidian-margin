import { describe, expect, it } from "vitest";
import type { DistilledCard } from "../src/core/types";
import {
  ActiveRunTargetTracker,
  DistillationLifecycleController,
  isPathWithinScope,
  rewriteScopedPath,
} from "../src/ui/sessionLifecycle";

const CREATED_AT = Date.UTC(2026, 11, 31, 15, 0, 0);

function makeCard(overrides: Partial<DistilledCard> = {}): DistilledCard {
  return {
    title: "Mutex ownership",
    body: "A mutex is owned by the locking thread.",
    sourcePath: "notes/locks.md",
    mode: "plain",
    createdAt: CREATED_AT,
    ...overrides,
  };
}

describe("rewriteScopedPath and isPathWithinScope", () => {
  it("rewrites exact files and folder descendants, and ignores unrelated paths", () => {
    expect(rewriteScopedPath("notes\\locks.md", "notes/locks.md", "study/locks.md")).toBe(
      "study/locks.md",
    );
    expect(rewriteScopedPath("notes/locks.md", "notes", "study")).toBe("study/locks.md");
    expect(rewriteScopedPath("notes/locks.md", "other.md", "renamed.md")).toBe("notes/locks.md");
  });

  it("treats a file and its parent folder as in-scope deletes", () => {
    expect(isPathWithinScope("notes/locks.md", "notes/locks.md")).toBe(true);
    expect(isPathWithinScope("notes/locks.md", "notes")).toBe(true);
    expect(isPathWithinScope("notes/locks.md", "other")).toBe(false);
    expect(isPathWithinScope("", "notes")).toBe(false);
    expect(isPathWithinScope("notes/locks.md", "")).toBe(false);
  });
});

describe("ActiveRunTargetTracker", () => {
  it("migrates getPersistTarget on file rename during streaming", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.handleRename("notes/locks.md", "notes/mutex.md");

    expect(tracker.getPersistTarget(token)).toBe("notes/mutex.md");
    expect(tracker.getSnapshot(token)).toEqual({
      token,
      currentPath: "notes/mutex.md",
      deleted: false,
    });
  });

  it("migrates getPersistTarget on folder rename during streaming", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.handleRename("notes", "study");

    expect(tracker.getPersistTarget(token)).toBe("study/locks.md");
  });

  it("returns null after a file delete during streaming", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.handleDelete("notes/locks.md");

    expect(tracker.getPersistTarget(token)).toBeNull();
    expect(tracker.getSnapshot(token)?.deleted).toBe(true);
  });

  it("returns null after a parent folder delete during streaming", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.handleDelete("notes");

    expect(tracker.getPersistTarget(token)).toBeNull();
  });

  it("returns null for a stale token after a newer run starts", () => {
    const tracker = new ActiveRunTargetTracker();
    const first = tracker.begin("notes/a.md");
    const second = tracker.begin("notes/b.md");

    expect(tracker.getPersistTarget(first)).toBeNull();
    expect(tracker.getSnapshot(first)).toBeNull();
    expect(tracker.getPersistTarget(second)).toBe("notes/b.md");
  });

  it("ignores unrelated rename and delete events", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.handleRename("other/topic.md", "other/renamed.md");
    tracker.handleDelete("other");

    expect(tracker.getPersistTarget(token)).toBe("notes/locks.md");
    expect(tracker.getSnapshot(token)?.deleted).toBe(false);
  });

  it("clears the persist target only when end() matches the active token", () => {
    const tracker = new ActiveRunTargetTracker();
    const token = tracker.begin("notes/locks.md");

    tracker.end(token + 1);
    expect(tracker.getPersistTarget(token)).toBe("notes/locks.md");

    tracker.end(token);
    expect(tracker.getPersistTarget(token)).toBeNull();
  });
});

describe("DistillationLifecycleController", () => {
  it("blocks overlapping beginDistill while distilling or saving", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md");
    expect(generation).toBe(1);
    expect(controller.isBusy()).toBe(true);
    expect(controller.beginDistill("notes/other.md")).toBeNull();

    expect(controller.completeDistill(generation!, [makeCard()])).toBe(true);
    expect(controller.isBusy()).toBe(false);

    const saveToken = controller.beginSave(generation!);
    expect(saveToken).toBe(1);
    expect(controller.isBusy()).toBe(true);
    expect(controller.beginDistill("notes/other.md")).toBeNull();
  });

  it("binds completed cards to a note renamed during distilling", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;

    expect(controller.handleRename("notes/locks.md", "notes/mutex.md")).toBe(true);
    expect(controller.completeDistill(generation, [makeCard()])).toBe(true);

    const state = controller.getState();
    expect(state.phase).toBe("preview");
    expect(state.sourcePath).toBe("notes/mutex.md");
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0]?.sourcePath).toBe("notes/mutex.md");
  });

  it("updates sourcePath and every card sourcePath on rename during preview", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;
    controller.completeDistill(generation, [
      makeCard({ title: "One" }),
      makeCard({ title: "Two", sourcePath: "notes/locks.md" }),
    ]);

    expect(controller.handleRename("notes", "study")).toBe(true);

    const state = controller.getState();
    expect(state.sourcePath).toBe("study/locks.md");
    expect(state.cards.map((card) => card.sourcePath)).toEqual([
      "study/locks.md",
      "study/locks.md",
    ]);
  });

  it("rejects completeDistill and enters error when the source is deleted while distilling", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;

    expect(controller.handleDelete("notes/locks.md")).toBe(true);
    expect(controller.completeDistill(generation, [makeCard()])).toBe(false);

    const state = controller.getState();
    expect(state.phase).toBe("error");
    expect(state.sourceDeleted).toBe(true);
    expect(state.cards).toEqual([]);
    expect(state.errorMessage).toBe("源笔记已删除，已取消生成卡片。");
  });

  it("returns null from beginSave after the source is deleted during preview", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;
    controller.completeDistill(generation, [makeCard()]);

    expect(controller.handleDelete("notes")).toBe(true);
    expect(controller.beginSave(generation)).toBeNull();
    expect(controller.getState().phase).toBe("preview");
    expect(controller.getState().sourceDeleted).toBe(true);
  });

  it("ignores stale completeSave and failSave after close or a new distill", () => {
    const controller = new DistillationLifecycleController();
    const firstGeneration = controller.beginDistill("notes/locks.md")!;
    controller.completeDistill(firstGeneration, [makeCard()]);
    const firstSaveToken = controller.beginSave(firstGeneration)!;

    expect(controller.close()).toBe(true);
    expect(controller.completeSave(firstGeneration, firstSaveToken, ["cards/a.md"])).toBe(false);
    expect(controller.failSave(firstGeneration, firstSaveToken, "disk full")).toBe(false);
    expect(controller.getState().phase).toBe("idle");
    expect(controller.getState().savedPaths).toEqual([]);

    const secondGeneration = controller.beginDistill("notes/locks.md")!;
    controller.completeDistill(secondGeneration, [makeCard({ title: "Second" })]);
    const secondSaveToken = controller.beginSave(secondGeneration)!;
    expect(controller.completeSave(secondGeneration, secondSaveToken, ["cards/b.md"])).toBe(true);

    const thirdGeneration = controller.beginDistill("notes/other.md")!;
    expect(controller.completeSave(secondGeneration, secondSaveToken, ["cards/stale.md"])).toBe(
      false,
    );
    expect(controller.failSave(secondGeneration, secondSaveToken, "stale")).toBe(false);

    const state = controller.getState();
    expect(state.generation).toBe(thirdGeneration);
    expect(state.phase).toBe("distilling");
    expect(state.sourcePath).toBe("notes/other.md");
    expect(state.savedPaths).toEqual([]);
    expect(state.errorMessage).toBeNull();
  });

  it("returns to preview with errorMessage when failSave matches the active token", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;
    controller.completeDistill(generation, [makeCard()]);
    const saveToken = controller.beginSave(generation)!;

    expect(controller.failSave(generation, saveToken, "unable to write card")).toBe(true);

    const state = controller.getState();
    expect(state.phase).toBe("preview");
    expect(state.errorMessage).toBe("unable to write card");
    expect(state.cards).toHaveLength(1);
    expect(controller.isBusy()).toBe(false);

    const retryToken = controller.beginSave(generation);
    expect(retryToken).not.toBeNull();
    expect(retryToken).not.toBe(saveToken);
    expect(controller.completeSave(generation, retryToken!, ["cards/Mutex-ownership.md"])).toBe(
      true,
    );
    expect(controller.getState().phase).toBe("saved");
  });

  it("ignores stale completeDistill after cancelDistill bumps generation", () => {
    const controller = new DistillationLifecycleController();
    const generation = controller.beginDistill("notes/locks.md")!;

    expect(controller.cancelDistill(generation)).toBe(true);
    expect(controller.completeDistill(generation, [makeCard()])).toBe(false);
    expect(controller.getState().phase).toBe("idle");
  });
});
