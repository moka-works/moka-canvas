import type { StoryJobRecord } from "../../../api/story";
import type {
  DocumentCommand,
  StoryAct,
  StoryDocument,
  StoryKeyframe,
} from "../../../shared/domain/types";
import { i18n } from "../../../shared/i18n";
import { applyActPlan } from "../../story/jobs/actPlan";
import { boardCommands, readBoardAnswer } from "../../story/jobs/apply";
import { checkBoard } from "../../story/jobs/board";
import type { BoardFallback } from "../../story/jobs/boardRun";
import {
  saveEverything,
  useStoryJobStore,
} from "../../story/stores/storyJobStore";
import { requestStoryProjection } from "../interactions/storyProjection";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";

export interface CanvasBoardProposal {
  source: "actPlan" | "storyboard" | "fallback";
  story: StoryDocument;
  chapterId: string;
  acts: StoryAct[];
  commands: DocumentCommand[];
  notes: string[];
  jobIds: string[];
}

function actsFrom(commands: DocumentCommand[]): StoryAct[] | undefined {
  return commands.find(
    (command): command is Extract<DocumentCommand, { type: "setStoryActs" }> =>
      command.type === "setStoryActs",
  )?.acts;
}

function sameTarget(
  record: StoryJobRecord,
  chapterId: string,
  actId?: string,
): boolean {
  return record.items.some((item) => {
    if (item.target.kind === "actPlan") {
      return item.target.chapterId === chapterId && item.target.actId === actId;
    }
    return (
      item.target.kind === "storyboard" && item.target.chapterId === chapterId
    );
  });
}

function relatedJobIds(
  jobs: StoryJobRecord[],
  record: StoryJobRecord,
  chapterId: string,
  actId?: string,
): string[] {
  return jobs
    .filter(
      (held) =>
        held.kind === record.kind &&
        held.readAt === undefined &&
        sameTarget(held, chapterId, actId),
    )
    .map((held) => held.id);
}

/** Turns a completed ActPlan answer into a write-free canvas proposal. */
export function actPlanProposalFromJob(
  story: StoryDocument,
  record: StoryJobRecord,
  jobs: StoryJobRecord[] = [record],
): CanvasBoardProposal | null {
  if (record.kind !== "actPlan" || record.readAt !== undefined) return null;
  const item = record.items.find(
    (held) => held.target.kind === "actPlan" && held.status === "succeeded",
  );
  if (item === undefined) return null;
  const target = item.target;
  if (target.kind !== "actPlan") return null;
  const chapter = story.chapters.find((held) => held.id === target.chapterId);
  if (chapter === undefined) return null;
  const applied = applyActPlan(story, chapter, item);
  if (applied.error !== undefined) return null;
  const acts = actsFrom(applied.commands);
  if (acts === undefined) return null;
  return {
    source: "actPlan",
    story,
    chapterId: chapter.id,
    acts,
    commands: applied.commands,
    notes: [],
    jobIds: relatedJobIds(jobs, record, chapter.id, target.actId),
  };
}

/** Turns a checked Storyboard answer into a write-free canvas proposal. */
export function boardProposalFromJob(
  story: StoryDocument,
  record: StoryJobRecord,
  jobs: StoryJobRecord[] = [record],
): CanvasBoardProposal | null {
  if (record.kind !== "storyboard" || record.readAt !== undefined) return null;
  const item = record.items.find(
    (held) => held.target.kind === "storyboard" && held.status === "succeeded",
  );
  if (item === undefined) return null;
  const target = item.target;
  if (target.kind !== "storyboard") return null;
  const chapter = story.chapters.find((held) => held.id === target.chapterId);
  if (chapter === undefined) return null;
  const reading = readBoardAnswer(story, item);
  const check = checkBoard(story, chapter, reading);
  if (reading.drafts === undefined || check.errors.length > 0) return null;
  const commands = boardCommands(story, chapter.id, reading.drafts);
  const acts = actsFrom(commands);
  if (acts === undefined) return null;
  return {
    source: "storyboard",
    story,
    chapterId: chapter.id,
    acts,
    commands,
    notes: check.warnings,
    jobIds: relatedJobIds(jobs, record, chapter.id),
  };
}

/** Why a successful text answer could not become a proposal, in full. */
export function boardAnswerProblemFromJob(
  story: StoryDocument,
  record: StoryJobRecord,
): string | null {
  if (record.readAt !== undefined) return null;
  const item = record.items.find((held) => held.status === "succeeded");
  if (item === undefined) return null;
  const target = item.target;
  if (target.kind === "actPlan" && record.kind === "actPlan") {
    const chapter = story.chapters.find((held) => held.id === target.chapterId);
    if (chapter === undefined)
      return `${item.id}: ${i18n.t("editor:scriptPanel.boardEpisodeMissing")}`;
    const applied = applyActPlan(story, chapter, item);
    return applied.error === undefined ? null : `${item.id}: ${applied.error}`;
  }
  if (target.kind === "storyboard" && record.kind === "storyboard") {
    const chapter = story.chapters.find((held) => held.id === target.chapterId);
    if (chapter === undefined)
      return `${item.id}: ${i18n.t("editor:scriptPanel.boardEpisodeMissing")}`;
    const reading = readBoardAnswer(story, item);
    const check = checkBoard(story, chapter, reading);
    return check.errors.length === 0
      ? null
      : `${item.id}: ${check.errors.join("\n")}`;
  }
  return null;
}

/** The deterministic fallback is reviewed exactly like a model-written board. */
export function boardProposalFromFallback(
  story: StoryDocument,
  fallback: BoardFallback,
): CanvasBoardProposal | null {
  const chapter = story.chapters.find((held) => held.id === fallback.chapterId);
  if (chapter === undefined) return null;
  const commands = boardCommands(story, chapter.id, fallback.drafts);
  const acts = actsFrom(commands);
  if (acts === undefined) return null;
  return {
    source: "fallback",
    story,
    chapterId: chapter.id,
    acts,
    commands,
    notes: fallback.notes,
    jobIds: fallback.jobIds,
  };
}

/** Any story edit invalidates a board proposal, including cast and prompt edits. */
function baseSignature(story: StoryDocument): string {
  return JSON.stringify(story);
}

function currentStory(storyId: string): StoryDocument | undefined {
  return useProjectStore
    .getState()
    .moka?.stories?.find((story) => story.id === storyId);
}

/** Accepts a proposal once, as one undoable command batch. */
export async function acceptCanvasBoardProposal(
  proposal: CanvasBoardProposal,
  canvasId?: string,
): Promise<boolean> {
  const story = currentStory(proposal.story.id);
  if (story === undefined) {
    useAppStore
      .getState()
      .pushToast("error", i18n.t("editor:scriptPanel.missing"));
    return false;
  }
  if (baseSignature(story) !== baseSignature(proposal.story)) {
    useAppStore
      .getState()
      .pushToast("error", i18n.t("editor:scriptPanel.boardProposalStale"));
    return false;
  }
  const applied = execute(
    i18n.t(
      proposal.source === "actPlan"
        ? "story:history.apply.actPlan"
        : "story:history.apply.storyboard",
    ),
    proposal.commands,
    proposal.jobIds[0],
  );
  if (applied === null) return false;
  if (!(await saveEverything())) {
    const trouble = saveTrouble();
    useAppStore
      .getState()
      .pushToast("error", trouble.message, undefined, trouble.detail);
    return false;
  }
  for (const id of proposal.jobIds) {
    await useStoryJobStore.getState().markRevisionRead(id);
  }
  if (canvasId !== undefined) {
    void requestStoryProjection(canvasId, story.id);
  }
  return true;
}

/** Dismissal settles only job read markers, never the story document. */
export async function dismissCanvasBoardProposal(
  proposal: CanvasBoardProposal,
): Promise<void> {
  for (const id of proposal.jobIds) {
    await useStoryJobStore.getState().markRevisionRead(id);
  }
}

export interface FieldDiff {
  field: string;
  before?: string;
  after?: string;
}

export interface ShotDiff {
  id: string;
  kind: "added" | "modified" | "deleted";
  index: number;
  title: string;
  before?: StoryKeyframe;
  after?: StoryKeyframe;
  fields: FieldDiff[];
}

export interface ActDiff {
  id: string;
  kind: "added" | "modified" | "deleted";
  index: number;
  title: string;
  before?: StoryAct;
  after?: StoryAct;
  fields: FieldDiff[];
  shots: ShotDiff[];
}

function shown(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function changes<T extends object>(
  before: T,
  after: T,
  fields: Array<keyof T>,
  normalize: (field: keyof T, value: T[keyof T]) => unknown = (_field, value) =>
    value,
): FieldDiff[] {
  return fields.flatMap((field) => {
    const oldValue = normalize(field, before[field]);
    const newValue = normalize(field, after[field]);
    return JSON.stringify(oldValue) === JSON.stringify(newValue)
      ? []
      : [
          {
            field: String(field),
            before: shown(oldValue),
            after: shown(newValue),
          },
        ];
  });
}

const ACT_FIELDS: Array<keyof StoryAct> = [
  "title",
  "summary",
  "plan",
  "characterIds",
  "sceneId",
  "propIds",
  "shotGranularity",
  "videoModel",
  "sound",
  "continueFromPrevious",
  "transition",
];

const SHOT_FIELDS: Array<keyof StoryKeyframe> = [
  "title",
  "shotSize",
  "angle",
  "cameraMove",
  "filmRole",
  "content",
  "motion",
  "dialogue",
  "durationMs",
  "references",
  "variantChoices",
  "imageModel",
  "artNotNeeded",
];

function normalizeShot(
  field: keyof StoryKeyframe,
  value: StoryKeyframe[keyof StoryKeyframe],
): unknown {
  if (field === "filmRole") return value ?? "reference";
  if (field === "motion") return value ?? "";
  if (field === "durationMs") return `${String(value)} ms`;
  if (field === "dialogue") {
    return (value as StoryKeyframe["dialogue"])
      .map((line) => [line.speaker, line.text, line.tone ?? ""].join(" — "))
      .join("\n");
  }
  return value;
}

function diffShots(
  before: StoryKeyframe[],
  after: StoryKeyframe[],
): ShotDiff[] {
  const oldById = new Map(before.map((shot) => [shot.id, shot]));
  const newById = new Map(after.map((shot) => [shot.id, shot]));
  const entries: ShotDiff[] = [];
  after.forEach((shot, index) => {
    const held = oldById.get(shot.id);
    if (held === undefined) {
      entries.push({
        id: shot.id,
        kind: "added",
        index,
        title: shot.title,
        after: shot,
        fields: [],
      });
      return;
    }
    const fields = changes(held, shot, SHOT_FIELDS, normalizeShot);
    if (fields.length > 0) {
      entries.push({
        id: shot.id,
        kind: "modified",
        index,
        title: shot.title,
        before: held,
        after: shot,
        fields,
      });
    }
  });
  before.forEach((shot, index) => {
    if (!newById.has(shot.id)) {
      entries.push({
        id: shot.id,
        kind: "deleted",
        index,
        title: shot.title,
        before: shot,
        fields: [],
      });
    }
  });
  return entries.sort((one, other) => one.index - other.index);
}

/** Stable-id structural diff for acts, shots, dialogue, duration and fields. */
export function diffActs(before: StoryAct[], after: StoryAct[]): ActDiff[] {
  const oldById = new Map(before.map((act) => [act.id, act]));
  const newById = new Map(after.map((act) => [act.id, act]));
  const entries: ActDiff[] = [];
  after.forEach((act, index) => {
    const held = oldById.get(act.id);
    if (held === undefined) {
      entries.push({
        id: act.id,
        kind: "added",
        index,
        title: act.title,
        after: act,
        fields: [],
        shots: [],
      });
      return;
    }
    const fields = changes(held, act, ACT_FIELDS);
    const shots = diffShots(held.keyframes, act.keyframes);
    if (fields.length > 0 || shots.length > 0) {
      entries.push({
        id: act.id,
        kind: "modified",
        index,
        title: act.title,
        before: held,
        after: act,
        fields,
        shots,
      });
    }
  });
  before.forEach((act, index) => {
    if (!newById.has(act.id)) {
      entries.push({
        id: act.id,
        kind: "deleted",
        index,
        title: act.title,
        before: act,
        fields: [],
        shots: [],
      });
    }
  });
  return entries.sort((one, other) => one.index - other.index);
}
