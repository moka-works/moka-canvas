// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { batchApi } from "../../../api";
import type { CanvasBatchPlan } from "../../../api/batch";
import type { ExtensionCatalog, MokaFile } from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useBatchPlanStore } from "../stores/batchPlanStore";
import { useEditorStore } from "../stores/editorStore";
import { useExtensionStore } from "../stores/extensionStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { BatchPlanDialog } from "./BatchPlanDialog";

const { startCanvasBatch } = vi.hoisted(() => ({
  startCanvasBatch: vi.fn(),
}));

vi.mock("../interactions/batchCoordinator", () => ({ startCanvasBatch }));

const MODELS_REVISION = 7;

/** One installed definition, so a ceiling can be filled in from the catalog. */
const CATALOG = {
  root: "/tmp/moka-batch-nodes",
  nodes: [{ id: "upscale", limits: { maxModelCalls: 2 } }],
  problems: [],
} as unknown as ExtensionCatalog;

let moka: MokaFile;

function fullPlan(over: Partial<CanvasBatchPlan> = {}): CanvasBatchPlan {
  const ids = storyIds();
  return {
    planId: "plan-1",
    canvasId: moka.canvas[0].id,
    documentRevision: moka.metadata.revision,
    modelsRevision: MODELS_REVISION,
    planDigest: "digest-1",
    scope: { kind: "chapter", storyId: ids.story, chapterId: ids.chapterFirst },
    mode: "missing",
    items: [
      {
        nodeId: "n-1",
        title: "Shot 1",
        kind: "image",
        reason: "missing",
        dependencies: [],
        digest: "digest-shot-1",
        model: "painter",
        capability: "image",
        extensionId: null,
      },
      {
        nodeId: "n-2",
        title: "Shot 2",
        kind: "image",
        reason: "upstream",
        dependencies: ["n-1"],
        digest: "digest-shot-2",
        model: "painter",
        capability: "image",
        extensionId: null,
      },
    ],
    skipped: [
      { nodeId: "n-3", title: "Shot 3", reason: "fresh" },
      { nodeId: "n-4", title: "Shot 4", reason: "notRequested" },
    ],
    blocked: [
      {
        nodeId: "n-5",
        title: "Shot 5",
        reason: "INPUT_UNRESOLVED",
        detail: "The reference image port has no card wired into it.",
      },
    ],
    nativeCallsByModel: [
      { model: "painter", capability: "image", count: 3 },
      { model: "sounder", capability: "audio", count: 1 },
    ],
    extensionNodes: [
      { nodeId: "n-6", title: "Restyle", extensionId: "restyle", maxCalls: 5 },
      { nodeId: "n-7", title: "Upscale", extensionId: "upscale" },
      { nodeId: "n-8", title: "Gone", extensionId: "not-installed" },
    ],
    addedUpstream: 2,
    maxConcurrentRuns: 3,
    ...over,
  };
}

async function openDialog(plan: CanvasBatchPlan) {
  vi.spyOn(batchApi, "plan").mockResolvedValue(plan);
  render(<BatchPlanDialog />);
  act(() => {
    useBatchPlanStore
      .getState()
      .open({ canvasId: plan.canvasId, scope: plan.scope, mode: plan.mode });
  });
  await screen.findByTestId("batch-plan-dialog");
  if (plan !== null) {
    await waitFor(() =>
      expect(screen.getByTestId("batch-plan-scope")).toBeTruthy(),
    );
  }
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useBatchPlanStore.getState().close();
  useModelStore.getState().reset();
  useExtensionStore.getState().reset();
  useExtensionStore.setState({ catalog: CATALOG });
  useEditorStore.setState({ selection: { nodeIds: [], edgeIds: [] } });
  moka = buildCanvasStoryMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-batch-dialog",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useModelStore.setState({ view: { revision: MODELS_REVISION } as never });
  startCanvasBatch.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  act(() => useBatchPlanStore.getState().close());
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useModelStore.getState().reset();
  useExtensionStore.getState().reset();
});

describe("the batch plan dialog", () => {
  it("says what would run, what is skipped, and what cannot", async () => {
    await openDialog(fullPlan());

    const dialog = screen.getByTestId("batch-plan-dialog");
    expect(
      within(dialog).getByTestId("batch-plan-scope").textContent,
    ).toContain("This chapter");
    expect(
      within(dialog).getByTestId("batch-plan-scope").textContent,
    ).toContain("Generate what is missing");

    const counts = within(dialog).getByTestId("batch-plan-counts").textContent;
    expect(counts).toContain("Will generate 2 nodes");
    expect(counts).toContain("1 result is already current and is skipped");
    expect(counts).toContain("1 node is outside this mode");
    expect(counts).toContain("2 upstream nodes are added");

    const calls = within(dialog).getByTestId("batch-plan-calls").textContent;
    expect(calls).toContain("painter");
    expect(calls).toContain("image");
    expect(calls).toContain("3");

    expect(within(dialog).getByText("Model calls")).toBeTruthy();
    expect(within(dialog).getByText("Extension nodes")).toBeTruthy();
    expect(within(dialog).getByText("Cannot run yet")).toBeTruthy();
    expect(
      within(dialog).getByText(/A queued node can be cancelled/),
    ).toBeTruthy();
  });

  it("shows an extension's own ceiling, and no number where none is known", async () => {
    await openDialog(fullPlan());

    const extensions = screen.getByTestId("batch-plan-extensions");
    expect(
      within(extensions).getByText(
        "The script decides how many calls it makes; the definition allows at most 5.",
      ),
    ).toBeTruthy();
    expect(
      within(extensions).getByText(
        "The script decides how many calls it makes; the definition allows at most 2.",
      ),
    ).toBeTruthy();
    // The installed catalog holds no definition for this one, and nothing is
    // made up to fill the gap.
    expect(
      within(extensions).getAllByText(
        "The script decides how many calls it makes, so no count is shown.",
      ),
    ).toHaveLength(1);
  });

  it("shows what the server said about each card that cannot run", async () => {
    await openDialog(fullPlan());

    const blocked = screen.getByTestId("batch-plan-blocked");
    expect(within(blocked).getByText("Shot 5")).toBeTruthy();
    expect(within(blocked).getByText("INPUT_UNRESOLVED")).toBeTruthy();
    expect(
      within(blocked).getByText(
        "The reference image port has no card wired into it.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId("batch-plan-blocked-n-5"));

    expect(useEditorStore.getState().selection.nodeIds).toEqual(["n-5"]);
    // The plan stays open: the card was pointed at, not taken away from.
    expect(screen.getByTestId("batch-plan-dialog")).toBeTruthy();
  });

  it("starts the batch once and closes when the reader confirms", async () => {
    const plan = fullPlan();
    await openDialog(plan);

    const confirm = screen.getByTestId("batch-plan-confirm");
    expect(confirm).toHaveProperty("disabled", false);
    expect(confirm.textContent).toBe("Run 2 nodes");

    fireEvent.click(confirm);

    expect(startCanvasBatch).toHaveBeenCalledTimes(1);
    expect(startCanvasBatch).toHaveBeenCalledWith(plan);
    expect(useBatchPlanStore.getState().ask).toBeNull();
  });

  it("says why there is nothing to run and refuses to start an empty batch", async () => {
    await openDialog(fullPlan({ items: [], addedUpstream: 0, mode: "stale" }));

    expect(screen.getByTestId("batch-plan-empty").textContent).toBe(
      "No result here is out of date.",
    );
    expect(screen.queryByTestId("batch-plan-counts")).toBeNull();
    const confirm = screen.getByTestId("batch-plan-confirm");
    expect(confirm).toHaveProperty("disabled", true);

    fireEvent.click(confirm);

    expect(startCanvasBatch).not.toHaveBeenCalled();
    expect(screen.getByTestId("batch-plan-dialog")).toBeTruthy();
  });

  it("refuses a plan the canvas has moved away from, and asks for a new one", async () => {
    await openDialog(fullPlan());

    // The document moved after the list was drawn.
    act(() => {
      useProjectStore.setState((state) => ({
        moka: state.moka
          ? {
              ...state.moka,
              metadata: {
                ...state.moka.metadata,
                revision: state.moka.metadata.revision + 1,
              },
            }
          : null,
      }));
    });

    await waitFor(() =>
      expect(screen.getByTestId("batch-plan-stale").textContent).toContain(
        "The canvas changed while this plan was open.",
      ),
    );
    const confirm = screen.getByTestId("batch-plan-confirm");
    expect(confirm).toHaveProperty("disabled", true);
    fireEvent.click(confirm);
    expect(startCanvasBatch).not.toHaveBeenCalled();

    const asked = vi.mocked(batchApi.plan);
    // The server reads the document as it stands now, so the new plan is of
    // the revision this window holds.
    asked.mockImplementation(async () =>
      fullPlan({
        documentRevision: useProjectStore.getState().moka!.metadata.revision,
      }),
    );
    fireEvent.click(screen.getByTestId("batch-plan-replan"));
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByTestId("batch-plan-stale")).toBeNull(),
    );
    expect(screen.getByTestId("batch-plan-confirm")).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("re-checks at the click, so a document that moved unannounced is not run", async () => {
    await openDialog(fullPlan());

    // Moved without telling anything that draws: what the click reads is
    // newer than what the screen was drawn from.
    const held = useProjectStore.getState().moka!;
    held.metadata.revision += 1;

    fireEvent.click(screen.getByTestId("batch-plan-confirm"));

    expect(startCanvasBatch).not.toHaveBeenCalled();
    expect(screen.getByTestId("batch-plan-stale")).toBeTruthy();
  });

  it("refuses a plan the model configuration has moved away from", async () => {
    await openDialog(fullPlan());

    act(() => {
      useModelStore.setState({
        view: { revision: MODELS_REVISION + 1 } as never,
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("batch-plan-stale")).toBeTruthy(),
    );
    expect(screen.getByTestId("batch-plan-confirm")).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("closes on Escape without starting anything", async () => {
    await openDialog(fullPlan());

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByTestId("batch-plan-dialog")).toBeNull();
    expect(startCanvasBatch).not.toHaveBeenCalled();
  });
});
