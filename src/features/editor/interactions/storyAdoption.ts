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
import { useAppStore } from "../stores/appStore";
import { useProjectStore } from "../stores/projectStore";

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
        response.warnings.length > 0 ? response.warnings.join("\n") : undefined,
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
