import {
  currentTake,
  effectiveStoryLink,
  executorKeyForNode,
  slotAt,
  targetKey,
  type CanvasDocument,
  type MokaFile,
  type NodeId,
  type ResultSlot,
  type StoryNodeLink,
  type WorkflowNode,
} from "../../shared/domain";

/** The three independent reasons a card can ask for attention. */
export interface NodeFreshness {
  /** Story semantics have changed but have not been projected onto this card. */
  storyDrift: boolean;
  /**
   * The current input cannot be identified with the current primary result.
   * This raw value is for planning; dismissal never turns it into `false`.
   */
  resultStale: boolean;
  /** The only part of result staleness that a dismissal may hide. */
  resultStaleVisible: boolean;
  /** The story's current take is not the result this card is showing. */
  archiveDrift: boolean;
  /** False while no revision-matched server digest is available. */
  digestReady: boolean;
  currentDigest: string | null;
  primaryResult: ResultSlot | null;
  /** Whether node.run and the primary slot describe the same input. */
  runMatchesPrimary: boolean;
}

function slotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/** The candidate the card actually shows, not merely the newest slot. */
export function primaryResultOf(node: WorkflowNode): ResultSlot | null {
  const slots = slotsOf(node);
  return (
    slots.find((slot) => slot.isPrimary && slot.status === "succeeded") ??
    slots.find((slot) => slot.status === "succeeded") ??
    null
  );
}

function assetIdOf(node: WorkflowNode): string | undefined {
  return "assetId" in node.data && typeof node.data.assetId === "string"
    ? node.data.assetId
    : undefined;
}

/**
 * The files of every take set on a canvas, in part order, keyed by the set.
 *
 * A card that belongs to a take set asks for its siblings' files, and asking
 * the canvas for them one card at a time reads the whole canvas once per card.
 * A board projected from a long story holds hundreds of cards in sets, so the
 * answer is read once per canvas and kept for as long as that canvas's nodes
 * are the same array.
 */
const takeSetFiles = new WeakMap<WorkflowNode[], Map<string, string[]>>();

function takeSetKey(link: StoryNodeLink): string | null {
  const takeSet = link.takeSet;
  if (takeSet === undefined) return null;
  return `${link.storyId}\u0000${targetKey(link.target)}\u0000${takeSet.id}`;
}

function takeSetIndex(canvas: CanvasDocument): Map<string, string[]> {
  const held = takeSetFiles.get(canvas.nodes);
  if (held) return held;
  const parts = new Map<string, { part: number; assetId: string }[]>();
  for (const candidate of canvas.nodes) {
    const link = candidate.story;
    if (link === undefined || link.takeSet === undefined) continue;
    const key = takeSetKey(link);
    if (key === null) continue;
    const assetId = assetIdOf(candidate);
    if (assetId === undefined) continue;
    const list = parts.get(key);
    if (list) list.push({ part: link.takeSet.part ?? 0, assetId });
    else parts.set(key, [{ part: link.takeSet.part ?? 0, assetId }]);
  }
  const index = new Map<string, string[]>();
  for (const [key, list] of parts) {
    index.set(
      key,
      list
        .sort((one, other) => one.part - other.part)
        .map((entry) => entry.assetId),
    );
  }
  takeSetFiles.set(canvas.nodes, index);
  return index;
}

function hasLegacyResult(node: WorkflowNode): boolean {
  if (assetIdOf(node) !== undefined) return true;
  if (node.kind === "extension") {
    const outputs = (node.data as { extension?: { outputs?: object } })
      .extension?.outputs;
    return outputs !== undefined && Object.keys(outputs).length > 0;
  }
  // A text node's content can be hand-written source material. A run stamp or
  // a successful result slot is what distinguishes an answer from that source.
  return node.kind === "text" && node.run !== undefined;
}

export function nodeHasResult(node: WorkflowNode): boolean {
  return primaryResultOf(node) !== null || hasLegacyResult(node);
}

function sameAssets(one: readonly string[], other: readonly string[]): boolean {
  return (
    one.length === other.length &&
    one.every((assetId, index) => assetId === other[index])
  );
}

function linkedAssetIds(
  canvas: CanvasDocument,
  node: WorkflowNode,
  link: StoryNodeLink,
): string[] {
  const key = takeSetKey(link);
  if (key === null) {
    const assetId = assetIdOf(node);
    return assetId === undefined ? [] : [assetId];
  }
  return takeSetIndex(canvas).get(key) ?? [];
}

/** Archive comparison is deliberately independent of both input stalenesses. */
export function nodeArchiveDrift(
  moka: MokaFile,
  canvas: CanvasDocument,
  node: WorkflowNode,
): boolean {
  if (
    (node.kind !== "image" && node.kind !== "audio" && node.kind !== "video") ||
    assetIdOf(node) === undefined
  ) {
    return false;
  }
  const link = effectiveStoryLink(moka, node.story);
  if (
    link === undefined ||
    link.mode !== "production" ||
    link.invalidReason !== undefined
  ) {
    return false;
  }
  const story = moka.stories?.find((held) => held.id === link.storyId);
  const slot = story === undefined ? undefined : slotAt(story, link.target);
  const current = slot === undefined ? undefined : currentTake(slot);
  if (current === undefined) return false;
  const held = linkedAssetIds(canvas, node, link);
  return held.length > 0 && !sameAssets(held, current.assetIds);
}

export interface NodeFreshnessInput {
  moka: MokaFile;
  canvas: CanvasDocument;
  node: WorkflowNode;
  /** Undefined means the server has not answered for the current revisions. */
  currentDigest?: string;
  /** Derived from the existing story projection preview, never from run digest. */
  storyDrift?: boolean;
}

/**
 * Reads freshness from the current primary ResultSlot and its node.run stamp.
 * A legacy card with an answer but no run stamp needs one fresh run; a plain
 * material card without an executor is never put through that rule.
 */
export function nodeFreshness({
  moka,
  canvas,
  node,
  currentDigest,
  storyDrift = false,
}: NodeFreshnessInput): NodeFreshness {
  const primaryResult = primaryResultOf(node);
  const executable = executorKeyForNode(node) !== null;
  const digestReady = currentDigest !== undefined;
  const hasResult = nodeHasResult(node);
  const runMatchesPrimary =
    node.run !== undefined &&
    (primaryResult === null ||
      ((primaryResult.runId === undefined ||
        primaryResult.digest !== undefined) &&
        (primaryResult.digest === undefined ||
          primaryResult.digest === node.run.digest)));
  const resultDigest = primaryResult?.digest ?? node.run?.digest;
  const resultStale =
    executable &&
    hasResult &&
    digestReady &&
    (!runMatchesPrimary || resultDigest !== currentDigest);

  return {
    storyDrift,
    resultStale,
    resultStaleVisible:
      resultStale && node.runDismissed !== (currentDigest ?? null),
    archiveDrift: nodeArchiveDrift(moka, canvas, node),
    digestReady,
    currentDigest: currentDigest ?? null,
    primaryResult,
    runMatchesPrimary,
  };
}

/** The planner-facing reading: dismissed stale work is still stale work. */
export function batchNeedsRun(freshness: NodeFreshness): boolean {
  return freshness.resultStale;
}

/** Ids whose existing cards would be changed by the pending story projection. */
export function projectionDriftIds(plan: {
  updateNodes: { id: NodeId }[];
  markDraft: { id: NodeId }[];
}): ReadonlySet<NodeId> {
  return new Set([
    ...plan.updateNodes.map(({ id }) => id),
    ...plan.markDraft.map(({ id }) => id),
  ]);
}
