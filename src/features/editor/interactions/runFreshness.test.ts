import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  projectsApi,
  runsApi,
  type CanvasRunDigest,
  type ModelsView,
} from "../../../api";
import type { MokaFile, RunRecord } from "../../../shared/domain";
import { buildCanvasStoryMokaFile } from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore, isBoundary } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { useRunDigestStore } from "../stores/runDigestStore";
import { useRunStore } from "../stores/runStore";
import { dismissNodeStale, rerunNode } from "./runFreshness";

const DIGEST = "fnv1a64:1111111111111111";
const MODELS_REVISION = 7;

function hydrate(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-freshness",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useModelStore.setState({ view: { revision: MODELS_REVISION } as ModelsView });
  return moka;
}

function imageNode(moka: MokaFile) {
  return moka.canvas[0].nodes.find((node) => node.kind === "image")!;
}

function digestAnswer(moka: MokaFile, nodeId: string): CanvasRunDigest {
  return {
    canvasId: moka.canvas[0].id,
    documentRevision: moka.metadata.revision,
    modelsRevision: MODELS_REVISION,
    digests: { [nodeId]: DIGEST },
  };
}

function record(id: string, moka: MokaFile, nodeId: string): RunRecord {
  return {
    id,
    projectId: moka.metadata.id,
    canvasId: moka.canvas[0].id,
    requestedNodeIds: [nodeId],
    status: "succeeded",
    executorKey: "provider",
    graphHash: "graph",
    parameters: {},
    steps: [],
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useRunStore.getState().reset();
  useRunDigestStore.getState().reset();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useRunStore.getState().reset();
  useRunDigestStore.getState().reset();
  useModelStore.getState().reset();
});

describe("dismissing a stale result", () => {
  it("writes the dedicated command for the digest on screen and starts nothing", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    const run = node.run;
    vi.spyOn(runsApi, "digest").mockResolvedValue(digestAnswer(moka, node.id));
    const start = vi.spyOn(runsApi, "start");
    const saved = vi
      .spyOn(projectsApi, "applyCommands")
      .mockImplementation(async (revision) => ({
        revision: revision + 1,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }));

    await expect(dismissNodeStale(moka.canvas[0].id, node.id)).resolves.toBe(
      true,
    );

    expect(saved).toHaveBeenCalledTimes(1);
    const [, commands] = saved.mock.calls[0];
    expect(commands).toEqual([
      {
        type: "dismissNodeStale",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        currentDigest: DIGEST,
      },
    ]);
    const held = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((candidate) => candidate.id === node.id)!;
    expect(held.runDismissed).toBe(DIGEST);
    // Hiding a warning is not a run: neither the stamp nor a result moved, and
    // no paid request was made.
    expect(held.run).toEqual(run);
    expect(start).not.toHaveBeenCalled();

    const entry = useHistoryStore.getState().undoStack.at(-1);
    expect(entry && !isBoundary(entry) ? entry.inverseCommands : null).toEqual([
      {
        type: "dismissNodeStale",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        currentDigest: node.runDismissed ?? null,
      },
    ]);
  });

  it("refuses, and says why, when no digest describes the document", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    vi.spyOn(runsApi, "digest").mockRejectedValue(
      new ApiError({
        code: "VALIDATION_FAILED",
        message: "The model behind this node cannot be resolved",
        status: 422,
        details: { modelId: "painter" },
      }),
    );
    const start = vi.spyOn(runsApi, "start");
    const saved = vi.spyOn(projectsApi, "applyCommands");

    await expect(dismissNodeStale(moka.canvas[0].id, node.id)).resolves.toBe(
      false,
    );

    expect(saved).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    const held = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((candidate) => candidate.id === node.id)!;
    expect(held.runDismissed).toBe(node.runDismissed);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain(
      "The model behind this node cannot be resolved",
    );
    expect(toast?.detail).toContain("painter");
  });

  it("keeps the command waiting and reports it when the save does not land", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    vi.spyOn(runsApi, "digest").mockResolvedValue(digestAnswer(moka, node.id));
    vi.spyOn(projectsApi, "applyCommands").mockRejectedValue(
      new ApiError({
        code: "TRANSPORT",
        message: "The server is not answering",
        status: 0,
      }),
    );

    await expect(dismissNodeStale(moka.canvas[0].id, node.id)).resolves.toBe(
      false,
    );

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain("The server is not answering");
    expect(useProjectStore.getState().pending).toHaveLength(1);
  });
});

describe("recalculating a result", () => {
  it("asks for one run of that one card and opens it", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    const start = vi
      .spyOn(runsApi, "start")
      .mockResolvedValue(record("run-1", moka, node.id));
    vi.spyOn(runsApi, "follow").mockReturnValue(() => {});

    await expect(rerunNode(moka.canvas[0].id, node.id)).resolves.toBe(true);

    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(moka.canvas[0].id, [node.id], undefined);
    expect(useRunStore.getState().selectedRunId).toBe("run-1");
  });

  it("opens the task already running instead of starting a second one", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    const start = vi.spyOn(runsApi, "start").mockRejectedValue(
      new ApiError({
        code: "NODE_RUN_IN_PROGRESS",
        message: "This node is already running",
        status: 409,
        details: { currentRunId: "run-9", nodeId: node.id },
      }),
    );

    await expect(rerunNode(moka.canvas[0].id, node.id)).resolves.toBe(false);

    expect(start).toHaveBeenCalledTimes(1);
    expect(useRunStore.getState().selectedRunId).toBe("run-9");
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("info");
    expect(toast?.detail).toContain("run-9");
  });

  it("shows the server's own words when a run is refused for any other reason", async () => {
    const moka = hydrate();
    const node = imageNode(moka);
    vi.spyOn(runsApi, "start").mockRejectedValue(
      new ApiError({
        code: "RUN_VALIDATION_FAILED",
        message: "The model behind this card is not configured",
        status: 422,
        details: { issues: [{ code: "MODEL_MISSING", nodeId: node.id }] },
      }),
    );

    await expect(rerunNode(moka.canvas[0].id, node.id)).resolves.toBe(false);

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain(
      "The model behind this card is not configured",
    );
    expect(toast?.detail).toContain("MODEL_MISSING");
    expect(useRunStore.getState().selectedRunId).toBeNull();
  });
});
