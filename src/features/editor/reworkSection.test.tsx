// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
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
import { ReworkSection } from "./panels/ReworkSection";
import { useEditorStore } from "./stores/editorStore";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";

const T1 = "2026-01-01T00:00:01.000Z";

/** The production image card the fixture links to the hero's main picture. */
function heroCard(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.story?.target.kind === "element",
  )!;
}

function slotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/** One file per cell, and the whole list the card carries once they join it. */
function cells(
  held: ResultSlot[],
  rows: number,
  cols: number,
): LocalResultReport {
  const entries: ResourceEntry[] = Array.from(
    { length: rows * cols },
    (_, index) => ({
      id: `cell-${index + 1}`,
      name: `hero-cell-${index + 1}.png`,
      path: `assets/images/hero-cell-${index + 1}.png`,
      mime: "image/png",
      bytes: 512,
      createdAt: T1,
      updatedAt: T1,
    }),
  );
  const candidates: ResultSlot[] = entries.map((entry, index) => ({
    id: `result-${held.length + index + 1}`,
    status: "succeeded",
    assetId: entry.id,
    isPrimary: false,
    runId: "local-run",
    digest: "local-digest",
    source: {
      kind: "local",
      tool: "split",
      params: { rows, cols },
      fromAssetId: storyIds().heroMain,
    },
  }));
  return {
    slots: [...held, ...candidates],
    entries,
    revision: 9,
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
}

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

let opened: MokaFile;
let nodeId: string;

/** The section as the inspector shows it: reading the card as the store holds it. */
function Harness() {
  const moka = useProjectStore((state) => state.moka);
  if (moka === null) return null;
  const canvas = moka.canvas[0];
  const node = canvas.nodes.find((held) => held.id === nodeId);
  return node ? <ReworkSection canvas={canvas} node={node} /> : null;
}

function openWith(moka: MokaFile) {
  opened = moka;
  nodeId = heroCard(moka).id;
  useProjectStore.getState().hydrate({
    root: "/tmp/rework-section",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  render(<Harness />);
  return screen.getByTestId("rework-section");
}

/** The section as it stands now, after whatever the last ask changed. */
function section(): HTMLElement {
  return screen.getByTestId("rework-section");
}

beforeEach(() => {
  useHistoryStore.getState().clear();
  useEditorStore.setState({
    selection: { nodeIds: [], edgeIds: [] },
    promptPanel: null,
    pictureTool: null,
    gridChoices: {},
  });
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({ revision: revision + 1, updatedAt: T1 }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
});

describe("the one entry into changing a picture", () => {
  it("offers both ways on the card's own picture", async () => {
    openWith(buildCanvasStoryMokaFile());

    fireEvent.click(within(section()).getByTestId("rework-fine-tune"));
    const ways = within(section()).getByTestId("rework-fine-tune-ways");
    expect(ways.textContent).toContain("picture, prompt and model");

    // The words open the card's own prompt panel, which is where its prompt
    // and model already live.
    await act(async () => {
      fireEvent.click(within(ways).getByTestId("rework-whole-picture"));
    });
    expect(useEditorStore.getState().promptPanel).toEqual({
      nodeId,
      focus: true,
    });
    expect(useEditorStore.getState().selection.nodeIds).toEqual([nodeId]);

    // The region opens the existing mask painter on the picture the card shows.
    fireEvent.click(within(section()).getByTestId("rework-fine-tune"));
    await act(async () => {
      fireEvent.click(within(section()).getByTestId("rework-marked-region"));
    });
    expect(useEditorStore.getState().pictureTool).toEqual({
      nodeId,
      assetId: storyIds().heroMain,
      tool: "repaint",
    });
  });

  it("is not offered on a card that is not producing for the story", () => {
    const draft = buildCanvasStoryMokaFile();
    heroCard(draft).story = { ...heroCard(draft).story!, mode: "draft" };

    openWith(draft);

    expect(within(section()).queryByTestId("rework-fine-tune")).toBeNull();
  });
});

describe("splitting a grid picture into cells", () => {
  it("files one candidate per cell and adopts none of them", async () => {
    openWith(buildCanvasStoryMokaFile());
    const held = slotsOf(heroCard(opened));
    const ask = vi
      .spyOn(canvasApi, "localResult")
      .mockResolvedValue(cells(held, 2, 2));
    const adopt = vi.spyOn(agentApi, "callTool");

    await act(async () => {
      fireEvent.click(within(section()).getByTestId("rework-split-2x2"));
    });

    expect(ask).toHaveBeenCalledWith(opened.canvas[0].id, nodeId, "split", {
      rows: 2,
      cols: 2,
    });
    expect(adopt).not.toHaveBeenCalled();
    const listed = within(section()).getByTestId("local-candidates");
    expect(within(listed).getAllByTestId("local-candidate-adopt")).toHaveLength(
      4,
    );
    // What each cell was made from is on the card to read: the tool, the grid,
    // and the picture the grid was.
    const said = within(listed).getAllByTestId("local-candidate-source")[0]
      .textContent;
    expect(said).toContain("Split");
    expect(said).toContain("2 × 2");
    expect(said).toContain("hero-main");
  });

  it("shows the server's whole reason when a division is refused", async () => {
    openWith(buildCanvasStoryMokaFile());
    vi.spyOn(canvasApi, "localResult").mockRejectedValue(
      new ApiError({
        code: "RESULT_SLOT_LIMIT",
        message:
          "A division into 5 by 5 makes 25 pieces, and a card lists at most 24 results; divide it into fewer pieces",
        status: 400,
        details: { nodeId },
      }),
    );

    await act(async () => {
      fireEvent.click(within(section()).getByTestId("rework-split-3x3"));
    });

    const said = within(section()).getByTestId("rework-refused");
    expect(said.textContent).toContain("a card lists at most 24 results");
    expect(said.textContent).toContain("nodeId");
    expect(within(section()).queryByTestId("local-candidates")).toBeNull();
  });

  it("asks the guard for exactly the cell the reader picked", async () => {
    openWith(buildCanvasStoryMokaFile());
    const held = slotsOf(heroCard(opened));
    vi.spyOn(canvasApi, "localResult").mockResolvedValue(cells(held, 2, 2));
    const call = vi.spyOn(agentApi, "callTool").mockResolvedValue(answered([]));
    await act(async () => {
      fireEvent.click(within(section()).getByTestId("rework-split-2x2"));
    });

    const buttons = within(section()).getAllByTestId("local-candidate-adopt");
    await act(async () => {
      fireEvent.click(buttons[1]);
    });

    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: opened.canvas[0].id,
          nodeIds: [nodeId],
          resultSlotId: "result-3",
        },
      }),
    );
  });
});
