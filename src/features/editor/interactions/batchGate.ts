import type { NodeId } from "../../../shared/domain";
import type { BatchItemStatus } from "../stores/batchStore";

/** What the gate needs of an item; the plan's own entry answers it. */
export interface BatchGateItem {
  nodeId: NodeId;
  dependencies: readonly NodeId[];
}

/** A queued node that will never be submitted, and the node that stopped it. */
export interface BatchBlock {
  nodeId: NodeId;
  because: NodeId;
}

export interface BatchGate {
  /**
   * Queued nodes every dependency of which is done, in plan order, and no more
   * of them than there is room for.
   */
  ready: NodeId[];
  /** Queued nodes a dependency ended badly for. */
  blocked: BatchBlock[];
}

/** A dependency that ended in a way its readers cannot be run from. */
const ENDED_BADLY: readonly BatchItemStatus[] = [
  "failed",
  "cancelled",
  "blocked",
  "interrupted",
];

/**
 * What may be submitted next, and what must never be.
 *
 * The whole of the coordinator's scheduling, as a reading of statuses rather
 * than as a thing that acts: an item is ready only when every node it reads
 * has a result, and a dependency that failed, was cancelled, was blocked or
 * was interrupted stops its readers without touching anything beside them.
 * A dependency the plan does not hold can never be done, so it blocks too
 * rather than leaving an item waiting for something that will not arrive.
 *
 * `capacity` is how many more runs may be submitted right now; the caller
 * works it out from what it already has in flight, so the count of runs going
 * at once never passes the plan's ceiling.
 */
export function gateBatchItems(
  items: readonly BatchGateItem[],
  statuses: Readonly<Record<NodeId, BatchItemStatus>>,
  capacity: number,
): BatchGate {
  const ready: NodeId[] = [];
  const blocked: BatchBlock[] = [];
  for (const item of items) {
    if (statuses[item.nodeId] !== "queued") continue;
    let waiting = false;
    let because: NodeId | null = null;
    for (const dependency of item.dependencies) {
      const status = statuses[dependency];
      if (status === undefined || ENDED_BADLY.includes(status)) {
        because = dependency;
        break;
      }
      if (status !== "done") waiting = true;
    }
    if (because !== null) {
      blocked.push({ nodeId: item.nodeId, because });
      continue;
    }
    // A node whose turn has not come stays queued: it is asked again the
    // moment what it reads has landed, and never before.
    if (waiting || ready.length >= capacity) continue;
    ready.push(item.nodeId);
  }
  return { ready, blocked };
}
