// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { batchApi } from "../../../api";
import type { CanvasBatchPlan } from "../../../api/batch";
import type { MokaFile, WorkflowNode } from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useBatchPlanStore } from "../stores/batchPlanStore";
import { useEditorStore } from "../stores/editorStore";
import { useExtensionStore } from "../stores/extensionStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { ContextMenu } from "./ContextMenu";
import { StoryStageBar } from "./StoryStageBar";
import { TopBar } from "./TopBar";

let moka: MokaFile;

function asked(): { canvasId: string; scope: unknown; mode: string } | null {
  const ask = useBatchPlanStore.getState().ask;
  return ask === null ? null : { ...ask };
}

function openMenuOn(nodeIds: string[], targetId = nodeIds[0]) {
  act(() => {
    useEditorStore.getState().setSelection({ nodeIds, edgeIds: [] });
    useEditorStore.getState().openContextMenu({
      x: 40,
      y: 40,
      target: { kind: "node", nodeId: targetId },
    });
  });
}

function groupNode(): WorkflowNode {
  return {
    id: "group-1",
    kind: "group",
    title: "Act group",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    zIndex: 20,
    ports: [],
    data: { color: "#888888", childNodeIds: [] },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useBatchPlanStore.getState().close();
  useExtensionStore.getState().reset();
  useEditorStore.setState({
    selection: { nodeIds: [], edgeIds: [] },
    contextMenu: null,
  });
  moka = buildCanvasStoryMokaFile();
  moka.canvas[0].nodes.push(groupNode());
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-batch-entries",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  vi.spyOn(batchApi, "plan").mockResolvedValue({
    planId: "plan-1",
    canvasId: moka.canvas[0].id,
    documentRevision: moka.metadata.revision,
    modelsRevision: 1,
    planDigest: "digest-1",
    scope: { kind: "nodes", nodeIds: [] },
    mode: "missing",
    items: [],
    skipped: [],
    blocked: [],
    nativeCallsByModel: [],
    extensionNodes: [],
    addedUpstream: 0,
    maxConcurrentRuns: 1,
  } satisfies CanvasBatchPlan);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  act(() => useBatchPlanStore.getState().close());
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useExtensionStore.getState().reset();
});

describe("the entries that open a batch plan", () => {
  it("offers the three modes on a group card, for that group", () => {
    openMenuOn(["group-1"]);
    render(<ContextMenu />);

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Generate what is missing" }),
    );
    expect(asked()).toEqual({
      canvasId: moka.canvas[0].id,
      scope: { kind: "group", groupId: "group-1" },
      mode: "missing",
    });
    act(() => useBatchPlanStore.getState().close());

    openMenuOn(["group-1"]);
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: "Recalculate what is out of date",
      }),
    );
    expect(asked()?.mode).toBe("stale");
    expect(asked()?.scope).toEqual({ kind: "group", groupId: "group-1" });
  });

  it("offers the three modes on a chosen set of cards, for those cards", () => {
    const [first, second] = moka.canvas[0].nodes;
    openMenuOn([first.id, second.id], first.id);
    render(<ContextMenu />);

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Run everything again" }),
    );

    expect(asked()).toEqual({
      canvasId: moka.canvas[0].id,
      scope: { kind: "nodes", nodeIds: [first.id, second.id] },
      mode: "all",
    });
  });

  it("offers no batch on a single card that is not a group", () => {
    const first = moka.canvas[0].nodes[0];
    openMenuOn([first.id]);
    render(<ContextMenu />);

    expect(
      screen.queryByRole("menuitem", { name: "Generate what is missing" }),
    ).toBeNull();
  });

  it("offers one act's and one chapter's modes in the production bar", () => {
    const ids = storyIds();
    render(<StoryStageBar canvas={moka.canvas[0]} />);

    fireEvent.click(
      screen.getByTestId(`production-batch-act-${ids.act}-stale`),
    );
    expect(asked()).toEqual({
      canvasId: moka.canvas[0].id,
      scope: {
        kind: "act",
        storyId: ids.story,
        chapterId: ids.chapterFirst,
        actId: ids.act,
      },
      mode: "stale",
    });
    act(() => useBatchPlanStore.getState().close());

    fireEvent.click(
      screen.getByTestId(
        `production-batch-chapter-${ids.chapterSecond}-missing`,
      ),
    );
    expect(asked()).toEqual({
      canvasId: moka.canvas[0].id,
      scope: {
        kind: "chapter",
        storyId: ids.story,
        chapterId: ids.chapterSecond,
      },
      mode: "missing",
    });
  });

  it("offers the chapter on the board in the canvas bar", () => {
    const ids = storyIds();
    render(<TopBar onBack={() => undefined} onExport={() => undefined} />);

    fireEvent.click(screen.getByTestId("canvas-batch-missing"));

    expect(asked()).toEqual({
      canvasId: moka.canvas[0].id,
      scope: {
        kind: "chapter",
        storyId: ids.story,
        chapterId: ids.chapterFirst,
      },
      mode: "missing",
    });
  });

  it("offers nothing in the canvas bar on a board with no story behind it", () => {
    const plain = structuredClone(moka);
    delete plain.canvas[0].storyId;
    useProjectStore.getState().hydrate({
      root: "/tmp/moka-batch-entries",
      moka: plain,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    });
    render(<TopBar onBack={() => undefined} onExport={() => undefined} />);

    expect(screen.queryByTestId("canvas-batch-missing")).toBeNull();
  });
});
