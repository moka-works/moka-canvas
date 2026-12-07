import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, batchApi, projectsApi } from "../../../api";
import type { CanvasBatchPlan, BatchExtensionNode } from "../../../api/batch";
import type { ExtensionDefinition, MokaFile } from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  actBatchScope,
  batchPlanIsStale,
  canvasChapterScope,
  chapterBatchScope,
  extensionCallCeiling,
  groupBatchScope,
  nodesBatchScope,
  planCanvasBatch,
  storyBatchScopes,
  withKnownCeilings,
} from "./batchPlan";

const MODELS_REVISION = 7;

function plan(over: Partial<CanvasBatchPlan> = {}): CanvasBatchPlan {
  return {
    planId: "plan-1",
    canvasId: "canvas-1",
    documentRevision: 3,
    modelsRevision: MODELS_REVISION,
    planDigest: "digest-1",
    scope: { kind: "nodes", nodeIds: ["n-1"] },
    mode: "missing",
    items: [],
    skipped: [],
    blocked: [],
    nativeCallsByModel: [],
    extensionNodes: [],
    addedUpstream: 0,
    maxConcurrentRuns: 2,
    ...over,
  };
}

function hydrate(moka: MokaFile = buildCanvasStoryMokaFile()): MokaFile {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-batch-plan",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useModelStore.setState({
    view: { revision: MODELS_REVISION } as never,
  });
  return moka;
}

beforeEach(() => {
  vi.useFakeTimers();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useModelStore.getState().reset();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useModelStore.getState().reset();
});

describe("what an entry point asks about", () => {
  it("names the cards chosen, the group, the act and the chapter", () => {
    expect(nodesBatchScope(["a", "b"])).toEqual({
      kind: "nodes",
      nodeIds: ["a", "b"],
    });
    expect(groupBatchScope("g-1")).toEqual({ kind: "group", groupId: "g-1" });
    expect(actBatchScope("s-1", "c-1", "a-1")).toEqual({
      kind: "act",
      storyId: "s-1",
      chapterId: "c-1",
      actId: "a-1",
    });
    expect(chapterBatchScope("s-1", "c-1")).toEqual({
      kind: "chapter",
      storyId: "s-1",
      chapterId: "c-1",
    });
  });

  it("copies the chosen cards, so a later selection cannot move the scope", () => {
    const chosen = ["a"];
    const scope = nodesBatchScope(chosen);
    chosen.push("b");
    expect(scope).toEqual({ kind: "nodes", nodeIds: ["a"] });
  });

  it("reads the chapters and acts of the story the board writes through to", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const scopes = storyBatchScopes(moka, ids.story);
    expect(scopes.map((chapter) => chapter.chapterId)).toEqual([
      ids.chapterFirst,
      ids.chapterSecond,
    ]);
    expect(scopes[0].acts).toEqual([
      {
        actId: ids.act,
        title: expect.any(String),
        chapterId: ids.chapterFirst,
      },
    ]);
    expect(storyBatchScopes(moka, "no-such-story")).toEqual([]);
    expect(storyBatchScopes(null, ids.story)).toEqual([]);
  });

  it("names the chapter a board shows, and none when it shows several", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    expect(canvasChapterScope(moka, moka.canvas[0])).toEqual(
      chapterBatchScope(ids.story, ids.chapterFirst),
    );

    const both = structuredClone(moka);
    const canvas = both.canvas[0];
    const linked = canvas.nodes.find(
      (node) => node.id === canvasStoryIds().actVideoNode,
    )!;
    canvas.nodes.push({
      ...structuredClone(linked),
      id: "act-video-second",
      story: {
        storyId: ids.story,
        target: {
          kind: "actVideo",
          chapterId: ids.chapterSecond,
          actId: "act-2",
        },
        mode: "production",
      },
    });
    expect(canvasChapterScope(both, canvas)).toBeNull();
  });

  it("says nothing for a board that writes through to no story", () => {
    const moka = buildCanvasStoryMokaFile();
    const plain = structuredClone(moka);
    delete plain.canvas[0].storyId;
    expect(canvasChapterScope(plain, plain.canvas[0])).toBeNull();
    expect(canvasChapterScope(null, plain.canvas[0])).toBeNull();
  });

  it("falls back to the only chapter when no card names one", () => {
    const moka = structuredClone(buildCanvasStoryMokaFile());
    const ids = storyIds();
    const story = moka.stories![0];
    story.chapters = story.chapters.filter(
      (chapter) => chapter.id === ids.chapterFirst,
    );
    moka.canvas[0].nodes = moka.canvas[0].nodes.filter(
      (node) => node.id !== canvasStoryIds().actVideoNode,
    );
    expect(canvasChapterScope(moka, moka.canvas[0])).toEqual(
      chapterBatchScope(ids.story, ids.chapterFirst),
    );
  });
});

describe("whether a plan still describes this window", () => {
  it("holds while the document and the models are where the plan saw them", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: 3,
        modelsRevision: MODELS_REVISION,
        pending: 0,
      }),
    ).toBe(false);
  });

  it("is stale once the document has moved", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: 4,
        modelsRevision: MODELS_REVISION,
        pending: 0,
      }),
    ).toBe(true);
  });

  it("is stale while an edit of the reader's has not gone out", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: 3,
        modelsRevision: MODELS_REVISION,
        pending: 1,
      }),
    ).toBe(true);
  });

  it("is stale once the model configuration has moved", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: 3,
        modelsRevision: MODELS_REVISION + 1,
        pending: 0,
      }),
    ).toBe(true);
  });

  it("does not call a plan stale for a window that never read the models", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: 3,
        modelsRevision: null,
        pending: 0,
      }),
    ).toBe(false);
  });

  it("is stale with no project open at all", () => {
    expect(
      batchPlanIsStale(plan(), {
        documentRevision: null,
        modelsRevision: MODELS_REVISION,
        pending: 0,
      }),
    ).toBe(true);
  });
});

describe("what an extension node may be shown", () => {
  const definition = (maxModelCalls: unknown): ExtensionDefinition =>
    ({ id: "def-1", limits: { maxModelCalls } }) as ExtensionDefinition;

  it("takes the ceiling an installed definition declares", () => {
    expect(extensionCallCeiling(definition(4))).toBe(4);
    expect(extensionCallCeiling(definition(0))).toBeNull();
    expect(extensionCallCeiling(definition(undefined))).toBeNull();
    expect(extensionCallCeiling(undefined)).toBeNull();
  });

  it("fills in what it knows and invents nothing for the rest", () => {
    const nodes: BatchExtensionNode[] = [
      { nodeId: "n-1", title: "One", extensionId: "def-1" },
      { nodeId: "n-2", title: "Two", extensionId: "def-2", maxCalls: 9 },
      { nodeId: "n-3", title: "Three", extensionId: null },
    ];
    expect(
      withKnownCeilings(nodes, (id) =>
        id === "def-1" ? definition(4) : undefined,
      ),
    ).toEqual([
      { nodeId: "n-1", title: "One", extensionId: "def-1", maxCalls: 4 },
      { nodeId: "n-2", title: "Two", extensionId: "def-2", maxCalls: 9 },
      { nodeId: "n-3", title: "Three", extensionId: null },
    ]);
  });
});

describe("asking the server what a batch would do", () => {
  it("puts the reader's edits away before it asks", async () => {
    const moka = hydrate();
    const canvas = moka.canvas[0];
    const node = canvas.nodes[0];
    useProjectStore.getState().applyLocal([
      {
        type: "moveNodes",
        canvasId: canvas.id,
        positions: { [node.id]: { x: 12, y: 34 } },
      },
    ]);
    const saved = vi
      .spyOn(projectsApi, "applyCommands")
      .mockImplementation(async (revision) => ({
        revision: revision + 1,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }));
    const asked = vi.spyOn(batchApi, "plan").mockResolvedValue(plan());

    const answer = await planCanvasBatch(
      canvas.id,
      chapterBatchScope("story-1", "chapter-first"),
      "missing",
    );

    expect(saved).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledWith(
      canvas.id,
      { kind: "chapter", storyId: "story-1", chapterId: "chapter-first" },
      "missing",
      undefined,
    );
    expect(answer).toEqual(plan());
    expect(useAppStore.getState().toasts).toHaveLength(0);
  });

  it("refuses, and says why, while an edit cannot be put away", async () => {
    const moka = hydrate();
    const canvas = moka.canvas[0];
    const node = canvas.nodes[0];
    useProjectStore.getState().applyLocal([
      {
        type: "moveNodes",
        canvasId: canvas.id,
        positions: { [node.id]: { x: 12, y: 34 } },
      },
    ]);
    vi.spyOn(projectsApi, "applyCommands").mockRejectedValue(
      new Error("The server is not answering"),
    );
    const asked = vi.spyOn(batchApi, "plan");

    await expect(
      planCanvasBatch(canvas.id, nodesBatchScope([node.id]), "missing"),
    ).resolves.toBeNull();

    expect(asked).not.toHaveBeenCalled();
    expect(useProjectStore.getState().pending).toHaveLength(1);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.message).toBe("Could not plan this batch");
    expect(toast?.detail).toContain("The server is not answering");
  });

  it("shows the server's own words when the plan is refused", async () => {
    const moka = hydrate();
    const canvas = moka.canvas[0];
    vi.spyOn(batchApi, "plan").mockRejectedValue(
      new ApiError({
        code: "VALIDATION_FAILED",
        message: "The model behind this node cannot be resolved",
        status: 422,
        details: { modelId: "painter" },
      }),
    );

    await expect(
      planCanvasBatch(canvas.id, nodesBatchScope(["n-1"]), "all"),
    ).resolves.toBeNull();

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.message).toBe("Could not plan this batch");
    expect(toast?.detail).toContain(
      "The model behind this node cannot be resolved",
    );
    expect(toast?.detail).toContain("painter");
  });

  it("says nothing when the reader closed the question first", async () => {
    const moka = hydrate();
    const canvas = moka.canvas[0];
    vi.spyOn(batchApi, "plan").mockRejectedValue(
      new Error("The request was aborted"),
    );
    const controller = new AbortController();
    controller.abort();

    await expect(
      planCanvasBatch(
        canvas.id,
        nodesBatchScope(["n-1"]),
        "missing",
        controller.signal,
      ),
    ).resolves.toBeNull();

    expect(useAppStore.getState().toasts).toHaveLength(0);
  });
});
