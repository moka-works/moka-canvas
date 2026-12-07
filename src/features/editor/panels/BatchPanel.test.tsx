// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { agentApi, type ToolCallResponse } from "../../../api/agent";
import type { CanvasBatchPlan } from "../../../api";
import type {
  MokaFile,
  NodeId,
  RunId,
  RunRecord,
} from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useBatchStore } from "../stores/batchStore";
import { useProjectStore } from "../stores/projectStore";
import { useRunStore } from "../stores/runStore";
import { BatchPanel } from "./BatchPanel";

const PLAN: CanvasBatchPlan = {
  planId: "plan-1",
  canvasId: "canvas-1" as CanvasBatchPlan["canvasId"],
  documentRevision: 3,
  modelsRevision: 7,
  planDigest: "fnv1a64:plan",
  scope: { kind: "nodes", nodeIds: ["a", "b"] as NodeId[] },
  mode: "all",
  items: [
    {
      nodeId: "a" as NodeId,
      title: "Card a",
      kind: "image",
      reason: "requested",
      dependencies: [],
      digest: "digest-a",
      model: null,
      capability: null,
      extensionId: null,
    },
    {
      nodeId: "b" as NodeId,
      title: "Card b",
      kind: "image",
      reason: "requested",
      dependencies: ["a" as NodeId],
      digest: "digest-b",
      model: null,
      capability: null,
      extensionId: null,
    },
  ],
  skipped: [],
  blocked: [],
  nativeCallsByModel: [],
  extensionNodes: [],
  addedUpstream: 0,
  maxConcurrentRuns: 2,
};

beforeEach(() => {
  useBatchStore.getState().clear();
});

afterEach(() => {
  cleanup();
  useBatchStore.getState().clear();
  useProjectStore.getState().close();
  useRunStore.getState().reset();
  vi.restoreAllMocks();
});

describe("the batch panel", () => {
  it("says so when no batch was started", () => {
    render(<BatchPanel />);

    expect(screen.getByTestId("batch-panel").textContent).toContain(
      "No batch is running.",
    );
  });

  it("lists every node with its state, the whole reason, and what can be done", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
      useBatchStore.getState().setItem("a" as NodeId, {
        status: "failed",
        runId: "run-1" as RunId,
        error: "the provider refused: quota exhausted\nrunId=run-1",
      });
    });

    render(<BatchPanel />);

    expect(screen.getByTestId("batch-summary").textContent).toContain(
      "0 done · 1 failed · 0 blocked · 0 cancelled",
    );
    expect(screen.getByTestId("batch-item-a").textContent).toContain("Card a");
    expect(screen.getByTestId("batch-item-a").textContent).toContain("Failed");
    // The whole of what the server said, not a headline.
    expect(screen.getByTestId("batch-item-error-a").textContent).toContain(
      "the provider refused: quota exhausted",
    );
    expect(screen.getByTestId("batch-view-a")).toBeTruthy();
    expect(screen.getByTestId("batch-retry-a")).toBeTruthy();
    expect(screen.getByTestId("batch-cancel-b")).toBeTruthy();
    expect(screen.getByTestId("batch-cancel-rest")).toBeTruthy();
    // A node is still waiting to be submitted, so the record stays.
    expect(screen.getByTestId("batch-close").hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("cancels a queued node from the panel", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
    });
    render(<BatchPanel />);

    fireEvent.click(screen.getByTestId("batch-cancel-b"));

    expect(useBatchStore.getState().items.b.status).toBe("cancelled");
    expect(screen.getByTestId("batch-summary").textContent).toContain(
      "0 done · 0 failed · 0 blocked · 1 cancelled",
    );
  });

  it("keeps the record while something is still going", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
      useBatchStore.getState().setItem("a" as NodeId, {
        status: "running",
        runId: "run-1" as RunId,
      });
    });

    render(<BatchPanel />);

    expect(screen.getByTestId("batch-item-a").textContent).toContain(
      "Generating",
    );
    expect(screen.getByTestId("batch-close").hasAttribute("disabled")).toBe(
      true,
    );
  });
});

/** A project whose hero card holds a result the story is not using. */
function unarchivedProject(): { moka: MokaFile; nodeId: string } {
  const moka = buildCanvasStoryMokaFile();
  const ids = storyIds();
  const node = moka.canvas[0].nodes.find(
    (held) => held.story?.target.kind === "element",
  )!;
  moka.stories![0].elements[0].main.takes.push({
    assetIds: [ids.partnerMain],
    createdAt: "2026-01-02T00:00:00.000Z",
  });
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-batch-archive",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  return { moka, nodeId: node.id };
}

function answered(moka: MokaFile): ToolCallResponse {
  return {
    ok: true,
    tool: "canvas.adopt_story",
    version: 1,
    kind: "command",
    summary: "Adopted",
    data: {},
    commands: [],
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

describe("the batch panel's unarchived list", () => {
  it("names what the story is not using, keeps the whole reason, and retries through the guard", async () => {
    const { moka, nodeId } = unarchivedProject();
    const run: RunRecord = {
      id: "run-1" as RunId,
      projectId: moka.metadata.id,
      canvasId: moka.canvas[0].id,
      requestedNodeIds: [nodeId as NodeId],
      status: "succeeded",
      executorKey: "provider",
      graphHash: "graph",
      parameters: {},
      steps: [
        {
          nodeId: nodeId as NodeId,
          status: "succeeded",
          archived: false,
          archiveError:
            "setStorySlot refused: the story slot is full (STORY_SLOT_FULL)\nstoryId=story-1",
        },
      ],
      cancelRequested: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    act(() => {
      useRunStore.setState({ runs: [run] });
      useBatchStore.getState().begin({
        ...PLAN,
        canvasId: moka.canvas[0].id,
        items: PLAN.items.slice(0, 1).map((item) => ({
          ...item,
          nodeId: nodeId as NodeId,
          title: "Hero",
        })),
      });
      useBatchStore.getState().setItem(nodeId as NodeId, {
        status: "done",
        runId: "run-1" as RunId,
      });
    });
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockResolvedValue(answered(moka));

    render(<BatchPanel />);

    expect(screen.getByTestId("batch-unarchived").textContent).toContain(
      "Generated, not archived",
    );
    expect(screen.getByTestId(`batch-unarchived-${nodeId}`)).toBeTruthy();
    expect(
      screen.getByTestId(`batch-unarchived-reason-${nodeId}`).textContent,
    ).toContain("STORY_SLOT_FULL");

    await act(async () => {
      fireEvent.click(screen.getByTestId(`batch-archive-retry-${nodeId}`));
    });

    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: moka.canvas[0].id,
          nodeIds: [nodeId],
          resultSlotId: "result",
        },
      }),
    );
  });
});
