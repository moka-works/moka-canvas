import type { CanvasId, NodeId } from "../shared/domain";
import { http } from "./client";

/** Which cards a batch is about. The server expands every one of them. */
export type BatchScope =
  | { kind: "nodes"; nodeIds: NodeId[] }
  | { kind: "group"; groupId: NodeId }
  | { kind: "act"; storyId: string; chapterId: string; actId: string }
  | { kind: "chapter"; storyId: string; chapterId: string };

/**
 * What the batch is for. `missing` and `stale` never pay for an answer that is
 * already current; `all` asks everything in scope again; `downstream` runs what
 * depends on the scope rather than the scope itself.
 */
export type BatchMode = "missing" | "stale" | "all" | "downstream";

/** Why one node is in the execution set. */
export type BatchItemReason =
  "missing" | "stale" | "requested" | "upstream" | "downstream";

export interface BatchItem {
  nodeId: NodeId;
  title: string;
  kind: string;
  reason: BatchItemReason;
  /** Nodes in this plan whose answers this one reads. */
  dependencies: NodeId[];
  /** The input identity this node would send now, when it can be prepared. */
  digest: string | null;
  /** The routed model and capability, for a node that asks a model. */
  model: string | null;
  capability: string | null;
  /** The installed definition an extension node runs, when it has one. */
  extensionId: string | null;
}

export interface BatchSkip {
  nodeId: NodeId;
  title: string;
  /** `fresh` already has a current answer; `notRequested` is out of this mode. */
  reason: "fresh" | "notRequested";
}

export interface BatchBlocked {
  nodeId: NodeId;
  title: string;
  /** A machine-readable reason, e.g. `INPUT_UNRESOLVED` or `ASSET_MISSING`. */
  reason: string;
  /** What the server actually said, in full. */
  detail?: string;
}

export interface BatchModelCalls {
  model: string;
  capability: string;
  /** One call per node: a count parameter is one request, not several. */
  count: number;
}

export interface BatchExtensionNode {
  nodeId: NodeId;
  title: string;
  extensionId: string | null;
  /**
   * The definition's own ceiling, when the client knows the installed
   * definition. The script decides what it actually makes, so this is never
   * presented as a cost.
   */
  maxCalls?: number;
}

export interface CanvasBatchPlan {
  planId: string;
  canvasId: CanvasId;
  /** The revisions this plan was computed from; execution re-checks them. */
  documentRevision: number;
  modelsRevision: number;
  /** Identity of the plan's contents, so a changed plan cannot be executed. */
  planDigest: string;
  scope: BatchScope;
  mode: BatchMode;
  /** In dependency order: every dependency of an item comes before it. */
  items: BatchItem[];
  skipped: BatchSkip[];
  blocked: BatchBlocked[];
  nativeCallsByModel: BatchModelCalls[];
  extensionNodes: BatchExtensionNode[];
  /** How many items exist only because something downstream reads them. */
  addedUpstream: number;
  /** How many runs the server drives at once; a batch submits no more. */
  maxConcurrentRuns: number;
}

export const batchApi = {
  /**
   * What a batch would do, computed by the server from the stored document and
   * the current model configuration. Nothing is reserved and nothing is
   * started: a plan is a reading, and only a confirmed plan is executed.
   */
  plan(
    canvasId: CanvasId,
    scope: BatchScope,
    mode: BatchMode,
    signal?: AbortSignal,
  ): Promise<CanvasBatchPlan> {
    return http.request<CanvasBatchPlan>(
      "/api/v1/projects/current/canvas/batch/plan",
      {
        method: "POST",
        body: { canvasId, scope, mode },
        signal,
      },
    );
  },
};
