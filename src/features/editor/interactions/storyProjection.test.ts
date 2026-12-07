import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi, type ToolCallResponse } from "../../../api/agent";
import { ApiError } from "../../../api/client";
import type { DocumentCommand, MokaFile } from "../../../shared/domain";
import { buildCanvasStoryMokaFile } from "../../../shared/domain/fixtures";
import { undo } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  activateStoryProjection,
  observeStoryProjection,
  requestStoryProjection,
  resetStoryProjectionControllers,
  syncStoryProjection,
  type StoryProjectionPlan,
} from "./storyProjection";
import * as canvasActions from "./actions";
import { useStoryProductionStore } from "../stores/storyProductionStore";

function hydrate(moka: MokaFile) {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-test",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

function plan(moka: MokaFile): StoryProjectionPlan {
  return {
    storyId: moka.canvas[0].storyId!,
    canvasId: moka.canvas[0].id,
    createNodes: [],
    createEdges: [],
    createGroups: [],
    updateGroups: [],
    deleteGroups: [],
    updateNodes: [],
    markDraft: [],
    deleteEdges: [],
    warnings: [],
  };
}

function answer(
  moka: MokaFile,
  tool: string,
  data: unknown,
  commands: DocumentCommand[] = [],
): ToolCallResponse {
  return {
    ok: true,
    tool,
    version: 1,
    kind: "command",
    summary: tool,
    data,
    commands,
    assetsAdded: [],
    assetsUpdated: [],
    assetsRemoved: [],
    baseRevision: moka.metadata.revision,
    revision: moka.metadata.revision + (commands.length > 0 ? 1 : 0),
    updatedAt: "2026-01-02T00:00:00.000Z",
    changeSetId: commands.length > 0 ? "cs-project-1" : null,
    warnings: [],
    reload: false,
  };
}

beforeEach(() => {
  resetStoryProjectionControllers();
  useStoryProductionStore.setState({ views: {} });
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.useRealTimers();
  resetStoryProjectionControllers();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("story projection transactions", () => {
  it("applies the preview revision and folds the server batch into one undo", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const preview = plan(moka);
    preview.markDraft.push({ id: "old-card", reason: "target removed" });
    const command: DocumentCommand = {
      type: "renameCanvas",
      canvasId: moka.canvas[0].id,
      name: "Projected",
    };
    const call = vi.spyOn(agentApi, "callTool").mockImplementation((tool) => {
      if (tool === "canvas.story_diff") {
        return Promise.resolve(
          answer(moka, tool, {
            plan: preview,
            baseRevision: moka.metadata.revision,
          }),
        );
      }
      return Promise.resolve(answer(moka, tool, { plan: preview }, [command]));
    });

    expect(await syncStoryProjection(moka.canvas[0].id, preview.storyId)).toBe(
      true,
    );
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenLastCalledWith(
      "canvas.project_story",
      expect.objectContaining({
        input: {
          canvasId: moka.canvas[0].id,
          storyId: preview.storyId,
          baseRevision: moka.metadata.revision,
        },
      }),
    );
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe("Projected");
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.canvas[0].name).toBe(
      moka.canvas[0].name,
    );
  });

  it("does not apply or record history for an empty diff", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const preview = plan(moka);
    const call = vi.spyOn(agentApi, "callTool").mockResolvedValue(
      answer(moka, "canvas.story_diff", {
        plan: preview,
        baseRevision: moka.metadata.revision,
      }),
    );

    expect(await syncStoryProjection(moka.canvas[0].id, preview.storyId)).toBe(
      true,
    );
    expect(call).toHaveBeenCalledTimes(1);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("shows a stale preview's original conflict detail", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const preview = plan(moka);
    preview.markDraft.push({ id: "old-card", reason: "target removed" });
    vi.spyOn(agentApi, "callTool").mockImplementation((tool) => {
      if (tool === "canvas.story_diff") {
        return Promise.resolve(
          answer(moka, tool, {
            plan: preview,
            baseRevision: moka.metadata.revision,
          }),
        );
      }
      return Promise.reject(
        new ApiError({
          code: "CANVAS_PROJECTION_CONFLICT",
          message: "the document moved",
          status: 409,
          details: { currentRevision: moka.metadata.revision + 1 },
        }),
      );
    });

    expect(await syncStoryProjection(moka.canvas[0].id, preview.storyId)).toBe(
      false,
    );
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.detail).toContain("the document moved");
    expect(toast?.detail).toContain("currentRevision");
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });
});

describe("per-canvas automatic projection queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("flushes local work before the first diff and never diffs before the trigger", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvasId = moka.canvas[0].id;
    const storyId = moka.canvas[0].storyId!;
    activateStoryProjection(canvasId);
    useProjectStore
      .getState()
      .applyLocal([{ type: "renameStory", storyId, name: "Locally edited" }]);
    const order: string[] = [];
    const originalFlush = useProjectStore.getState().flush;
    vi.spyOn(useProjectStore.getState(), "flush").mockImplementation(
      async () => {
        order.push("flush");
        useProjectStore.setState({ pending: [], saveStatus: "saved" });
        return originalFlush();
      },
    );
    const preview = plan(moka);
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockImplementation(async (tool) => {
        order.push(tool);
        return answer(moka, tool, {
          plan: preview,
          baseRevision: moka.metadata.revision,
        });
      });

    const requested = requestStoryProjection(canvasId, storyId);
    expect(call).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(await requested).toBe(true);
    expect(order).toEqual(["flush", "canvas.story_diff"]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("coalesces queued changes into the latest diff and never applies in parallel", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvasId = moka.canvas[0].id;
    const storyId = moka.canvas[0].storyId!;
    activateStoryProjection(canvasId);
    const command: DocumentCommand = {
      type: "renameCanvas",
      canvasId,
      name: "Projected",
    };
    let diffs = 0;
    let applies = 0;
    let activeApplies = 0;
    let maxActiveApplies = 0;
    let releaseFirstApply: (() => void) | undefined;
    const firstApply = new Promise<void>((resolve) => {
      releaseFirstApply = resolve;
    });
    const seenChapters: Array<string | undefined> = [];
    vi.spyOn(agentApi, "callTool").mockImplementation(async (tool, input) => {
      const current = useProjectStore.getState().moka!;
      const preview = plan(current);
      preview.markDraft.push({ id: `old-${diffs}`, reason: "changed" });
      if (tool === "canvas.story_diff") {
        diffs += 1;
        seenChapters.push(
          (input as { input: { chapterId?: string } }).input.chapterId,
        );
        return answer(current, tool, {
          plan: preview,
          baseRevision: current.metadata.revision,
        });
      }
      applies += 1;
      activeApplies += 1;
      maxActiveApplies = Math.max(maxActiveApplies, activeApplies);
      if (applies === 1) await firstApply;
      activeApplies -= 1;
      return answer(current, tool, { plan: preview }, [command]);
    });

    const first = requestStoryProjection(canvasId, storyId, "apply", "one");
    await vi.advanceTimersByTimeAsync(60);
    const second = requestStoryProjection(canvasId, storyId, "apply", "two");
    const latest = requestStoryProjection(canvasId, storyId, "apply", "latest");
    await vi.advanceTimersByTimeAsync(60);
    expect(applies).toBe(1);
    releaseFirstApply?.();
    await vi.runAllTimersAsync();
    expect(await Promise.all([first, second, latest])).toEqual([
      true,
      true,
      true,
    ]);
    expect(diffs).toBe(2);
    expect(applies).toBe(2);
    expect(maxActiveApplies).toBe(1);
    expect(seenChapters).toEqual(["one", "latest"]);
  });

  it("previews an external story change without applying it", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvasId = moka.canvas[0].id;
    const storyId = moka.canvas[0].storyId!;
    activateStoryProjection(canvasId);
    const preview = plan(moka);
    preview.createNodes.push(moka.canvas[0].nodes[0]);
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockImplementation(async (tool) =>
        answer(moka, tool, {
          plan: preview,
          baseRevision: moka.metadata.revision,
        }),
      );

    observeStoryProjection(canvasId, storyId, JSON.stringify({ external: 1 }));
    await vi.advanceTimersByTimeAsync(60);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("canvas.story_diff", expect.anything());
    expect(
      useStoryProductionStore.getState().views[canvasId]?.preview,
    ).not.toBe(null);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("fits the first non-empty projection and leaves later viewports alone", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvasId = moka.canvas[0].id;
    const storyId = moka.canvas[0].storyId!;
    activateStoryProjection(canvasId);
    const fit = vi
      .spyOn(canvasActions, "fitViewAction")
      .mockImplementation(() => undefined);
    let change = 0;
    vi.spyOn(agentApi, "callTool").mockImplementation(async (tool) => {
      const current = useProjectStore.getState().moka!;
      const preview = plan(current);
      preview.markDraft.push({ id: "old-card", reason: "changed" });
      if (tool === "canvas.story_diff") {
        return answer(current, tool, {
          plan: preview,
          baseRevision: current.metadata.revision,
        });
      }
      change += 1;
      const command: DocumentCommand = {
        type: "renameCanvas",
        canvasId,
        name: `Projected ${change}`,
      };
      return {
        ...answer(current, tool, { plan: preview }, [command]),
        changeSetId: `projection-${change}`,
      };
    });

    for (let turn = 0; turn < 2; turn += 1) {
      const requested = requestStoryProjection(canvasId, storyId);
      await vi.advanceTimersByTimeAsync(60);
      expect(await requested).toBe(true);
    }
    expect(fit).toHaveBeenCalledTimes(1);
  });
});
