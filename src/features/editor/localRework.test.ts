import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../../api";
import { agentApi, type ToolCallResponse } from "../../api/agent";
import { canvasApi, type LocalResultReport } from "../../api/canvas";
import { ApiError } from "../../api/client";
import type {
  MokaFile,
  ResourceEntry,
  ResultSlot,
  WorkflowNode,
} from "../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../shared/domain/fixtures";
import { undo } from "./commands/execute";
import {
  fileLocalResult,
  gridConstraint,
  localCandidates,
  withGridConstraint,
} from "./interactions/localRework";
import { guardedAdopt } from "./interactions/storyAdoption";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";

const T1 = "2026-01-01T00:00:01.000Z";

/** The production image card the fixture links to the hero's main picture. */
function heroCard(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.story?.target.kind === "element",
  )!;
}

function heroSlot(moka: MokaFile) {
  return moka.stories![0].elements[0].main;
}

function slotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/** One file per piece, named the way the tool names what it makes. */
function pieces(count: number): ResourceEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `cell-${index + 1}`,
    name: `lake-cell-${index + 1}.png`,
    path: `assets/images/lake-cell-${index + 1}.png`,
    mime: "image/png",
    bytes: 512,
    createdAt: T1,
    updatedAt: T1,
  }));
}

/**
 * What the server answers with: the whole list the card now carries, each new
 * candidate beside the result the card shows and never in place of it.
 */
function answerFor(
  held: ResultSlot[],
  made: ResourceEntry[],
  tool: string,
  params: Record<string, unknown>,
  fromAssetId: string,
): LocalResultReport {
  const candidates: ResultSlot[] = made.map((entry, index) => ({
    id: `result-${held.length + index + 1}`,
    status: "succeeded",
    assetId: entry.id,
    isPrimary: false,
    runId: "local-run",
    digest: "local-digest",
    source: { kind: "local", tool, params, fromAssetId },
  }));
  return {
    slots: [...held, ...candidates],
    entries: made,
    revision: 9,
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
}

/** The tool's own answer for an adoption that changed nothing. */
function answered(commands: unknown[]): ToolCallResponse {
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
    baseRevision: 3,
    revision: 10,
    updatedAt: "2026-01-02T00:00:00.000Z",
    warnings: [],
    reload: false,
    changeSetId: "change-1",
  };
}

beforeEach(() => {
  const moka = buildCanvasStoryMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-rework",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({ revision: revision + 1, updatedAt: T1 }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("a picture tool asked of a card", () => {
  it("files one candidate per piece on the card it was asked about", async () => {
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    const made = pieces(4);
    const ask = vi
      .spyOn(canvasApi, "localResult")
      .mockResolvedValue(
        answerFor(
          slotsOf(node),
          made,
          "split",
          { rows: 2, cols: 2 },
          storyIds().heroMain,
        ),
      );

    const outcome = await fileLocalResult(held.canvas[0].id, node.id, "split", {
      rows: 2,
      cols: 2,
    });

    expect(ask).toHaveBeenCalledWith(held.canvas[0].id, node.id, "split", {
      rows: 2,
      cols: 2,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.slots.map((slot) => slot.assetId)).toEqual([
      "cell-1",
      "cell-2",
      "cell-3",
      "cell-4",
    ]);
    // No node was added: what the tool made joined the card's own results.
    const after = useProjectStore.getState().moka!;
    expect(after.canvas[0].nodes).toHaveLength(held.canvas[0].nodes.length);
    const filed = slotsOf(heroCard(after));
    expect(filed).toHaveLength(5);
    expect(filed[0].isPrimary).toBe(true);
    expect(localCandidates(heroCard(after)).map((slot) => slot.source)).toEqual(
      made.map(() => ({
        kind: "local",
        tool: "split",
        params: { rows: 2, cols: 2 },
        fromAssetId: storyIds().heroMain,
      })),
    );
    // The files behind the candidates are in the registry, and the card still
    // shows the picture it showed.
    expect(after.resources.images.map((entry) => entry.id)).toContain("cell-1");
    expect((heroCard(after).data as { assetId?: string }).assetId).toBe(
      storyIds().heroMain,
    );
    // The filing is one step of the reader's own history, not a second write.
    expect(useProjectStore.getState().pending).toHaveLength(0);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("says the server's whole reason and writes nothing when it refuses", async () => {
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    const before = JSON.stringify(held);
    vi.spyOn(canvasApi, "localResult").mockRejectedValue(
      new ApiError({
        code: "CANVAS_LOCAL_NO_ASSET",
        message:
          "card card-1 holds no picture to work on: it shows no result and has no file of its own",
        status: 400,
        details: { nodeId: node.id, canvasId: held.canvas[0].id },
      }),
    );

    const outcome = await fileLocalResult(held.canvas[0].id, node.id, "crop", {
      ratio: "1:1",
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("holds no picture to work on");
    expect(outcome.reason).toContain("nodeId");
    expect(JSON.stringify(useProjectStore.getState().moka)).toBe(before);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("adopts nothing by itself when it divides a grid", async () => {
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    vi.spyOn(canvasApi, "localResult").mockResolvedValue(
      answerFor(
        slotsOf(node),
        pieces(9),
        "split",
        { rows: 3, cols: 3 },
        storyIds().heroMain,
      ),
    );
    const adopt = vi.spyOn(agentApi, "callTool");

    const outcome = await fileLocalResult(held.canvas[0].id, node.id, "split", {
      rows: 3,
      cols: 3,
    });

    expect(outcome.ok).toBe(true);
    expect(adopt).not.toHaveBeenCalled();
    // The grid picture itself is still the card's own result, and the story is
    // still showing what it was showing.
    expect(currentTakeOf(held)).toEqual([storyIds().heroMain]);
  });
});

describe("taking a local result back", () => {
  it("takes the candidates off the card in one step", async () => {
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    const before = slotsOf(node);
    vi.spyOn(canvasApi, "localResult").mockResolvedValue(
      answerFor(
        before,
        pieces(2),
        "split",
        { rows: 1, cols: 2 },
        storyIds().heroMain,
      ),
    );

    await fileLocalResult(held.canvas[0].id, node.id, "split", {
      rows: 1,
      cols: 2,
    });
    expect(slotsOf(heroCard(useProjectStore.getState().moka!))).toHaveLength(3);

    expect(undo()).toBe(true);

    const after = useProjectStore.getState().moka!;
    expect(slotsOf(heroCard(after))).toEqual(before);
    // The files were made and stay filed; undoing takes the candidates away,
    // not the pictures out of the project.
    expect(after.resources.images.map((entry) => entry.id)).toContain("cell-1");
  });

  it("puts the story back on the take it was showing", async () => {
    const held = useProjectStore.getState().moka!;
    const node = heroCard(held);
    const before = heroSlot(held).takes;
    const call = vi.spyOn(agentApi, "callTool").mockResolvedValue(
      answered([
        {
          type: "setStorySlot",
          storyId: storyIds().story,
          target: { kind: "element", elementId: storyIds().hero, view: "main" },
          slot: {
            takes: [
              ...before,
              { assetIds: ["cell-1"], createdAt: "2026-01-02T00:00:00.000Z" },
            ],
          },
        },
      ]),
    );

    const outcome = await guardedAdopt(held.canvas[0].id, node.id, "result-2");

    expect(outcome.outcome).toBe("adopted");
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: held.canvas[0].id,
          nodeIds: [node.id],
          resultSlotId: "result-2",
        },
      }),
    );
    expect(currentTakeOf(useProjectStore.getState().moka!)).toEqual(["cell-1"]);

    expect(undo()).toBe(true);

    expect(currentTakeOf(useProjectStore.getState().moka!)).toEqual([
      storyIds().heroMain,
    ]);
  });
});

/** The files the hero's place is showing now. */
function currentTakeOf(moka: MokaFile): string[] {
  const takes = heroSlot(moka).takes;
  return takes[takes.length - 1]?.assetIds ?? [];
}

describe("a grid asked for in the prompt", () => {
  it("adds one sentence and the same sentence every time", () => {
    const once = withGridConstraint("A lake at dusk", 2, 2);
    expect(once).toBe(`A lake at dusk\n${gridConstraint(2, 2)}`);
    expect(withGridConstraint("A lake at dusk", 2, 2)).toBe(once);
    expect(withGridConstraint(once, 2, 2)).toBe(once);
  });

  it("replaces the sentence when the grid changes, and never stacks two", () => {
    const first = withGridConstraint("A lake at dusk", 2, 2);
    const second = withGridConstraint(first, 3, 3);

    expect(second).toBe(`A lake at dusk\n${gridConstraint(3, 3)}`);
    expect(second).not.toContain(gridConstraint(2, 2));
  });

  it("asks in the grid's own words when there is nothing else to ask", () => {
    expect(withGridConstraint("", 3, 3)).toBe(gridConstraint(3, 3));
  });
});
