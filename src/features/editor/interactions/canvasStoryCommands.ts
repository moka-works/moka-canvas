import type { DocumentCommand } from "../../../shared/domain";
import { execute } from "../commands/execute";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import { storyboardTargetNodeIds } from "../panels/productionStages";
import { requestStoryProjection } from "./storyProjection";

/** A board write made on a production canvas, followed by the one shared queue. */
export function executeCanvasStoryEdit(
  canvasId: string | undefined,
  label: string,
  commands: DocumentCommand[],
  group?: string,
): DocumentCommand[] | null {
  const applied = execute(label, commands, group);
  if (applied === null || canvasId === undefined) return applied;
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((held) => held.id === canvasId);
  const storyId = commands.find((command) => "storyId" in command)?.storyId;
  if (
    project.activeCanvasId === canvasId &&
    canvas?.storyId !== undefined &&
    canvas.storyId === storyId
  ) {
    void requestStoryProjection(canvasId, canvas.storyId);
  }
  return applied;
}

/** Table and canvas deliberately share editorStore.selection, hence Inspector too. */
export function selectStoryboardCards(
  canvasId: string,
  actId: string,
  keyframeId?: string,
): void {
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((held) => held.id === canvasId);
  if (project.moka === null || canvas === undefined) return;
  const nodeIds = storyboardTargetNodeIds(
    project.moka,
    canvas,
    actId,
    keyframeId,
  );
  const editor = useEditorStore.getState();
  editor.setSelection({ nodeIds, edgeIds: [] });
  editor.setSidePanelTab("inspector");
}
