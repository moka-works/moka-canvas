import { batchApi } from "../../../api";
import type {
  BatchExtensionNode,
  BatchMode,
  BatchScope,
  CanvasBatchPlan,
} from "../../../api/batch";
import type {
  CanvasDocument,
  CanvasId,
  ExtensionDefinition,
  MokaFile,
  NodeId,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import { useExtensionStore } from "../stores/extensionStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { failureDetail } from "./runFreshness";

// ---------------------------------------------------------------------------
// Scopes: what an entry point asks about. Pure, so every entry can be checked
// without a canvas.
// ---------------------------------------------------------------------------

/** Exactly the cards chosen, in the order they were chosen. */
export function nodesBatchScope(nodeIds: NodeId[]): BatchScope {
  return { kind: "nodes", nodeIds: [...nodeIds] };
}

/** One group card, which the server expands to the cards it holds. */
export function groupBatchScope(groupId: NodeId): BatchScope {
  return { kind: "group", groupId };
}

/** One act of one chapter of one story. */
export function actBatchScope(
  storyId: string,
  chapterId: string,
  actId: string,
): BatchScope {
  return { kind: "act", storyId, chapterId, actId };
}

/** One chapter of one story. */
export function chapterBatchScope(
  storyId: string,
  chapterId: string,
): BatchScope {
  return { kind: "chapter", storyId, chapterId };
}

/** One act of a story, for a place that holds the act and the chapter it is in. */
export interface StoryActScope {
  actId: string;
  title: string;
  chapterId: string;
}

/** The modes an entry point offers; `downstream` has no entry of its own. */
export const BATCH_ENTRY_MODES: BatchMode[] = ["missing", "stale", "all"];

/** What a mode is called, for every place that offers one. */
export const BATCH_MODE_LABEL: Record<BatchMode, string> = {
  missing: "editor:batch.modeMissing",
  stale: "editor:batch.modeStale",
  all: "editor:batch.modeAll",
  downstream: "editor:batch.modeDownstream",
};

/** One chapter of a story with the acts it holds. */
export interface StoryChapterScope {
  chapterId: string;
  title: string;
  acts: StoryActScope[];
}

/**
 * The chapters and acts of the story a board writes through to.
 *
 * Read from the story document rather than from the cards: a chapter with no
 * card yet is still a chapter a batch may be asked about.
 */
export function storyBatchScopes(
  moka: MokaFile | null,
  storyId: string | undefined,
): StoryChapterScope[] {
  if (moka === null || storyId === undefined) return [];
  const story = moka.stories?.find((held) => held.id === storyId);
  if (story === undefined) return [];
  return story.chapters.map((chapter) => ({
    chapterId: chapter.id,
    title: chapter.title,
    acts: chapter.acts.map((act) => ({
      actId: act.id,
      title: act.title,
      chapterId: chapter.id,
    })),
  }));
}

/**
 * The chapter a board's own shortcut means, when one can be named.
 *
 * A production board is usually projected from one chapter, so the chapter
 * whose cards stand on this board is the one meant. A board holding cards of
 * several chapters names none of them: the per-act and per-chapter entries of
 * the production bar are where a chapter is chosen outright.
 */
export function canvasChapterScope(
  moka: MokaFile | null,
  canvas: CanvasDocument | null,
): BatchScope | null {
  const storyId = canvas?.storyId;
  if (moka === null || canvas === null || storyId === undefined) return null;
  const story = moka.stories?.find((held) => held.id === storyId);
  if (story === undefined) return null;
  const known = new Set(story.chapters.map((chapter) => chapter.id));
  const represented = new Set<string>();
  for (const node of canvas.nodes) {
    const target = node.story?.target;
    if (node.story?.storyId !== storyId || target === undefined) continue;
    if (!("chapterId" in target)) continue;
    if (known.has(target.chapterId)) represented.add(target.chapterId);
  }
  if (represented.size === 1) {
    return chapterBatchScope(storyId, [...represented][0]);
  }
  if (represented.size === 0 && story.chapters.length === 1) {
    return chapterBatchScope(storyId, story.chapters[0].id);
  }
  return null;
}

// ---------------------------------------------------------------------------
// What a plan was computed from, and whether it still describes this window.
// ---------------------------------------------------------------------------

export interface BatchRevisions {
  /** The document revision this window holds; null when no project is open. */
  documentRevision: number | null;
  /** The model configuration revision this window holds, when it holds one. */
  modelsRevision: number | null;
  /** Edits made here that the server has not taken yet. */
  pending: number;
}

/** What the stores say now, read at the moment it is asked for. */
export function currentBatchRevisions(): BatchRevisions {
  const project = useProjectStore.getState();
  return {
    documentRevision: project.moka?.metadata.revision ?? null,
    modelsRevision: useModelStore.getState().view?.revision ?? null,
    pending: project.pending.length,
  };
}

/**
 * Whether a plan still describes what this window would run.
 *
 * A plan is a reading of one document revision and one model configuration.
 * A document that moved, a configuration that moved, or an edit of the
 * reader's own that has not gone out yet all mean the list on screen is not
 * the list that would run, and money is spent on what the list says.
 */
export function batchPlanIsStale(
  plan: CanvasBatchPlan,
  revisions: BatchRevisions,
): boolean {
  if (revisions.documentRevision !== plan.documentRevision) return true;
  if (revisions.pending > 0) return true;
  // A window that never read the model configuration cannot have seen it
  // move; the server re-checks the revision when the batch starts.
  if (
    revisions.modelsRevision !== null &&
    revisions.modelsRevision !== plan.modelsRevision
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Extension nodes: what a definition says about how many calls it may make.
// ---------------------------------------------------------------------------

/**
 * The ceiling an installed definition declares, when it declares a usable one.
 *
 * Null means the number is not known here — the definition is not installed in
 * this window, or declares no ceiling this client can read — and a number is
 * never made up to fill the gap.
 */
export function extensionCallCeiling(
  definition: ExtensionDefinition | undefined,
): number | null {
  const max = definition?.limits?.maxModelCalls;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return null;
  return max;
}

/**
 * Fills in the ceilings this window knows, and leaves every other node alone.
 *
 * What the server answered with stands; what it left open is filled from the
 * installed definition, and a definition that is not installed here leaves the
 * node without a count rather than with a guess.
 */
export function withKnownCeilings(
  nodes: BatchExtensionNode[],
  definitionOf: (id: string) => ExtensionDefinition | undefined,
): BatchExtensionNode[] {
  return nodes.map((node) => {
    if (node.maxCalls !== undefined || node.extensionId === null) return node;
    const max = extensionCallCeiling(definitionOf(node.extensionId));
    return max === null ? node : { ...node, maxCalls: max };
  });
}

/** The plan's extension nodes, ceilings filled in from the installed catalog. */
export function plannedExtensionNodes(
  plan: CanvasBatchPlan,
): BatchExtensionNode[] {
  return withKnownCeilings(plan.extensionNodes, (id) =>
    useExtensionStore.getState().definition(id),
  );
}

// ---------------------------------------------------------------------------
// Asking the server what a batch would do.
// ---------------------------------------------------------------------------

function saveFailure(): Error {
  const trouble = saveTrouble();
  return new Error(
    [trouble.message, trouble.detail].filter(Boolean).join("\n"),
  );
}

/**
 * What a batch over `scope` in `mode` would do, computed by the server.
 *
 * The plan is a reading of the stored document, so the document this window
 * shows is put away first; an edit that could not go out is named rather than
 * planned around, since the plan would not be about what the reader sees.
 * Nothing is reserved and nothing is started here.
 *
 * Null means there is no plan to confirm, and the reason has been said: the
 * server's own words, in full, are on the toast.
 */
export async function planCanvasBatch(
  canvasId: CanvasId,
  scope: BatchScope,
  mode: BatchMode,
  signal?: AbortSignal,
): Promise<CanvasBatchPlan | null> {
  try {
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) throw saveFailure();
    return await batchApi.plan(canvasId, scope, mode, signal);
  } catch (error) {
    if (signal?.aborted === true) return null;
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:batch.planFailed"),
        undefined,
        failureDetail(error),
      );
    return null;
  }
}
