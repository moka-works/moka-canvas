import { useMemo } from "react";
import {
  effectiveStoryLink,
  pendingReady,
  slotAt,
  type AssetId,
  type CanvasDocument,
  type MokaFile,
  type NodeId,
  type ResultSlot,
  type RunRecord,
  type StoryTake,
  type WorkflowNode,
} from "../../shared/domain";
import { storyAdoptionView } from "./interactions/storyAdoption";
import { nodeFreshness, nodeHasResult } from "./runFreshness";
import { useProjectStore } from "./stores/projectStore";
import { useRunStore } from "./stores/runStore";

/**
 * What a run recorded about putting its result into the story.
 *
 * Read from the run records this window already holds rather than from
 * anything kept beside them: the server writes the outcome on the step, and a
 * second copy of it here would be a second thing to keep true.
 */
export interface ArchiveOutcome {
  /**
   * Whether the step's result was written into the story slot.
   *
   * False for every step that had nothing to archive — a draft card, a text
   * answer, a step that failed — as well as for one whose archive did not
   * land, so it is not on its own a reason to say anything: the reason the
   * server wrote beside it is.
   */
  archived: boolean;
  /** What the archive refused, in the server's own words. */
  error?: string;
}

/**
 * What the newest run that drove this node recorded about archiving it.
 *
 * `runs` is newest first, the order the run store keeps them in, so the first
 * run that mentions the node is the last one that drove it. Null for a node no
 * run here has driven, or for a record written before archiving was recorded.
 */
export function lastArchiveOutcome(
  runs: readonly RunRecord[],
  nodeId: NodeId,
): ArchiveOutcome | null {
  for (const run of runs) {
    const step = run.steps.find((entry) => entry.nodeId === nodeId);
    if (step === undefined) continue;
    return {
      archived: step.archived === true,
      ...(step.archiveError === undefined ? {} : { error: step.archiveError }),
    };
  }
  return null;
}

/** One production card whose result the story is not using. */
export interface UnarchivedItem {
  nodeId: NodeId;
  title: string;
  /** The candidate a retry would archive: what the card is showing now. */
  resultSlotId?: string;
  /** What the server said when the archive failed; absent when nothing did. */
  archiveError?: string;
  /** Whether the story is simply showing another take of this place. */
  drift: boolean;
}

/**
 * The one card that generated a result the story is not using, or null.
 *
 * Derived from the readings that already exist — the archive drift of the
 * card's current result, and what the last run recorded about archiving — and
 * from nothing else. A production media card holding a result only: a draft
 * card is never archived, and neither is one whose target has gone, so neither
 * has anything here to recover.
 *
 * Two things that look unarchived are not. A card whose result the story is
 * using is not, even when the run before a retry recorded a failure. Neither is
 * a card whose pictures are already in the story waiting for a choice: what the
 * story is waiting on there is the reader, not the archive.
 */
export function unarchivedItem(
  moka: MokaFile,
  canvas: CanvasDocument,
  node: WorkflowNode,
  runs: readonly RunRecord[],
): UnarchivedItem | null {
  if (node.kind !== "image" && node.kind !== "audio" && node.kind !== "video") {
    return null;
  }
  const link = effectiveStoryLink(moka, node.story);
  if (
    link === undefined ||
    link.mode !== "production" ||
    link.invalidReason !== undefined ||
    !nodeHasResult(node)
  ) {
    return null;
  }
  const freshness = nodeFreshness({ moka, canvas, node });
  const outcome = lastArchiveOutcome(runs, node.id);
  const failed = outcome?.error !== undefined;
  if (!freshness.archiveDrift && !failed) return null;
  if (storyAdoptionView(moka, canvas, [node.id])?.status === "current") {
    return null;
  }
  if (!failed && nodePending(moka, node) !== null) return null;
  const primary = freshness.primaryResult;
  return {
    nodeId: node.id,
    title: node.title,
    ...(primary === null ? {} : { resultSlotId: primary.id }),
    ...(outcome?.error === undefined ? {} : { archiveError: outcome.error }),
    drift: freshness.archiveDrift,
  };
}

/** Every production card on the canvas whose result the story is not using. */
export function unarchivedItems(
  moka: MokaFile,
  canvas: CanvasDocument,
  runs: readonly RunRecord[],
): UnarchivedItem[] {
  return canvas.nodes.flatMap((node) => {
    const item = unarchivedItem(moka, canvas, node, runs);
    return item === null ? [] : [item];
  });
}

/** The same list, watched, for the panel that has to keep it current. */
export function useUnarchived(canvas: CanvasDocument | null): UnarchivedItem[] {
  const moka = useProjectStore((state) => state.moka);
  const runs = useRunStore((state) => state.runs);
  return useMemo(() => {
    if (canvas === null || moka === null) return [];
    return unarchivedItems(moka, canvas, runs);
  }, [canvas, moka, runs]);
}

/** One picture of a pending set, and the card's own candidate it is. */
export interface PendingCandidate {
  /** The ResultSlot on this card that picking this picture would archive. */
  slotId: string;
  assetId: AssetId;
  take: StoryTake;
}

export interface NodePending {
  /** The run that drew the set; the story slot's `pending.jobId`. */
  jobId: string;
  /** How many pictures were asked for. */
  count: number;
  candidates: PendingCandidate[];
}

function resultSlotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/**
 * The pictures one run drew together that this card may choose between.
 *
 * The story slot's own pending set, read as the card sees it: each drawing is
 * paired with the card's ResultSlot that holds it, since a pick is a guarded
 * adoption of exactly that slot. Null when the set has not all arrived, when
 * this card holds none of the drawings — the choice then belongs to the story
 * room — or when the card is not a production card for a live target.
 */
export function nodePending(
  moka: MokaFile,
  node: WorkflowNode,
): NodePending | null {
  const link = effectiveStoryLink(moka, node.story);
  if (
    link === undefined ||
    link.mode !== "production" ||
    link.invalidReason !== undefined
  ) {
    return null;
  }
  const story = moka.stories?.find((held) => held.id === link.storyId);
  const slot = story === undefined ? undefined : slotAt(story, link.target);
  const pending = slot?.pending;
  if (slot === undefined || pending === undefined || !pendingReady(slot)) {
    return null;
  }
  const held = resultSlotsOf(node);
  const candidates = pending.takes.flatMap((take) => {
    const assetId = take.assetIds[0];
    if (assetId === undefined) return [];
    // The set was drawn by one run, so a slot from that run is the same
    // picture as a later copy of it; the run's own slot is the truer one.
    const slotFor =
      held.find(
        (entry) =>
          entry.status === "succeeded" &&
          entry.assetId === assetId &&
          entry.runId === pending.jobId,
      ) ??
      held.find(
        (entry) => entry.status === "succeeded" && entry.assetId === assetId,
      );
    return slotFor === undefined ? [] : [{ slotId: slotFor.id, assetId, take }];
  });
  if (candidates.length === 0) return null;
  return { jobId: pending.jobId, count: pending.count, candidates };
}
