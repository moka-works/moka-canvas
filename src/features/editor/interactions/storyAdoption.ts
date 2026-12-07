import { agentApi } from "../../../api/agent";
import { ApiError, errorText } from "../../../api/client";
import {
  currentTake,
  effectiveStoryLink,
  findNode,
  newId,
  slotAt,
  targetKey,
  type CanvasDocument,
  type DocumentCommand,
  type MokaFile,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { warningText } from "../warningText";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { chooseResult } from "./actions";
import { failureDetail } from "./runFreshness";

export type StoryAdoptionStatus = "new" | "history" | "current";

export interface StoryAdoptionView {
  nodeIds: string[];
  status: StoryAdoptionStatus;
  /** Present when one click necessarily adopts a complete multi-file take. */
  takeSetParts?: number;
}

function sameAssets(one: string[], other: string[]): boolean {
  return (
    one.length === other.length &&
    one.every((assetId, at) => assetId === other[at])
  );
}

function assetIdOf(node: WorkflowNode): string | undefined {
  return "assetId" in node.data && typeof node.data.assetId === "string"
    ? node.data.assetId
    : undefined;
}

function linkedMedia(node: WorkflowNode | undefined): node is WorkflowNode {
  return (
    node !== undefined &&
    (node.kind === "image" || node.kind === "audio" || node.kind === "video") &&
    node.story !== undefined &&
    assetIdOf(node) !== undefined
  );
}

/** The complete ordered files one linked card stands for at this moment. */
function adoptionAssets(canvas: CanvasDocument, node: WorkflowNode): string[] {
  const link = node.story;
  const takeSet = link?.takeSet;
  if (link === undefined || takeSet === undefined) {
    const assetId = assetIdOf(node);
    return assetId === undefined ? [] : [assetId];
  }
  return canvas.nodes
    .filter(
      (candidate) =>
        candidate.story?.storyId === link.storyId &&
        targetKey(candidate.story.target) === targetKey(link.target) &&
        candidate.story.takeSet?.id === takeSet.id,
    )
    .sort(
      (one, other) =>
        (one.story?.takeSet?.part ?? 0) - (other.story?.takeSet?.part ?? 0),
    )
    .map(assetIdOf)
    .filter((assetId): assetId is string => typeof assetId === "string");
}

function statusOf(
  moka: MokaFile,
  canvas: CanvasDocument,
  node: WorkflowNode,
): StoryAdoptionStatus {
  if (!linkedMedia(node)) return "new";
  const link = node.story!;
  const story = moka.stories?.find((held) => held.id === link.storyId);
  const slot = story === undefined ? undefined : slotAt(story, link.target);
  const assetIds = adoptionAssets(canvas, node);
  if (slot === undefined || assetIds.length === 0) return "new";
  if (
    currentTake(slot) !== undefined &&
    sameAssets(currentTake(slot)!.assetIds, assetIds)
  ) {
    return "current";
  }
  return slot.takes.some((take) => sameAssets(take.assetIds, assetIds))
    ? "history"
    : "new";
}

/**
 * Reads only menu presentation from the local document. The action itself never
 * trusts this snapshot: Rust repeats every check against the latest revision.
 */
export function storyAdoptionView(
  moka: MokaFile,
  canvas: CanvasDocument,
  requestedIds: string[],
): StoryAdoptionView | null {
  const nodes = requestedIds.map((id) => findNode(canvas, id));
  if (nodes.length === 0 || !nodes.every(linkedMedia)) return null;
  // Presentation follows the same live-target rule as the server preflight. In
  // particular slotAt alone would resurrect a deleted dialogue line's old take.
  if (
    nodes.some(
      (node) =>
        effectiveStoryLink(moka, node.story)?.invalidReason !== undefined,
    )
  ) {
    return null;
  }
  const statuses = nodes.map((node) => statusOf(moka, canvas, node));
  const status = statuses.every((held) => held === "current")
    ? "current"
    : statuses.every((held) => held !== "new")
      ? "history"
      : "new";
  const only = nodes.length === 1 ? nodes[0] : undefined;
  return {
    nodeIds: requestedIds,
    status,
    ...(only?.story?.takeSet !== undefined
      ? { takeSetParts: only.story.takeSet.expectedParts }
      : {}),
  };
}

function originalFailure(error: unknown): string {
  const said = errorText(error);
  const original = error instanceof ApiError ? error.rawMessage : said.message;
  if (!(error instanceof ApiError) || error.details === undefined) {
    return [said.message, original]
      .filter((part, index) => index === 0 || part !== said.message)
      .join("\n");
  }
  const details = JSON.stringify(error.details, null, 2);
  return [said.message, original, details]
    .filter((part, index, all) => part !== "" && all.indexOf(part) === index)
    .join("\n");
}

/**
 * Calls the one server tool and folds its already-committed batch into local
 * history once. Empty plans deliberately touch neither revision nor undo.
 */
export async function adoptStoryNodes(
  canvasId: string,
  nodeIds: string[],
): Promise<boolean> {
  let release: (() => void) | undefined;
  try {
    release = await useProjectStore.getState().holdWrites();
    const response = await agentApi.callTool("canvas.adopt_story", {
      input: { canvasId, nodeIds },
      actor: "ui",
      idempotencyKey: newId(),
    });
    if (response.commands.length > 0 && response.changeSetId) {
      useProjectStore
        .getState()
        .adoptAgentCommands(
          response.commands as DocumentCommand[],
          response.revision,
          response.updatedAt,
          response.changeSetId,
          i18n.t("editor:history.adoptStory"),
        );
    }
    const empty = response.commands.length === 0;
    useAppStore
      .getState()
      .pushToast(
        empty ? "info" : "success",
        i18n.t(
          empty ? "editor:menu.alreadyInStory" : "editor:menu.adoptedIntoStory",
        ),
        undefined,
        response.warnings.length > 0
          ? response.warnings.map(warningText).join("\n")
          : undefined,
      );
    return true;
  } catch (error) {
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:menu.adoptFailed"),
        undefined,
        originalFailure(error),
      );
    return false;
  } finally {
    release?.();
  }
}

/** How a guarded adoption ended, for a caller that has to branch on it. */
export type GuardedAdoptOutcome = "adopted" | "alreadyCurrent" | "refused";

export interface GuardedAdoptResult {
  outcome: GuardedAdoptOutcome;
  /** The machine code the server refused with; absent when it did not refuse. */
  code?: string;
  /** The whole of what the server said, when it refused. */
  reason?: string;
  /** What the server warned about an adoption that did land. */
  warnings: string[];
}

/**
 * The one way a card candidate becomes the story's current take.
 *
 * Every path that would put a result into the story — a new primary result, a
 * candidate the reader switched to, a picture picked out of a pending set, a
 * retry of an archive that failed — comes through here, because the server
 * re-validates the whole thing against the live document: the card's mode, the
 * story target, the media type, the slot's own run and digest against the
 * input the card has now, and the completeness of a take set.
 *
 * A refusal changes nothing at all: no command is applied, the story's take
 * stays exactly where it was, and the server's own words — the whole of them,
 * with the values it answered with — are said. "Nothing would change" is not a
 * refusal: an outcome of `alreadyCurrent` is the ordinary answer to pressing
 * the button twice.
 */
export async function guardedAdopt(
  canvasId: string,
  nodeId: string,
  resultSlotId?: string,
): Promise<GuardedAdoptResult> {
  let release: (() => void) | undefined;
  try {
    // What the reader has typed goes out first: the guard judges the stored
    // document, so an edit left waiting would be judged as though it were
    // never made.
    release = await useProjectStore.getState().holdWrites();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    const response = await agentApi.callTool("canvas.adopt_story", {
      input: {
        canvasId,
        // One card is what routes the call through the guard; a selection
        // stays the ordinary batch, which the menu path still uses.
        nodeIds: [nodeId],
        ...(resultSlotId === undefined ? {} : { resultSlotId }),
      },
      actor: "ui",
      idempotencyKey: newId(),
    });
    if (response.commands.length > 0 && response.changeSetId) {
      useProjectStore
        .getState()
        .adoptAgentCommands(
          response.commands as DocumentCommand[],
          response.revision,
          response.updatedAt,
          response.changeSetId,
          i18n.t("editor:history.adoptStory"),
        );
    }
    const empty = response.commands.length === 0;
    useAppStore
      .getState()
      .pushToast(
        empty ? "info" : "success",
        i18n.t(
          empty ? "editor:menu.alreadyInStory" : "editor:menu.adoptedIntoStory",
        ),
        undefined,
        response.warnings.length > 0
          ? response.warnings.map(warningText).join("\n")
          : undefined,
      );
    return {
      outcome: empty ? "alreadyCurrent" : "adopted",
      warnings: response.warnings,
    };
  } catch (error) {
    const reason = failureDetail(error);
    useAppStore
      .getState()
      .pushToast("error", i18n.t("editor:archive.refused"), undefined, reason);
    return {
      outcome: "refused",
      ...(error instanceof ApiError ? { code: error.code } : {}),
      reason,
      warnings: [],
    };
  } finally {
    release?.();
  }
}

/**
 * Shows another candidate on the card, then asks for it to become the take.
 *
 * The card's own display moves whatever the guard answers — a refusal may
 * leave the story's take alone, never the candidate the reader just picked —
 * and the guard still decides whether the story may have it.
 */
export async function switchCandidateAndAdopt(
  canvasId: string,
  nodeId: string,
  resultSlotId: string,
): Promise<GuardedAdoptResult> {
  chooseResult(nodeId, resultSlotId);
  return guardedAdopt(canvasId, nodeId, resultSlotId);
}
