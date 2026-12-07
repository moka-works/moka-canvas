import { agentApi } from "../../../api/agent";
import { ApiError, errorText } from "../../../api/client";
import {
  newId,
  type CanvasId,
  type DocumentCommand,
  type GroupMembership,
  type StoryId,
  type ProjectionPatch,
  type WorkflowEdge,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { useStoryProductionStore } from "../stores/storyProductionStore";
import { warningText } from "../warningText";
import { fitViewAction } from "./actions";
import { openCanvas } from "./canvasTree";

export interface StoryProjectionPlan {
  storyId: string;
  canvasId?: string;
  chapterId?: string;
  createNodes: WorkflowNode[];
  createEdges: WorkflowEdge[];
  createGroups: WorkflowNode[];
  updateGroups: GroupMembership[];
  deleteGroups: string[];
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

export type StoryProjectionRequestMode = "apply" | "preview" | "applyPreview";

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

export function storyProjectionEmpty(plan: StoryProjectionPlan): boolean {
  return (
    plan.createNodes.length === 0 &&
    plan.createEdges.length === 0 &&
    plan.createGroups.length === 0 &&
    plan.updateGroups.length === 0 &&
    plan.deleteGroups.length === 0 &&
    plan.updateNodes.length === 0 &&
    plan.markDraft.length === 0 &&
    plan.deleteEdges.length === 0
  );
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

interface ProjectionCommit {
  ok: boolean;
  changed: boolean;
}

async function commitPreview(
  preview: StoryProjectionPreview,
  notify = true,
): Promise<ProjectionCommit> {
  const { plan, baseRevision } = preview;
  if (storyProjectionEmpty(plan)) {
    if (notify) {
      useAppStore
        .getState()
        .pushToast(
          "info",
          i18n.t("editor:menu.projectionCurrent"),
          undefined,
          preview.warnings.length > 0
            ? preview.warnings.map(warningText).join("\n")
            : undefined,
        );
    }
    return { ok: true, changed: false };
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
  const changed = response.commands.length > 0;
  if (changed && response.changeSetId) {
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
  if (notify) {
    useAppStore
      .getState()
      .pushToast(
        changed ? "success" : "info",
        i18n.t(
          changed
            ? "editor:menu.projectionSynced"
            : "editor:menu.projectionCurrent",
        ),
        undefined,
        response.warnings.length > 0
          ? response.warnings.map(warningText).join("\n")
          : undefined,
      );
  }
  return { ok: true, changed };
}

function reportFailure(error: unknown): string {
  const detail = failure(error);
  useAppStore
    .getState()
    .pushToast(
      "error",
      i18n.t("editor:menu.projectionFailed"),
      undefined,
      detail,
    );
  return detail;
}

async function withProjectionLease<T>(work: () => Promise<T>): Promise<T> {
  let release: (() => void) | undefined;
  try {
    // holdWrites flushes before taking the lease. Do not diff a story that only
    // exists in this window, and do not let autosave race the server-side apply.
    release = await useProjectStore.getState().holdWrites();
    const project = useProjectStore.getState();
    if (project.pending.length > 0 || project.saveStatus !== "saved") {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    return await work();
  } finally {
    release?.();
  }
}

async function applyPreview(
  preview: StoryProjectionPreview,
  notify = true,
): Promise<ProjectionCommit> {
  return withProjectionLease(() => commitPreview(preview, notify));
}

export async function applyStoryProjection(
  preview: StoryProjectionPreview,
): Promise<boolean> {
  try {
    return (await applyPreview(preview)).ok;
  } catch (error) {
    reportFailure(error);
    return false;
  }
}

async function performSync(
  canvasId: string,
  storyId: string,
  chapterId: string | undefined,
  notify: boolean,
  mayApply: () => boolean = () => true,
): Promise<ProjectionCommit & { preview: StoryProjectionPreview }> {
  return withProjectionLease(async () => {
    const preview = await requestPlan(canvasId, storyId, chapterId);
    if (!mayApply()) return { ok: false, changed: false, preview };
    const committed = await commitPreview(preview, notify);
    return { ...committed, preview };
  });
}

export async function syncStoryProjection(
  canvasId: string,
  storyId: string,
  chapterId?: string,
): Promise<boolean> {
  try {
    return (await performSync(canvasId, storyId, chapterId, true)).ok;
  } catch (error) {
    reportFailure(error);
    return false;
  }
}

function isCurrentCanvas(canvasId: string, storyId: string): boolean {
  const { moka, activeCanvasId } = useProjectStore.getState();
  const active = moka?.canvas.find(
    (canvas) => canvas.id === (activeCanvasId ?? moka.canvas[0]?.id),
  );
  return active?.id === canvasId && active.storyId === storyId;
}

function currentStorySignature(storyId: string): string {
  const story = useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === storyId);
  return story === undefined ? "" : JSON.stringify(story);
}

interface QueuedProjection {
  storyId: string;
  chapterId?: string;
  mode: StoryProjectionRequestMode;
  waiters: Array<(ok: boolean) => void>;
}

const PROJECTION_DEBOUNCE_MS = 60;

/** One trailing-edge queue per canvas. A newer request replaces the queued work,
 * never the apply already in flight, and all superseded callers share its answer.
 */
class CanvasProjectionController {
  private queued: QueuedProjection | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private active = false;
  private fitted = false;
  private localSignature: string | null = null;

  constructor(private readonly canvasId: string) {}

  activate(): void {
    this.active = true;
  }

  deactivate(): void {
    this.active = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.settleQueued(false);
  }

  reset(): void {
    this.deactivate();
    this.localSignature = null;
    this.fitted = false;
  }

  noteLocalSignature(signature: string): void {
    this.localSignature = signature;
  }

  consumeLocalSignature(signature: string): boolean {
    if (this.localSignature !== signature) return false;
    this.localSignature = null;
    return true;
  }

  request(
    storyId: string,
    mode: StoryProjectionRequestMode,
    chapterId?: string,
  ): Promise<boolean> {
    if (mode === "apply") {
      this.noteLocalSignature(currentStorySignature(storyId));
    }
    return new Promise((resolve) => {
      const waiters = this.queued?.waiters ?? [];
      waiters.push(resolve);
      this.queued = { storyId, mode, chapterId, waiters };
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.pump();
      }, PROJECTION_DEBOUNCE_MS);
    });
  }

  observe(storyId: string, signature: string): void {
    if (this.consumeLocalSignature(signature)) return;
    void this.request(storyId, "preview");
  }

  private settleQueued(ok: boolean): void {
    const queued = this.queued;
    this.queued = null;
    for (const resolve of queued?.waiters ?? []) resolve(ok);
  }

  private async pump(): Promise<void> {
    if (this.running || this.queued === null) return;
    const request = this.queued;
    this.queued = null;
    this.running = true;
    const store = useStoryProductionStore.getState();
    store.updateView(this.canvasId, { busy: true, error: null });
    let ok = false;
    try {
      if (!this.active && request.mode === "apply") {
        // A canvas switched away before its trailing debounce is no longer
        // allowed to apply. Its next open will show an external preview instead.
        ok = false;
      } else if (request.mode === "preview") {
        const preview = await withProjectionLease(() =>
          requestPlan(this.canvasId, request.storyId, request.chapterId),
        );
        const reportable =
          !storyProjectionEmpty(preview.plan) ||
          preview.warnings.length > 0 ||
          preview.plan.warnings.length > 0;
        store.updateView(this.canvasId, {
          preview: reportable ? preview : null,
        });
        ok = true;
      } else if (request.mode === "applyPreview") {
        const preview = store.views[this.canvasId]?.preview;
        if (preview === undefined || preview === null) {
          ok = false;
        } else if (!isCurrentCanvas(this.canvasId, request.storyId)) {
          ok = false;
        } else {
          const committed = await applyPreview(preview, true);
          ok = committed.ok;
          if (ok) {
            store.clearPreview(this.canvasId);
            this.fitOnce(committed.changed, request.storyId);
          }
        }
      } else {
        const applied = await performSync(
          this.canvasId,
          request.storyId,
          request.chapterId,
          true,
          () => this.active && isCurrentCanvas(this.canvasId, request.storyId),
        );
        if (!applied.ok && !isCurrentCanvas(this.canvasId, request.storyId)) {
          store.updateView(this.canvasId, { preview: applied.preview });
        }
        ok = applied.ok;
        if (ok) {
          store.clearPreview(this.canvasId);
          this.fitOnce(applied.changed, request.storyId);
        }
      }
    } catch (error) {
      const detail = reportFailure(error);
      store.updateView(this.canvasId, { error: detail });
    } finally {
      store.updateView(this.canvasId, { busy: false });
      this.running = false;
      for (const resolve of request.waiters) resolve(ok);
      if (this.queued !== null) void this.pump();
    }
  }

  private fitOnce(changed: boolean, storyId: string): void {
    if (!changed || this.fitted || !isCurrentCanvas(this.canvasId, storyId)) {
      return;
    }
    this.fitted = true;
    fitViewAction();
  }
}

const controllers = new Map<string, CanvasProjectionController>();

function controllerFor(canvasId: string): CanvasProjectionController {
  let held = controllers.get(canvasId);
  if (held === undefined) {
    held = new CanvasProjectionController(canvasId);
    controllers.set(canvasId, held);
  }
  return held;
}

export function activateStoryProjection(canvasId: string): void {
  controllerFor(canvasId).activate();
}

export function deactivateStoryProjection(canvasId: string): void {
  controllers.get(canvasId)?.deactivate();
}

export function requestStoryProjection(
  canvasId: string,
  storyId: string,
  mode: StoryProjectionRequestMode = "apply",
  chapterId?: string,
): Promise<boolean> {
  return controllerFor(canvasId).request(storyId, mode, chapterId);
}

export function observeStoryProjection(
  canvasId: string,
  storyId: string,
  signature: string,
): void {
  controllerFor(canvasId).observe(storyId, signature);
}

export function trackStoryJobsForProjection(
  canvasId: string,
  storyId: string,
  jobIds: string[],
): void {
  useStoryProductionStore
    .getState()
    .trackJobs(canvasId, storyId, jobIds, currentStorySignature(storyId));
}

export function trackElementExtractionForProjection(
  canvasId: string,
  storyId: string,
): void {
  useStoryProductionStore
    .getState()
    .trackExtraction(canvasId, storyId, currentStorySignature(storyId));
}

export function hasTrackedStoryWork(storyId: string): boolean {
  const state = useStoryProductionStore.getState();
  return (
    state.extractions[storyId] !== undefined ||
    Object.values(state.trackedJobs).some((held) => held.storyId === storyId)
  );
}

export function resetStoryProjectionControllers(): void {
  for (const controller of controllers.values()) controller.reset();
  controllers.clear();
  useStoryProductionStore.getState().resetTracking();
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
