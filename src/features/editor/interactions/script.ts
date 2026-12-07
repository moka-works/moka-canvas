import type { StoryPreferences } from "../../../api";
import {
  createScriptNode,
  createStory,
  createStoryBrief,
  emptyCanvas,
  newId,
  type CanvasId,
  type FolderId,
  type MokaFile,
  type NodeId,
  type StoryId,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useModelStore } from "../../settings/modelStore";
import { execute } from "../commands/execute";
import { focusNodes } from "./actions";
import { atCanvasLimit, canvasLimit, openCanvas } from "./canvasTree";
import { useAppStore } from "../stores/appStore";
import { useEditorStore } from "../stores/editorStore";
import { usePanelFolds } from "../stores/panelFolds";
import { useProjectStore } from "../stores/projectStore";

export interface ShortDramaCreation {
  canvasId: CanvasId;
  storyId: StoryId;
  nodeId: NodeId;
}

/** A name neither the canvas strip nor the story list already uses. */
export function nextShortDramaName(moka: MokaFile): string {
  const used = new Set([
    ...moka.canvas.map((canvas) => canvas.name),
    ...(moka.stories ?? []).map((story) => story.name),
  ]);
  let n = Math.max(moka.canvas.length, moka.stories?.length ?? 0) + 1;
  const name = (value: number) =>
    i18n.t("editor:tree.shortDramaName", { n: value });
  while (used.has(name(n))) n += 1;
  return name(n);
}

/**
 * Creates the story and its production canvas as one document transaction.
 *
 * Opening the new canvas deliberately does not add openCanvas's usual history
 * boundary: that boundary belongs between two boards the reader switched
 * between, not on top of the creation it would otherwise make impossible to
 * undo. No generation or story job is started here.
 */
export function createShortDrama(
  folderId: FolderId | null,
  name: string,
  idea: string,
): ShortDramaCreation | null {
  const moka = useProjectStore.getState().moka;
  if (!moka) return null;
  if (atCanvasLimit(moka)) {
    useAppStore
      .getState()
      .pushToast(
        "info",
        i18n.t("editor:tree.canvasCeiling", { count: canvasLimit() }),
      );
    return null;
  }

  const preferences = useModelStore.getState().view?.preferences.story;
  const brief = briefFromPreferences(preferences, idea);
  const story = createStory(name, brief);
  const script = createScriptNode(story.id, { x: 0, y: 0 });
  const canvas = {
    ...emptyCanvas(newId(), name),
    storyId: story.id,
    nodes: [script],
    ...(folderId ? { folderId } : {}),
  };
  const applied = execute(i18n.t("editor:history.createShortDrama"), [
    { type: "addStory", story },
    { type: "addCanvas", canvas },
  ]);
  // applyLocal builds the whole result before publishing it. A rejected second
  // command therefore leaves neither the story nor the canvas behind.
  if (!applied) return null;

  openCanvas(canvas.id, { historyBoundary: false });
  openScriptNode(script.id);
  return { canvasId: canvas.id, storyId: story.id, nodeId: script.id };
}

/** Preference fields are optional on responses written before they existed. */
function briefFromPreferences(
  preferences: StoryPreferences | undefined,
  idea: string,
) {
  return createStoryBrief({
    idea,
    totalDurationMs: preferences?.totalDurationMs,
    chapterMs: preferences?.chapterMs,
    aspect: preferences?.aspect,
    genre: preferences?.genre,
    style: preferences?.style,
  });
}

/** Opens the native script editor beside the selected controller card. */
export function openScriptNode(nodeId: NodeId): boolean {
  const project = useProjectStore.getState();
  const holder = project.moka?.canvas.find((canvas) =>
    canvas.nodes.some((node) => node.id === nodeId && node.kind === "script"),
  );
  if (!holder) return false;
  if (project.activeCanvasId !== holder.id) openCanvas(holder.id);
  usePanelFolds.getState().setFolded("right", false);
  useEditorStore.getState().setSidePanelTab("inspector");
  focusNodes([nodeId]);
  return true;
}
