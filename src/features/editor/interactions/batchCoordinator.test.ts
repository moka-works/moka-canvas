import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  batchApi,
  runsApi,
  type BatchItem,
  type CanvasBatchPlan,
  type ModelsView,
} from "../../../api";
import type {
  MokaFile,
  NodeId,
  RunId,
  RunRecord,
  RunStatus,
} from "../../../shared/domain";
import { buildCanvasStoryMokaFile } from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import { useBatchStore } from "../stores/batchStore";
import { useProjectStore } from "../stores/projectStore";
import { useRunDigestStore } from "../stores/runDigestStore";
import { useRunStore } from "../stores/runStore";
import {
  cancelBatchItem,
  cancelBatchQueued,
  clearBatch,
  retryBatchItem,
  startCanvasBatch,
} from "./batchCoordinator";

const MODELS_REVISION = 7;

function hydrate(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-batch",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useModelStore.setState({ view: { revision: MODELS_REVISION } as ModelsView });
  return moka;
}

function planItem(
  nodeId: string,
  dependencies: string[] = [],
  digest: string | null = `digest-${nodeId}`,
): BatchItem {
  return {
    nodeId: nodeId as NodeId,
    title: `Card ${nodeId}`,
    kind: "image",
    reason: "requested",
    dependencies: dependencies as NodeId[],
    digest,
    model: null,
    capability: null,
    extensionId: null,
  };
}

function planOf(
  moka: MokaFile,
  items: BatchItem[],
  maxConcurrentRuns = 2,
  planId = "plan-1",
): CanvasBatchPlan {
  return {
    planId,
    canvasId: moka.canvas[0].id,
    documentRevision: moka.metadata.revision,
    modelsRevision: MODELS_REVISION,
    planDigest: "fnv1a64:plan",
    scope: { kind: "nodes", nodeIds: items.map((item) => item.nodeId) },
    mode: "all",
    items,
    skipped: [],
    blocked: [],
    nativeCallsByModel: [],
    extensionNodes: [],
    addedUpstream: 0,
    maxConcurrentRuns,
  };
}

function digestAnswer(moka: MokaFile, digests: Record<string, string>) {
  return {
    canvasId: moka.canvas[0].id,
    documentRevision: moka.metadata.revision,
    modelsRevision: MODELS_REVISION,
    digests: digests as Record<NodeId, string>,
  };
}

function runRecord(
  moka: MokaFile,
  id: string,
  nodeId: NodeId,
  status: RunStatus,
): RunRecord {
  return {
    id: id as RunId,
    projectId: moka.metadata.id,
    canvasId: moka.canvas[0].id,
    requestedNodeIds: [nodeId],
    status,
    executorKey: "provider",
    graphHash: "graph",
    parameters: {},
    steps: [{ nodeId, status }],
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

interface Failure {
  error?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
}

/** Ends a run in the run store, the way its own record would. */
function endRun(id: string, status: RunStatus, failure: Failure = {}): void {
  useRunStore.setState((state) => ({
    runs: state.runs.map((run) =>
      run.id === id
        ? {
            ...run,
            status,
            ...failure,
            steps: run.steps.map((step) => ({ ...step, status, ...failure })),
          }
        : run,
    ),
  }));
}

/** Answers every start with a fresh running record, and counts what overlaps. */
function stubStarts(moka: MokaFile) {
  const calls: NodeId[][] = [];
  const going = new Set<string>();
  let most = 0;
  let serial = 0;
  const start = vi
    .spyOn(runsApi, "start")
    .mockImplementation(async (_canvasId, nodeIds) => {
      calls.push([...nodeIds]);
      const id = `run-${++serial}`;
      going.add(id);
      most = Math.max(most, going.size);
      return runRecord(moka, id, nodeIds[0], "running");
    });
  return {
    calls,
    start,
    most: () => most,
    end(id: string, status: RunStatus, failure: Failure = {}) {
      going.delete(id);
      endRun(id, status, failure);
    },
  };
}

function items() {
  return useBatchStore.getState().items;
}

beforeEach(() => {
  clearBatch();
  useProjectStore.getState().close();
  useRunStore.getState().reset();
  useRunDigestStore.getState().reset();
  useAppStore.setState({ toasts: [] });
  vi.spyOn(runsApi, "list").mockImplementation(
    async () => useRunStore.getState().runs,
  );
  vi.spyOn(runsApi, "follow").mockReturnValue(() => {});
  vi.spyOn(runsApi, "cancel").mockImplementation(async (id) => {
    const held = useRunStore.getState().runs.find((run) => run.id === id);
    return (
      held ??
      runRecord(buildCanvasStoryMokaFile(), id, "gone" as NodeId, "cancelled")
    );
  });
});

afterEach(() => {
  clearBatch();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useRunStore.getState().reset();
  useRunDigestStore.getState().reset();
  useModelStore.getState().reset();
});

describe("starting a batch", () => {
  it("refuses a plan with nothing to run, and starts nothing", async () => {
    const moka = hydrate();
    const start = vi
      .spyOn(runsApi, "start")
      .mockRejectedValue(new Error("no run may be started"));
    const plan = planOf(moka, []);
    plan.blocked = [
      {
        nodeId: "x" as NodeId,
        title: "Card x",
        reason: "INPUT_UNRESOLVED",
        detail: "the card it reads has no result",
      },
    ];

    await startCanvasBatch(plan);

    expect(start).not.toHaveBeenCalled();
    expect(useBatchStore.getState().planId).toBeNull();
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.message).toBe("Could not start this batch");
    expect(toast?.detail).toContain(
      "This scope holds nothing that can be run.",
    );
    expect(toast?.detail).toContain("INPUT_UNRESOLVED");
    expect(toast?.detail).toContain("the card it reads has no result");
  });

  it("refuses a plan computed from a document that has moved", async () => {
    const moka = hydrate();
    const start = vi
      .spyOn(runsApi, "start")
      .mockRejectedValue(new Error("no run may be started"));
    const plan = planOf(moka, [planItem("a")]);
    plan.documentRevision = moka.metadata.revision + 1;

    await startCanvasBatch(plan);

    expect(start).not.toHaveBeenCalled();
    expect(useBatchStore.getState().planId).toBeNull();
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.message).toBe("Could not start this batch");
    expect(toast?.detail).toContain(
      "The canvas changed while this plan was open.",
    );
    expect(toast?.detail).toContain(
      `documentRevision: planned=${moka.metadata.revision + 1} stored=${moka.metadata.revision}`,
    );
  });

  it("refuses a plan computed from a model configuration that has moved", async () => {
    const moka = hydrate();
    const start = vi
      .spyOn(runsApi, "start")
      .mockRejectedValue(new Error("no run may be started"));
    const plan = planOf(moka, [planItem("a")]);
    plan.modelsRevision = MODELS_REVISION + 1;

    await startCanvasBatch(plan);

    expect(start).not.toHaveBeenCalled();
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.detail).toContain(
      `modelsRevision: planned=${MODELS_REVISION + 1} current=${MODELS_REVISION}`,
    );
  });

  it("refuses a second batch while one is still going", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b" }),
    );
    const runs = stubStarts(moka);

    const first = startCanvasBatch(planOf(moka, [planItem("a")], 1, "plan-1"));
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));

    await startCanvasBatch(planOf(moka, [planItem("b")], 1, "plan-2"));

    expect(runs.calls).toEqual([["a"]]);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.message).toBe("Could not start this batch");
    expect(toast?.detail).toContain("planId=plan-1");

    runs.end("run-1", "succeeded");
    await first;
  });
});

describe("running a batch", () => {
  it("submits one ordinary run per node, in dependency order, never past the ceiling", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, {
        a: "digest-a",
        b: "digest-b",
        c: "digest-c",
        d: "digest-d",
      }),
    );
    const runs = stubStarts(moka);
    const plan = planOf(
      moka,
      [
        planItem("a"),
        planItem("b"),
        planItem("c", ["a"]),
        planItem("d", ["a"]),
      ],
      2,
    );

    const settled = startCanvasBatch(plan);

    await vi.waitFor(() => expect(runs.calls).toHaveLength(2));
    expect(runs.calls).toEqual([["a"], ["b"]]);
    // Nothing that reads a node still generating is asked for.
    expect(items().c.status).toBe("queued");
    expect(items().d.status).toBe("queued");

    runs.end("run-1", "succeeded");
    await vi.waitFor(() => expect(runs.calls).toHaveLength(3));
    expect(runs.calls[2]).toEqual(["c"]);

    runs.end("run-2", "succeeded");
    runs.end("run-3", "succeeded");
    await vi.waitFor(() => expect(runs.calls).toHaveLength(4));
    expect(runs.calls[3]).toEqual(["d"]);

    runs.end("run-4", "succeeded");
    await settled;

    expect(runs.most()).toBeLessThanOrEqual(2);
    expect(items().a.status).toBe("done");
    expect(items().b.status).toBe("done");
    expect(items().c.status).toBe("done");
    expect(items().d.status).toBe("done");
  });

  it("blocks only what reads a node that failed, and keeps the branch beside it going", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b", c: "digest-c" }),
    );
    const runs = stubStarts(moka);
    const plan = planOf(
      moka,
      [planItem("a"), planItem("b", ["a"]), planItem("c")],
      2,
    );

    const settled = startCanvasBatch(plan);
    await vi.waitFor(() => expect(runs.calls).toHaveLength(2));
    expect(runs.calls).toEqual([["a"], ["c"]]);

    runs.end("run-1", "failed", {
      error: "the provider refused: quota exhausted",
      errorCode: "PROVIDER_REFUSED",
      errorDetails: { model: "painter" },
    });

    await vi.waitFor(() => expect(items().b.status).toBe("blocked"));
    expect(items().a.status).toBe("failed");
    expect(items().a.error).toContain("the provider refused: quota exhausted");
    expect(items().a.error).toContain("painter");
    expect(items().b.error).toContain("Blocked by a failed dependency");
    expect(items().b.error).toContain("Card a");
    expect(items().b.error).toContain("the provider refused: quota exhausted");
    // The blocked node is never submitted.
    expect(runs.calls).toHaveLength(2);

    runs.end("run-2", "succeeded");
    await settled;
    expect(items().c.status).toBe("done");
    expect(runs.calls).toHaveLength(2);
  });

  it("attaches to the run that already has this node rather than starting a second", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a" }),
    );
    const start = vi
      .spyOn(runsApi, "start")
      .mockResolvedValue(
        runRecord(moka, "run-existing", "a" as NodeId, "running"),
      );

    const settled = startCanvasBatch(planOf(moka, [planItem("a")], 1));
    await vi.waitFor(() => expect(items().a.status).toBe("running"));
    expect(items().a.runId).toBe("run-existing");
    expect(start).toHaveBeenCalledTimes(1);

    endRun("run-existing", "succeeded");
    await settled;
    expect(items().a.status).toBe("done");
  });

  it("keeps a node queued while another run holds it, and asks again once that run ends", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a" }),
    );
    let asked = 0;
    const start = vi
      .spyOn(runsApi, "start")
      .mockImplementation(async (_canvasId, nodeIds) => {
        asked += 1;
        if (asked === 1) {
          throw new ApiError({
            code: "NODE_RUN_IN_PROGRESS",
            message: "This node is already generating",
            status: 409,
            details: { currentRunId: "run-holder", nodeId: nodeIds[0] },
          });
        }
        return runRecord(moka, "run-mine", nodeIds[0], "running");
      });

    const settled = startCanvasBatch(planOf(moka, [planItem("a")], 1));
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(items().a.status).toBe("queued"));

    // The run that holds the node is still going: nothing is asked again yet.
    useRunStore.setState((state) => ({
      runs: [
        runRecord(moka, "run-holder", "a" as NodeId, "running"),
        ...state.runs,
      ],
    }));
    expect(start).toHaveBeenCalledTimes(1);

    endRun("run-holder", "succeeded");
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(items().a.status).toBe("running"));

    endRun("run-mine", "succeeded");
    await settled;
    expect(items().a.status).toBe("done");
  });
});

describe("what a batch refuses to pay for", () => {
  it("never submits a node whose input moved since the plan was confirmed", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a-now" }),
    );
    const start = vi
      .spyOn(runsApi, "start")
      .mockRejectedValue(new Error("no run may be started"));

    await startCanvasBatch(
      planOf(moka, [planItem("a", [], "digest-a-then")], 1),
    );

    expect(start).not.toHaveBeenCalled();
    expect(items().a.status).toBe("interrupted");
    expect(items().a.error).toContain(
      "The canvas changed while this plan was open.",
    );
    expect(items().a.error).toContain("planned=digest-a-then");
    expect(items().a.error).toContain("current=digest-a-now");
  });

  it("still runs a node whose input moved because this batch drove what it reads", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b-now" }),
    );
    const runs = stubStarts(moka);

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b", ["a"], "digest-b-then")], 1),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));
    runs.end("run-1", "succeeded");

    await vi.waitFor(() => expect(runs.calls).toHaveLength(2));
    expect(runs.calls[1]).toEqual(["b"]);
    runs.end("run-2", "succeeded");
    await settled;
    expect(items().b.status).toBe("done");
  });

  it("never submits a node the server cannot prepare an input for", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(digestAnswer(moka, {}));
    const start = vi
      .spyOn(runsApi, "start")
      .mockRejectedValue(new Error("no run may be started"));

    await startCanvasBatch(planOf(moka, [planItem("a")], 1));

    expect(start).not.toHaveBeenCalled();
    expect(items().a.status).toBe("interrupted");
    expect(items().a.error).toContain(
      "The current input digest is unavailable",
    );
  });
});

describe("cancelling a batch", () => {
  it("cancels a queued node without ever submitting it", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b" }),
    );
    const runs = stubStarts(moka);

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b", ["a"])], 1),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));

    cancelBatchItem("b");
    expect(items().b.status).toBe("cancelled");

    runs.end("run-1", "succeeded");
    await settled;

    // Nothing was started for it, and what was already done stays done.
    expect(runs.calls).toEqual([["a"]]);
    expect(items().a.status).toBe("done");
    expect(items().b.status).toBe("cancelled");
  });

  it("hands a node already generating to the ordinary run's own cancel", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a" }),
    );
    const runs = stubStarts(moka);
    const cancel = vi.spyOn(runsApi, "cancel");

    const settled = startCanvasBatch(planOf(moka, [planItem("a")], 1));
    await vi.waitFor(() => expect(items().a.status).toBe("running"));

    cancelBatchItem("a");
    expect(cancel).toHaveBeenCalledWith("run-1");

    runs.end("run-1", "cancelled");
    await settled;
    expect(items().a.status).toBe("cancelled");
  });

  it("cancels everything that has not started, and submits none of it", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b", c: "digest-c" }),
    );
    const runs = stubStarts(moka);

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b", ["a"]), planItem("c")], 1),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));

    cancelBatchQueued();
    expect(items().b.status).toBe("cancelled");
    expect(items().c.status).toBe("cancelled");

    runs.end("run-1", "succeeded");
    await settled;
    expect(runs.calls).toEqual([["a"]]);
  });

  it("puts the record away without stopping a run already submitted", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b" }),
    );
    const runs = stubStarts(moka);

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b")], 2),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(2));

    clearBatch();
    await settled;
    expect(useBatchStore.getState().planId).toBeNull();
    expect(useBatchStore.getState().items).toEqual({});

    // The runs themselves go on; only what this window recorded is gone.
    expect(useRunStore.getState().runs).toHaveLength(2);
  });
});

describe("asking for one node again", () => {
  it("plans that node again and runs it from the input it has now", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b-now" }),
    );
    const runs = stubStarts(moka);
    const plan = vi
      .spyOn(batchApi, "plan")
      .mockResolvedValue(
        planOf(moka, [planItem("b", [], "digest-b-now")], 1, "plan-2"),
      );

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b", ["a"], "digest-b-then")], 1),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));
    runs.end("run-1", "failed", { error: "the provider refused" });
    await vi.waitFor(() => expect(items().b.status).toBe("blocked"));

    const again = retryBatchItem("b");
    await vi.waitFor(() => expect(runs.calls).toHaveLength(2));

    expect(plan).toHaveBeenCalledWith(
      moka.canvas[0].id,
      { kind: "nodes", nodeIds: ["b"] },
      "all",
    );
    expect(runs.calls[1]).toEqual(["b"]);

    runs.end("run-2", "succeeded");
    await again;
    await settled;
    expect(items().b.status).toBe("done");
  });

  it("says why when the server will not plan that node", async () => {
    const moka = hydrate();
    vi.spyOn(runsApi, "digest").mockResolvedValue(
      digestAnswer(moka, { a: "digest-a", b: "digest-b" }),
    );
    const runs = stubStarts(moka);
    const empty = planOf(moka, [], 1, "plan-2");
    empty.blocked = [
      {
        nodeId: "b" as NodeId,
        title: "Card b",
        reason: "ASSET_MISSING",
        detail: "the reference picture is not on this machine",
      },
    ];
    vi.spyOn(batchApi, "plan").mockResolvedValue(empty);

    const settled = startCanvasBatch(
      planOf(moka, [planItem("a"), planItem("b", ["a"])], 1),
    );
    await vi.waitFor(() => expect(runs.calls).toHaveLength(1));
    runs.end("run-1", "failed", { error: "the provider refused" });
    await vi.waitFor(() => expect(items().b.status).toBe("blocked"));

    await retryBatchItem("b");

    expect(runs.calls).toHaveLength(1);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain("ASSET_MISSING");
    expect(toast?.detail).toContain(
      "the reference picture is not on this machine",
    );
    expect(items().b.status).toBe("blocked");
    await settled;
  });
});
