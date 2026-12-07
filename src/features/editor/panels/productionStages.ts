import {
  actGranularity,
  currentTake,
  effectiveStoryLink,
  frameSettled,
  keyframeAt,
  slotAt,
  voiceHoldsLine,
  voiceTakeOf,
  type CanvasDocument,
  type MokaFile,
  type NodeId,
  type ResourceEntry,
  type StoryAct,
  type StoryDocument,
  type StorySlot,
  type StorySlotTarget,
  type WorkflowEdge,
  type WorkflowNode,
} from "../../../shared/domain";
import type {
  StoryProductionStage,
  StoryProductionView,
} from "../stores/storyProductionStore";

export interface ProductionStageSummary {
  id: StoryProductionStage;
  missing: number;
  total: number;
  nodeIds: string[];
  missingNodeIds: string[];
  staleNodeIds: string[];
}

export interface ProductionActOption {
  id: string;
  chapterId: string;
  title: string;
  chapterTitle: string;
}

export interface ProductionStageDerivation {
  stages: Record<StoryProductionStage, ProductionStageSummary>;
  acts: ProductionActOption[];
}

const STAGE_IDS: StoryProductionStage[] = [
  "script",
  "assets",
  "storyboard",
  "pictures",
  "sound",
  "film",
];

function resources(moka: MokaFile): Map<string, ResourceEntry> {
  const entries = Object.values(moka.resources).flat() as ResourceEntry[];
  return new Map(entries.map((entry) => [entry.id, entry]));
}

function hasFiles(slot: StorySlot | undefined): boolean {
  return slot !== undefined && currentTake(slot) !== undefined;
}

function productionNodes(
  canvas: CanvasDocument,
  storyId: string,
): WorkflowNode[] {
  return canvas.nodes.filter((node) => node.story?.storyId === storyId);
}

function targetActId(target: StorySlotTarget): string | undefined {
  return "actId" in target ? target.actId : undefined;
}

function nodeStage(node: WorkflowNode): StoryProductionStage | null {
  if (node.kind === "script") return "script";
  if (node.kind === "export") return "film";
  const kind = node.story?.target.kind;
  if (kind === "element") return "assets";
  if (kind === "keyframe" || kind === "actVideo" || kind === "keyframeVideo") {
    return "pictures";
  }
  if (kind === "actVoice" || kind === "lineVoice" || kind === "actMusic") {
    return "sound";
  }
  return null;
}

function targetStale(story: StoryDocument, node: WorkflowNode): boolean {
  const link = node.story;
  if (link === undefined) return false;
  if (link.target.kind !== "lineVoice") return false;
  const keyframe = keyframeAt(story, link.target);
  const line = keyframe?.dialogue.find(
    (held) => held.id === (link.target as { lineId: string }).lineId,
  );
  return (
    keyframe !== undefined &&
    line !== undefined &&
    voiceTakeOf(keyframe, line.id) !== undefined &&
    !voiceHoldsLine(keyframe, line)
  );
}

function missingActVideo(act: StoryAct, story: StoryDocument): number {
  if (actGranularity(act, story.shotGranularity) === "keyframe") {
    return act.keyframes.filter((keyframe) => !hasFiles(keyframe.video)).length;
  }
  return hasFiles(act.video) ? 0 : 1;
}

function videoPlaces(act: StoryAct, story: StoryDocument): number {
  if (actGranularity(act, story.shotGranularity) === "keyframe") {
    return act.keyframes.length;
  }
  return 1;
}

function cutReady(
  story: StoryDocument,
  moka: MokaFile,
  chapterId: string,
): boolean {
  const cut = story.edit.chapterCuts?.find(
    (held) => held.chapterId === chapterId,
  );
  const timelineId =
    cut?.timelineId ??
    (story.chapters.length === 1 ? story.edit.timelineId : undefined);
  if (timelineId === undefined) return false;
  const timeline = moka.timelines?.find((held) => held.id === timelineId);
  return timeline !== undefined && timeline.clips.length > 0;
}

/**
 * Real story gaps plus the state of their existing cards. Staleness deliberately
 * uses only live links, current takes and voice text; C10 will add run digests.
 */
export function deriveProductionStages(
  moka: MokaFile,
  canvas: CanvasDocument,
): ProductionStageDerivation | null {
  const storyId = canvas.storyId;
  const story = moka.stories?.find((held) => held.id === storyId);
  if (storyId === undefined || story === undefined) return null;

  const linked = productionNodes(canvas, storyId);
  const files = resources(moka);
  const stages = Object.fromEntries(
    STAGE_IDS.map((id) => [
      id,
      {
        id,
        missing: 0,
        total: 0,
        nodeIds: [],
        missingNodeIds: [],
        staleNodeIds: [],
      },
    ]),
  ) as unknown as Record<StoryProductionStage, ProductionStageSummary>;
  const acts: ProductionActOption[] = [];

  // A card is asked for once per stage, and the script, storyboard and film
  // stages already hold theirs: membership is read by id rather than scanned,
  // which a board of several hundred cards pays for on every change.
  const held = new Map<StoryProductionStage, Set<NodeId>>();

  stages.script.nodeIds = canvas.nodes
    .filter((node) => node.kind === "script")
    .map((node) => node.id);
  stages.storyboard.nodeIds = linked.map((node) => node.id);
  stages.film.nodeIds = canvas.nodes
    .filter((node) => node.kind === "export")
    .map((node) => node.id);

  if (story.chapters.length === 0) {
    stages.script.total = 1;
    stages.script.missing = 1;
  } else {
    stages.script.total = story.chapters.length;
    stages.script.missing = story.chapters.filter(
      (chapter) =>
        chapter.title.trim() === "" || chapter.synopsis.trim() === "",
    ).length;
  }

  if (story.elements.length === 0) {
    stages.assets.total = 1;
    stages.assets.missing = 1;
  }
  for (const element of story.elements) {
    const forms = [element, ...(element.variants ?? [])];
    for (const form of forms) {
      stages.assets.total += 1;
      if (!hasFiles(form.main)) stages.assets.missing += 1;
      if (element.kind === "character") {
        stages.assets.total += 1;
        if (!hasFiles(form.turnaround)) stages.assets.missing += 1;
      }
    }
  }

  for (const chapter of story.chapters) {
    if (chapter.acts.length === 0) {
      stages.storyboard.total += 1;
      stages.storyboard.missing += 1;
    }
    for (const act of chapter.acts) {
      acts.push({
        id: act.id,
        chapterId: chapter.id,
        title: act.title,
        chapterTitle: chapter.title,
      });
      stages.storyboard.total += 1;
      if (act.transition === undefined && act.keyframes.length === 0) {
        stages.storyboard.missing += 1;
      }

      if (act.transition === undefined) {
        for (const keyframe of act.keyframes) {
          stages.pictures.total += 1;
          if (!frameSettled(keyframe)) stages.pictures.missing += 1;
          for (const line of keyframe.dialogue) {
            if (line.text.trim() === "") continue;
            stages.sound.total += 1;
            const voice = voiceTakeOf(keyframe, line.id);
            if (voice === undefined || !hasFiles(voice.slot)) {
              stages.sound.missing += 1;
            }
          }
        }
      }
      stages.pictures.total += videoPlaces(act, story);
      stages.pictures.missing += missingActVideo(act, story);
      const scored = [
        act.sound.music,
        act.sound.sfx,
        act.sound.ambience ?? "",
      ].some((words) => words.trim() !== "");
      if (scored) {
        stages.sound.total += 1;
        if (!hasFiles(act.music)) stages.sound.missing += 1;
      }
    }
    stages.film.total += 1;
    if (!cutReady(story, moka, chapter.id)) stages.film.missing += 1;
  }

  for (const id of STAGE_IDS) held.set(id, new Set(stages[id].nodeIds));

  for (const node of linked) {
    const stageId = nodeStage(node);
    if (stageId === null || stageId === "storyboard") continue;
    const stage = stages[stageId];
    const already = held.get(stageId)!;
    if (!already.has(node.id)) {
      already.add(node.id);
      stage.nodeIds.push(node.id);
    }
    const link = effectiveStoryLink(moka, node.story);
    const target = node.story?.target;
    if (link === undefined || target === undefined) continue;
    const take = slotAt(story, target);
    const current = take === undefined ? undefined : currentTake(take);
    const assetId = (node.data as { assetId?: string }).assetId;
    const missing =
      current === undefined || assetId === undefined || !files.has(assetId);
    if (missing) stage.missingNodeIds.push(node.id);
    const stale =
      link.mode !== "production" ||
      link.invalidReason !== undefined ||
      (current !== undefined &&
        assetId !== undefined &&
        !current.assetIds.includes(assetId)) ||
      targetStale(story, node);
    if (stale) stage.staleNodeIds.push(node.id);
  }

  return { stages, acts };
}

/** Cards represented by one act or one shot in the native storyboard table. */
export function storyboardTargetNodeIds(
  moka: MokaFile,
  canvas: CanvasDocument,
  actId: string,
  keyframeId?: string,
): string[] {
  const storyId = canvas.storyId;
  if (
    storyId === undefined ||
    !moka.stories?.some((story) => story.id === storyId)
  ) {
    return [];
  }
  return productionNodes(canvas, storyId)
    .filter((node) => {
      const target = node.story?.target;
      if (target === undefined || targetActId(target) !== actId) return false;
      if (keyframeId === undefined) return true;
      return "keyframeId" in target && target.keyframeId === keyframeId;
    })
    .map((node) => node.id);
}

/** Null means no canvas filter; otherwise only these cards and their wires show. */
export function filterProductionCanvas(
  moka: MokaFile,
  canvas: CanvasDocument,
  view: StoryProductionView | undefined,
): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } | null {
  if (
    view === undefined ||
    (view.stage !== "pictures" && view.stage !== "sound") ||
    (!view.missingOnly && !view.staleOnly && view.actId === null)
  ) {
    return null;
  }
  const derived = deriveProductionStages(moka, canvas);
  if (derived === null) return null;
  const stage = derived.stages[view.stage];
  let ids = new Set(stage.nodeIds);
  if (view.missingOnly) {
    const missing = new Set(stage.missingNodeIds);
    ids = new Set([...ids].filter((id) => missing.has(id)));
  }
  if (view.staleOnly) {
    const stale = new Set(stage.staleNodeIds);
    ids = new Set([...ids].filter((id) => stale.has(id)));
  }
  if (view.actId !== null) {
    const inAct = new Set(storyboardTargetNodeIds(moka, canvas, view.actId));
    ids = new Set([...ids].filter((id) => inAct.has(id)));
  }
  const nodes = canvas.nodes.filter(
    (node) => node.kind === "script" || ids.has(node.id),
  );
  const visible = new Set(nodes.map((node) => node.id));
  const edges = canvas.edges.filter(
    (edge) =>
      visible.has(edge.source.nodeId) && visible.has(edge.target.nodeId),
  );
  return { nodes, edges };
}
