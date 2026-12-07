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
  syncStoryProjection,
  type StoryProjectionPlan,
} from "./storyProjection";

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
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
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
