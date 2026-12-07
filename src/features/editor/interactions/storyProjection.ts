import { agentApi } from "../../../api/agent";
import { ApiError, errorText } from "../../../api/client";
import {
  newId,
  type CanvasId,
  type DocumentCommand,
  type StoryId,
  type ProjectionPatch,
  type WorkflowEdge,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useAppStore } from "../stores/appStore";
import { useProjectStore } from "../stores/projectStore";
import { openCanvas } from "./canvasTree";

export interface StoryProjectionPlan {
  storyId: string;
  canvasId?: string;
  chapterId?: string;
  createNodes: WorkflowNode[];
  createEdges: WorkflowEdge[];
  updateNodes: { id: string; patch: ProjectionPatch }[];
  markDraft: { id: string; reason: string }[];
  deleteEdges: string[];
  warnings: string[];
}

export interface StoryProjectionPreview {
  plan: StoryProjectionPlan;
  baseRevision: number;
  warnings: string[];
}

function readPreview(
  data: unknown,
  warnings: string[],
): StoryProjectionPreview {
  const held = data as { plan: StoryProjectionPlan; baseRevision: number };
  return { plan: held.plan, baseRevision: held.baseRevision, warnings };
}

async function requestPlan(
  canvasId: string,
  storyId: string,
  chapterId?: string,
): Promise<StoryProjectionPreview> {
  const response = await agentApi.callTool("canvas.story_diff", {
    input: { canvasId, storyId, ...(chapterId ? { chapterId } : {}) },
    actor: "ui",
    idempotencyKey: newId(),
  });
  return readPreview(response.data, response.warnings);
}

export async function planStoryProjection(
  canvasId: string,
  storyId: string,
  chapterId?: string,
): Promise<StoryProjectionPreview> {
  return requestPlan(canvasId, storyId, chapterId);
}

function failure(error: unknown): string {
  const said = errorText(error);
  const original = error instanceof ApiError ? error.rawMessage : said.message;
  const details =
    error instanceof ApiError && error.details !== undefined
      ? JSON.stringify(error.details, null, 2)
      : "";
  return [said.message, original, details]
    .filter((part, index, all) => part !== "" && all.indexOf(part) === index)
    .join("\n");
}

async function commitPreview(
  preview: StoryProjectionPreview,
): Promise<boolean> {
  const { plan, baseRevision } = preview;
  const empty =
    plan.createNodes.length === 0 &&
    plan.createEdges.length === 0 &&
    plan.updateNodes.length === 0 &&
    plan.markDraft.length === 0 &&
    plan.deleteEdges.length === 0;
  if (empty) {
    useAppStore
      .getState()
      .pushToast(
        "info",
        i18n.t("editor:menu.projectionCurrent"),
        undefined,
        preview.warnings.length > 0 ? preview.warnings.join("\n") : undefined,
      );
    return true;
  }
  const response = await agentApi.callTool("canvas.project_story", {
    input: {
      canvasId: plan.canvasId,
      storyId: plan.storyId,
      ...(plan.chapterId ? { chapterId: plan.chapterId } : {}),
      baseRevision,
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
        i18n.t("editor:history.projectStory"),
      );
  }
  useAppStore
    .getState()
    .pushToast(
      response.commands.length === 0 ? "info" : "success",
      i18n.t(
        response.commands.length === 0
          ? "editor:menu.projectionCurrent"
          : "editor:menu.projectionSynced",
      ),
      undefined,
      response.warnings.length > 0 ? response.warnings.join("\n") : undefined,
    );
  return true;
}

function reportFailure(error: unknown): false {
  useAppStore
    .getState()
    .pushToast(
      "error",
      i18n.t("editor:menu.projectionFailed"),
      undefined,
      failure(error),
    );
  return false;
}

async function applyPreview(preview: StoryProjectionPreview): Promise<boolean> {
  let release: (() => void) | undefined;
  try {
    release = await useProjectStore.getState().holdWrites();
    return await commitPreview(preview);
  } catch (error) {
    return reportFailure(error);
  } finally {
    release?.();
  }
}

export async function applyStoryProjection(
  preview: StoryProjectionPreview,
): Promise<boolean> {
  return applyPreview(preview);
}

export async function syncStoryProjection(
  canvasId: string,
  storyId: string,
  chapterId?: string,
): Promise<boolean> {
  let release: (() => void) | undefined;
  try {
    release = await useProjectStore.getState().holdWrites();
    const preview = await requestPlan(canvasId, storyId, chapterId);
    return await commitPreview(preview);
  } catch (error) {
    return reportFailure(error);
  } finally {
    release?.();
  }
}

export async function importStoryToProductionCanvas(
  storyId: StoryId,
  name: string,
  chapterId?: string,
): Promise<CanvasId | null> {
  let release: (() => void) | undefined;
  try {
    release = await useProjectStore.getState().holdWrites();
    const response = await agentApi.callTool("story.import_canvas", {
      input: {
        storyId,
        name,
        mode: "linked",
        scriptTitle: i18n.t("domain:nodeTitle.script"),
        ...(chapterId ? { chapterId } : {}),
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
          i18n.t("story:history.importCanvas"),
        );
    }
    const data = response.data as {
      canvasId: CanvasId;
      plan: StoryProjectionPlan;
    };
    openCanvas(data.canvasId);
    useAppStore.getState().setPhase("editing");
    useAppStore.getState().pushToast(
      "success",
      i18n.t("story:import.canvas.done", {
        count: data.plan.createNodes.length + 1,
        name,
      }),
      undefined,
      response.warnings.length > 0 ? response.warnings.join("\n") : undefined,
    );
    return data.canvasId;
  } catch (error) {
    reportFailure(error);
    return null;
  } finally {
    release?.();
  }
}
