import { create } from "zustand";
import type { CanvasBatchPlan } from "../../../api/batch";
import type { CanvasId, NodeId, RunId } from "../../../shared/domain";

/**
 * Where one node of a batch stands.
 *
 * The coordinator never runs anything itself, so these say nothing about a
 * provider: `running` means an ordinary run was submitted for this node and
 * has not ended, and every other status is the coordinator's own record of
 * what it decided.
 */
export type BatchItemStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "blocked"
  | "cancelled"
  | "interrupted";

export interface BatchItemState {
  status: BatchItemStatus;
  /** The ordinary run this node is being, or was, driven by. */
  runId?: RunId;
  /**
   * What went wrong, in full: the server's own words and the details it
   * answered with, never a bare summary. Kept whole rather than cut, because a
   * batch that only says a node "failed" leaves the reader nothing to act on.
   */
  error?: string;
}

/** How a status reads, wherever one is listed. */
export const BATCH_STATUS_LABEL: Record<BatchItemStatus, string> = {
  queued: "editor:batchRun.queued",
  running: "editor:batchRun.running",
  done: "editor:batchRun.done",
  failed: "editor:batchRun.failed",
  blocked: "editor:batchRun.blocked",
  cancelled: "editor:batchRun.cancelled",
  interrupted: "editor:batchRun.interrupted",
};

interface BatchState {
  planId: string | null;
  planDigest: string | null;
  documentRevision: number | null;
  canvasId: CanvasId | null;
  /** Node ids in plan order, which is dependency order. */
  order: NodeId[];
  titles: Record<NodeId, string>;
  items: Record<NodeId, BatchItemState>;
  /** Takes the plan as the one batch on screen; every item starts queued. */
  begin: (plan: CanvasBatchPlan) => void;
  setItem: (nodeId: NodeId, item: BatchItemState) => void;
  /** Cancels every node that has not been submitted; nothing is billed. */
  cancelQueued: () => void;
  clear: () => void;
}

const EMPTY: Pick<
  BatchState,
  | "planId"
  | "planDigest"
  | "documentRevision"
  | "canvasId"
  | "order"
  | "titles"
  | "items"
> = {
  planId: null,
  planDigest: null,
  documentRevision: null,
  canvasId: null,
  order: [],
  titles: {},
  items: {},
};

/**
 * What one batch is doing, item by item.
 *
 * A record of decisions rather than a second executor: every node here is run
 * by the ordinary workflow runner, and this store only says when it was asked
 * and how it ended. Nothing else in the editor subscribes to it, so an item
 * moving does not redraw a canvas.
 */
export const useBatchStore = create<BatchState>()((set) => ({
  ...EMPTY,

  begin(plan) {
    const items: Record<NodeId, BatchItemState> = {};
    const titles: Record<NodeId, string> = {};
    for (const item of plan.items) {
      items[item.nodeId] = { status: "queued" };
      titles[item.nodeId] = item.title;
    }
    set({
      planId: plan.planId,
      planDigest: plan.planDigest,
      documentRevision: plan.documentRevision,
      canvasId: plan.canvasId,
      order: plan.items.map((item) => item.nodeId),
      titles,
      items,
    });
  },

  setItem(nodeId, item) {
    set((state) =>
      state.items[nodeId] === undefined
        ? state
        : { items: { ...state.items, [nodeId]: item } },
    );
  },

  cancelQueued() {
    set((state) => {
      const items = { ...state.items };
      let changed = false;
      for (const [nodeId, item] of Object.entries(items)) {
        if (item.status !== "queued") continue;
        items[nodeId] = { status: "cancelled" };
        changed = true;
      }
      return changed ? { items } : state;
    });
  },

  clear() {
    set({ ...EMPTY });
  },
}));

/** Whether a batch still has something it might submit or is waiting on. */
export function batchIsActive(): boolean {
  return Object.values(useBatchStore.getState().items).some(
    (item) => item.status === "queued" || item.status === "running",
  );
}

/** The same question, watched by the panel. */
export function useBatchActive(): boolean {
  return useBatchStore((state) =>
    Object.values(state.items).some(
      (item) => item.status === "queued" || item.status === "running",
    ),
  );
}

/** The status of every item, for the gate and for the report. */
export function batchStatuses(): Record<NodeId, BatchItemStatus> {
  const statuses: Record<NodeId, BatchItemStatus> = {};
  for (const [nodeId, item] of Object.entries(useBatchStore.getState().items)) {
    statuses[nodeId] = item.status;
  }
  return statuses;
}
