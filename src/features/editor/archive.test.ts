import { afterEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../../api";
import { agentApi, type ToolCallResponse } from "../../api/agent";
import type {
  MokaFile,
  RunRecord,
  RunStepRecord,
  WorkflowNode,
} from "../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../shared/domain/fixtures";
import {
  lastArchiveOutcome,
  nodePending,
  unarchivedItem,
  unarchivedItems,
} from "./archive";
import { switchCandidateAndAdopt } from "./interactions/storyAdoption";
import { useProjectStore } from "./stores/projectStore";

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
});

/** The tool's own answer for an adoption that changed nothing. */
function answered(moka: MokaFile, commands: unknown[]): ToolCallResponse {
  return {
    ok: true,
    tool: "canvas.adopt_story",
    version: 1,
    kind: "command",
    summary: "Adopted",
    data: {},
    commands,
    assetsAdded: [],
    assetsUpdated: [],
    assetsRemoved: [],
    baseRevision: moka.metadata.revision,
    revision: moka.metadata.revision,
    updatedAt: "2026-01-02T00:00:00.000Z",
    warnings: [],
    reload: false,
  };
}

/** The production image card the fixture links to the hero's main picture. */
function heroCard(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.story?.target.kind === "element",
  )!;
}

function heroSlot(moka: MokaFile) {
  return moka.stories![0].elements[0].main;
}

/** A run whose one step says what became of archiving its result. */
function runOf(
  moka: MokaFile,
  id: string,
  nodeId: string,
  step: Partial<RunStepRecord>,
): RunRecord {
  return {
    id,
    projectId: moka.metadata.id,
    canvasId: moka.canvas[0].id,
    requestedNodeIds: [nodeId],
    status: "succeeded",
    executorKey: "provider",
    graphHash: "graph",
    parameters: {},
    steps: [{ nodeId, status: "succeeded", ...step }],
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("what a run recorded about archiving", () => {
  it("answers from the newest run that drove the node", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = heroCard(moka);
    const older = runOf(moka, "run-old", node.id, {
      archived: false,
      archiveError: "the story slot is gone",
    });
    const newer = runOf(moka, "run-new", node.id, { archived: true });

    expect(lastArchiveOutcome([newer, older], node.id)).toEqual({
      archived: true,
    });
    expect(lastArchiveOutcome([older], node.id)).toEqual({
      archived: false,
      error: "the story slot is gone",
    });
    expect(lastArchiveOutcome([newer], "another-node")).toBeNull();
  });
});

describe("results the story is not using", () => {
  it("finds a production card whose result the story has moved away from", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const node = heroCard(moka);
    heroSlot(moka).takes.push({
      assetIds: [ids.partnerMain],
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    expect(unarchivedItem(moka, moka.canvas[0], node, [])).toEqual({
      nodeId: node.id,
      title: node.title,
      resultSlotId: "result",
      drift: true,
    });
  });

  it("keeps the server's whole reason when the archive failed", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const node = heroCard(moka);
    heroSlot(moka).takes.push({
      assetIds: [ids.partnerMain],
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    const runs = [
      runOf(moka, "run-1", node.id, {
        archived: false,
        archiveError:
          "setStorySlot refused: story slot is full (STORY_SLOT_FULL)\nstoryId=story-1",
      }),
    ];

    const item = unarchivedItem(moka, moka.canvas[0], node, runs);

    expect(item?.archiveError).toContain("STORY_SLOT_FULL");
    expect(item?.archiveError).toContain("storyId=story-1");
    expect(item?.drift).toBe(true);
  });

  it("finds a result the run never managed to archive into an empty place", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = heroCard(moka);
    heroSlot(moka).takes = [];
    const runs = [
      runOf(moka, "run-1", node.id, {
        archived: false,
        archiveError:
          "card was run with inputs digest-old, but its inputs are now digest-new: the result is kept as a candidate",
      }),
    ];

    expect(unarchivedItem(moka, moka.canvas[0], node, runs)).toMatchObject({
      nodeId: node.id,
      resultSlotId: "result",
      drift: false,
    });
  });

  it("does not call a set the story is already holding, waiting for a choice, unarchived", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = cardWithTwoCandidates(moka);
    heroSlot(moka).pending = pendingSet(2, 2);
    heroSlot(moka).takes.push({
      assetIds: [storyIds().partnerMain],
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    // The story is showing another take, but the run's pictures are already
    // there waiting for the reader to say which is the main one.
    expect(unarchivedItem(moka, moka.canvas[0], node, [])).toBeNull();
  });

  it("says nothing about a card the story is using, a draft card, or a card whose target is gone", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = heroCard(moka);
    // The story is using exactly what this card shows, even though the run
    // before a retry recorded a failure.
    const runs = [
      runOf(moka, "run-1", node.id, {
        archived: false,
        archiveError: "the story slot was busy",
      }),
    ];
    expect(unarchivedItem(moka, moka.canvas[0], node, runs)).toBeNull();

    const draft = buildCanvasStoryMokaFile();
    const draftCard = heroCard(draft);
    draftCard.story!.mode = "draft";
    heroSlot(draft).takes.push({
      assetIds: [storyIds().partnerMain],
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    expect(unarchivedItem(draft, draft.canvas[0], draftCard, [])).toBeNull();

    const gone = buildCanvasStoryMokaFile();
    const goneCard = heroCard(gone);
    goneCard.story = {
      storyId: storyIds().story,
      target: { kind: "element", elementId: "element-deleted", view: "main" },
      mode: "production",
    };
    expect(unarchivedItem(gone, gone.canvas[0], goneCard, [])).toBeNull();
  });

  it("lists every such card on the canvas", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    heroSlot(moka).takes.push({
      assetIds: [ids.partnerMain],
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    const items = unarchivedItems(moka, moka.canvas[0], []);

    expect(items.map((item) => item.nodeId)).toContain(heroCard(moka).id);
    // The act's video is a two-part take with only one of its cards on the
    // board, so the story's take is not what this canvas holds either.
    expect(items.map((item) => item.nodeId)).toContain(
      canvasStoryIds().actVideoNode,
    );
  });
});

/** The hero card with two answered candidates from one run. */
function cardWithTwoCandidates(moka: MokaFile): WorkflowNode {
  const ids = storyIds();
  const run = canvasStoryIds().run;
  const node = heroCard(moka);
  node.data = {
    ...node.data,
    resultSlots: [
      {
        id: "first",
        status: "succeeded",
        assetId: ids.heroMain,
        isPrimary: true,
        runId: run,
        digest: "digest-one",
      },
      {
        id: "second",
        status: "succeeded",
        assetId: ids.heroSheet,
        isPrimary: false,
        runId: run,
        digest: "digest-two",
      },
    ],
  };
  return node;
}

/** The story's waiting set, of which `arrived` pictures have landed. */
function pendingSet(count: number, arrived: number) {
  const ids = storyIds();
  const files = [ids.heroMain, ids.heroSheet, ids.sceneMain];
  return {
    jobId: canvasStoryIds().run,
    count,
    takes: files.slice(0, arrived).map((assetId) => ({
      assetIds: [assetId],
      createdAt: "2026-01-02T00:00:00.000Z",
    })),
  };
}

describe("a set of pictures waiting to be chosen between", () => {
  it("pairs each picture with the card's own slot for it", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const node = cardWithTwoCandidates(moka);
    heroSlot(moka).pending = pendingSet(2, 2);

    const pending = nodePending(moka, node);

    expect(pending?.jobId).toBe(canvasStoryIds().run);
    expect(pending?.candidates.map((held) => held.slotId)).toEqual([
      "first",
      "second",
    ]);
    expect(pending?.candidates.map((held) => held.assetId)).toEqual([
      ids.heroMain,
      ids.heroSheet,
    ]);
  });

  it("waits until the whole set has arrived, and offers nothing a card does not hold", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = cardWithTwoCandidates(moka);
    heroSlot(moka).pending = pendingSet(3, 2);
    expect(nodePending(moka, node)).toBeNull();

    const other = buildCanvasStoryMokaFile();
    const otherCard = cardWithTwoCandidates(other);
    otherCard.data = { ...otherCard.data, resultSlots: [] };
    heroSlot(other).pending = pendingSet(2, 2);
    expect(nodePending(other, otherCard)).toBeNull();
  });

  it("asks the guard for exactly the slot the reader picked, and for no other", async () => {
    const moka = buildCanvasStoryMokaFile();
    cardWithTwoCandidates(moka);
    heroSlot(moka).pending = pendingSet(2, 2);
    useProjectStore.getState().hydrate({
      root: "/tmp/moka-archive",
      moka,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    });
    vi.spyOn(projectsApi, "applyCommands").mockImplementation(
      async (revision) => ({
        revision: revision + 1,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockResolvedValue(answered(moka, []));
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    const picked = nodePending(held, node)!.candidates[1];

    await switchCandidateAndAdopt(held.canvas[0].id, node.id, picked.slotId);

    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: held.canvas[0].id,
          nodeIds: [node.id],
          resultSlotId: "second",
        },
      }),
    );
    expect(useProjectStore.getState().pending).toHaveLength(0);
  });
});
