/**
 * Where a shot's dubbing stands on the canvas, and how long its lines need.
 *
 * A telling is read line by line, and one card a line would bury a board under
 * its own sound: eight lines of an act are eight cards beside eight shots. So
 * the canvas shows one row a shot — how many of its lines have been read, how
 * long the longest reading runs, and whether any line's words have moved since
 * it was read — and the per-line cards appear only when the reader asks for
 * them.
 *
 * Folding is a way of looking, never a way of deleting. A card that was made is
 * kept whether or not its shot is folded, and expanding a shot whose cards
 * already exist shows those cards rather than making a second set of them.
 *
 * The second half is rhythm, before anything is assembled. What a line will
 * sound like under its shot is `planDubbing`'s answer and what a shot would have
 * to run for its lines to be read at their own pace is `fitShotToLines`'s, so
 * the canvas and the assembly cannot disagree about either. Adopting a
 * suggested length writes the board's own `durationMs` and nothing else: no
 * card is run, no film is re-made, and the shot's video card is left to say
 * that it no longer matches what it was made from.
 */

import { create } from "zustand";
import {
  DEFAULT_NODE_WIDTH,
  MAX_KEYFRAME_MS,
  MIN_KEYFRAME_MS,
  actAt,
  createNode,
  currentTake,
  effectiveStoryLink,
  findResource,
  nowIso,
  targetKey,
  voiceFor,
  voiceHoldsLine,
  voiceTakeOf,
  type AssetId,
  type CanvasDocument,
  type CanvasId,
  type DocumentCommand,
  type MokaFile,
  type NodeId,
  type Point,
  type StoryDocument,
  type StoryKeyframe,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { modelNameOf, useModelStore } from "../../settings/modelStore";
import { planAssembly } from "../../story/assembly";
import {
  fitShotToLines,
  planDubbing,
  spokenLines,
  type DubCue,
  type Measure,
} from "../../story/dubbing";
import { actVideoCeiling, planLineVoiceAsks } from "../../story/jobs/plan";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useProjectStore } from "../stores/projectStore";
import { executeCanvasStoryEdit } from "./canvasStoryCommands";
import { requestStoryProjection } from "./storyProjection";

/** How far a new line card keeps from the card it is laid out beside. */
const CARD_GAP_PX = 24;
/** How much of a line's words a fit row shows. */
const FIT_WORDS_CHARS = 40;
/** What separates the parts of a name nothing else is written under. */
const KEY_SEPARATOR = " ";

/** Where one shot's dubbing lives: the episode, the act and the shot itself. */
export interface VoiceShotRef {
  chapterId: string;
  actId: string;
  keyframeId: string;
}

/** The name a shot's dubbing is folded under. */
export function voiceShotKey(shot: VoiceShotRef): string {
  return `${shot.chapterId}:${shot.actId}:${shot.keyframeId}`;
}

/** How long the project's own records say a file runs. */
export function measureOf(moka: MokaFile): Measure {
  return (assetId: AssetId) => findResource(moka, assetId)?.probe?.durationMs;
}

/** The shot a card reads a line for, when the card is a line card at all. */
export function voiceShotKeyOfNode(node: WorkflowNode): string | undefined {
  const link = node.story;
  if (link === undefined || link.target.kind !== "lineVoice") return undefined;
  return voiceShotKey(link.target);
}

/**
 * The line cards a canvas is not showing, because their shot is folded.
 *
 * What comes back is a view: every one of these nodes is still in the document,
 * still linked and still holding its take.
 */
export function foldedLineVoiceNodeIds(
  nodes: readonly WorkflowNode[],
  isExpanded: (key: string) => boolean,
): Set<NodeId> {
  const folded = new Set<NodeId>();
  for (const node of nodes) {
    const key = voiceShotKeyOfNode(node);
    if (key !== undefined && !isExpanded(key)) folded.add(node.id);
  }
  return folded;
}

// ---------------------------------------------------------------------------
// Folding: which shots show their line cards
// ---------------------------------------------------------------------------

interface VoiceFoldState {
  /** The shots whose line cards are shown, by canvas and shot. */
  expanded: Record<string, boolean>;
  isExpanded: (canvasId: CanvasId, key: string) => boolean;
  setExpanded: (canvasId: CanvasId, key: string, open: boolean) => void;
  reset: () => void;
}

function foldKey(canvasId: CanvasId, key: string): string {
  return `${canvasId}${KEY_SEPARATOR}${key}`;
}

/** Which shots are unfolded, per canvas. Nothing here is document state. */
export const useVoiceFoldStore = create<VoiceFoldState>()((set, get) => ({
  expanded: {},

  isExpanded(canvasId, key) {
    return get().expanded[foldKey(canvasId, key)] === true;
  },

  setExpanded(canvasId, key, open) {
    set((state) => {
      const expanded = { ...state.expanded };
      if (open) expanded[foldKey(canvasId, key)] = true;
      else delete expanded[foldKey(canvasId, key)];
      return { expanded };
    });
  },

  reset() {
    set({ expanded: {} });
  },
}));

// ---------------------------------------------------------------------------
// The row a folded shot shows
// ---------------------------------------------------------------------------

/** One shot's dubbing, as the folded canvas says it. */
export interface VoiceShotRow {
  key: string;
  chapterId: string;
  actId: string;
  keyframeId: string;
  actTitle: string;
  shotTitle: string;
  /** The lines the shot says at all. */
  lineCount: number;
  /** How many of them hold a current recording. */
  recordedCount: number;
  /** The longest of those recordings, where the project measured it. */
  longestMs?: number;
  /** The lines whose words have moved since they were read. */
  staleLineIds: string[];
  /** Every line the shot says, in the order the board holds them. */
  lineIds: string[];
}

/** The current recording of one line, when the board holds one. */
function recordedTake(keyframe: StoryKeyframe, lineId: string) {
  const take = voiceTakeOf(keyframe, lineId);
  return take === undefined ? undefined : currentTake(take.slot);
}

/** One shot's row, or nothing at all when the shot says nothing. */
export function voiceShotRow(
  story: StoryDocument,
  shot: VoiceShotRef,
  measure: Measure,
): VoiceShotRow | undefined {
  const act = actAt(story, shot.chapterId, shot.actId);
  const keyframe = act?.keyframes.find((held) => held.id === shot.keyframeId);
  if (act === undefined || keyframe === undefined) return undefined;
  const lines = spokenLines(keyframe);
  if (lines.length === 0) return undefined;
  const staleLineIds: string[] = [];
  let recordedCount = 0;
  let longestMs: number | undefined;
  for (const line of lines) {
    const take = recordedTake(keyframe, line.id);
    if (take === undefined) continue;
    recordedCount += 1;
    if (!voiceHoldsLine(keyframe, line)) staleLineIds.push(line.id);
    const assetId = take.assetIds[0];
    const material = assetId === undefined ? undefined : measure(assetId);
    if (
      material !== undefined &&
      material > 0 &&
      (longestMs === undefined || material > longestMs)
    ) {
      longestMs = material;
    }
  }
  return {
    key: voiceShotKey(shot),
    chapterId: shot.chapterId,
    actId: shot.actId,
    keyframeId: shot.keyframeId,
    actTitle: act.title,
    shotTitle: keyframe.title,
    lineCount: lines.length,
    recordedCount,
    ...(longestMs === undefined ? {} : { longestMs }),
    staleLineIds,
    lineIds: lines.map((line) => line.id),
  };
}

/** Every shot that says something, one row each, in board order. */
export function voiceShotRows(
  story: StoryDocument,
  measure: Measure,
  chapterId?: string,
): VoiceShotRow[] {
  const rows: VoiceShotRow[] = [];
  for (const chapter of story.chapters) {
    if (chapterId !== undefined && chapter.id !== chapterId) continue;
    for (const act of chapter.acts) {
      for (const keyframe of act.keyframes) {
        const row = voiceShotRow(
          story,
          { chapterId: chapter.id, actId: act.id, keyframeId: keyframe.id },
          measure,
        );
        if (row !== undefined) rows.push(row);
      }
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Length and rhythm
// ---------------------------------------------------------------------------

/** How a line came to sit in the shot it is said in. */
export type VoiceFitKind =
  "fit" | "sped" | "overrun" | "unmeasured" | "missing" | "unplaced";

/** What a shot's reader has to act on first, worst last. */
const FIT_RANK: Record<VoiceFitKind, number> = {
  fit: 0,
  sped: 1,
  unplaced: 2,
  unmeasured: 3,
  missing: 4,
  overrun: 5,
};

/** One line of a shot, as it will be laid under that shot. */
export interface VoiceLineFit {
  lineId: string;
  /** The line's own words, cut to what a row can carry. */
  words: string;
  kind: VoiceFitKind;
  /** What the reading is played at; 1 where it is left alone. */
  speed: number;
  /** How far past its window the reading runs, when it does. */
  overMs?: number;
  /** What the file measures, where the project measured it. */
  materialMs?: number;
  /** The share of the shot this line may call its own. */
  windowMs?: number;
}

/** What one shot's lines would sound like, and what that asks of the shot. */
export interface ShotVoiceFit {
  key: string;
  chapterId: string;
  actId: string;
  keyframeId: string;
  lines: VoiceLineFit[];
  /** The worst of the shot's lines. */
  kind: VoiceFitKind;
  /** The fastest any line of this shot would be played. */
  speed: number;
  /** How far the worst line runs past its window. */
  overMs: number;
  /** The shot's length as the board holds it. */
  currentMs: number;
  /** What the shot would have to run for its lines to be read at their own pace. */
  needMs?: number;
  /** The same, cut to what a shot may be and what a clip may film. */
  suggestedMs?: number;
}

function cueKey(where: {
  chapterId: string;
  actId: string;
  keyframeId: string;
  lineId: string;
}): string {
  return `${voiceShotKey(where)}${KEY_SEPARATOR}${where.lineId}`;
}

function cueKind(cue: DubCue): VoiceFitKind {
  switch (cue.fit) {
    case "natural":
      return "fit";
    case "sped":
      return "sped";
    case "overrun":
      return "overrun";
    default:
      return "unmeasured";
  }
}

function fitWords(text: string): string {
  const words = text.trim();
  return words.length > FIT_WORDS_CHARS
    ? `${words.slice(0, FIT_WORDS_CHARS)}…`
    : words;
}

/** The length a shot may be asked for, cut to what a clip may film. */
function clampShotMs(needMs: number, ceilingMs: number): number {
  return Math.max(
    MIN_KEYFRAME_MS,
    Math.min(MAX_KEYFRAME_MS, ceilingMs, needMs),
  );
}

/**
 * Every shot that says something, with what its lines would sound like.
 *
 * Planned from the document and the material as they stand, through the same
 * two answers the assembly reads, so a row here and a track there are one
 * answer said twice.
 */
export function shotVoiceFits(
  moka: MokaFile,
  story: StoryDocument,
  chapterId?: string,
): Map<string, ShotVoiceFit> {
  const measure = measureOf(moka);
  const { cues, warnings } = planDubbing(
    story,
    planAssembly(story, moka, chapterId).units,
    measure,
  );
  const cueOf = new Map<string, DubCue>();
  for (const cue of cues) cueOf.set(cueKey(cue), cue);
  const overOf = new Map<string, number>();
  for (const warning of warnings) {
    if (warning.kind !== "lineOverrun" || warning.overMs === undefined)
      continue;
    overOf.set(cueKey(warning), warning.overMs);
  }

  const fits = new Map<string, ShotVoiceFit>();
  for (const chapter of story.chapters) {
    if (chapterId !== undefined && chapter.id !== chapterId) continue;
    for (const act of chapter.acts) {
      const ceilingMs = actVideoCeiling(act) * 1000;
      for (const keyframe of act.keyframes) {
        const spoken = spokenLines(keyframe);
        if (spoken.length === 0) continue;
        const shot = {
          chapterId: chapter.id,
          actId: act.id,
          keyframeId: keyframe.id,
        };
        const key = voiceShotKey(shot);
        const lines: VoiceLineFit[] = spoken.map((line) => {
          const held = cueOf.get(`${key}${KEY_SEPARATOR}${line.id}`);
          if (held === undefined) {
            // Nothing was laid down for this line: either nobody read it, or
            // the shot has no picture for it to be heard over.
            return {
              lineId: line.id,
              words: fitWords(line.text),
              kind:
                recordedTake(keyframe, line.id) === undefined
                  ? "missing"
                  : "unplaced",
              speed: 1,
            };
          }
          const overMs = overOf.get(`${key}${KEY_SEPARATOR}${line.id}`);
          return {
            lineId: line.id,
            words: fitWords(line.text),
            kind: cueKind(held),
            speed: held.speed,
            ...(overMs === undefined ? {} : { overMs }),
            ...(held.materialMs === undefined
              ? {}
              : { materialMs: held.materialMs }),
            windowMs: held.windowMs,
          };
        });
        const need = fitShotToLines(keyframe, measure);
        const cut =
          need === undefined ? undefined : clampShotMs(need.needMs, ceilingMs);
        const suggestedMs =
          cut !== undefined && cut > keyframe.durationMs ? cut : undefined;
        fits.set(key, {
          key,
          ...shot,
          lines,
          kind: lines.reduce<VoiceFitKind>(
            (worst, line) =>
              FIT_RANK[line.kind] > FIT_RANK[worst] ? line.kind : worst,
            "fit",
          ),
          speed: Math.max(1, ...lines.map((line) => line.speed)),
          overMs: Math.max(0, ...lines.map((line) => line.overMs ?? 0)),
          currentMs: keyframe.durationMs,
          ...(need === undefined ? {} : { needMs: need.needMs }),
          ...(suggestedMs === undefined ? {} : { suggestedMs }),
        });
      }
    }
  }
  return fits;
}

/** One shot's reading, planned from the whole telling. */
export function shotVoiceFit(
  moka: MokaFile,
  story: StoryDocument,
  shot: VoiceShotRef,
): ShotVoiceFit | undefined {
  return shotVoiceFits(moka, story).get(voiceShotKey(shot));
}

/** Everything the canvas says about a board's dubbing, in one reading. */
export interface CanvasVoiceProjection {
  story: StoryDocument;
  rows: VoiceShotRow[];
  fits: Map<string, ShotVoiceFit>;
}

export function projectVoice(
  moka: MokaFile,
  canvas: CanvasDocument,
): CanvasVoiceProjection | null {
  const story =
    canvas.storyId === undefined
      ? undefined
      : moka.stories?.find((held) => held.id === canvas.storyId);
  if (story === undefined) return null;
  return {
    story,
    rows: voiceShotRows(story, measureOf(moka)),
    fits: shotVoiceFits(moka, story),
  };
}

// ---------------------------------------------------------------------------
// The per-line cards
// ---------------------------------------------------------------------------

/** One line card that does not exist yet, as it would be made. */
export interface LineVoiceCardPlan {
  node: WorkflowNode;
  lineId: string;
  /** The model the line will actually be read by; null is the deployment's. */
  model: string | null;
  /** The model the story names, when this machine no longer has it. */
  goneModel?: string;
  /**
   * What the ask carries beside the words — the speaker's reference
   * recording, where the voice is copied from one. The projection wires these
   * onto the card it adopts.
   */
  inputs: { role: string; assetId: AssetId }[];
}

/** The line-voice place one line of one shot is read into. */
function lineVoiceTarget(shot: VoiceShotRef, lineId: string) {
  return {
    kind: "lineVoice" as const,
    chapterId: shot.chapterId,
    actId: shot.actId,
    keyframeId: shot.keyframeId,
    lineId,
  };
}

/** How many lines an act says before this one, in board order. */
function spokenOrder(act: {
  keyframes: readonly StoryKeyframe[];
}): Map<string, number> {
  const order = new Map<string, number>();
  let at = 0;
  for (const keyframe of act.keyframes) {
    for (const line of spokenLines(keyframe)) {
      at += 1;
      order.set(line.id, at);
    }
  }
  return order;
}

/** Where the next line card of a shot goes: beside the ones already there. */
function cardSpot(
  canvas: CanvasDocument,
  shot: VoiceShotRef,
  at: number,
): Point {
  const key = voiceShotKey(shot);
  const mine = canvas.nodes.filter((node) => voiceShotKeyOfNode(node) === key);
  const anchor =
    mine[mine.length - 1] ??
    canvas.nodes.find((node) => {
      const target = node.story?.target;
      if (target === undefined) return false;
      if (target.kind === "keyframe" || target.kind === "keyframeVideo") {
        return (
          target.chapterId === shot.chapterId &&
          target.actId === shot.actId &&
          target.keyframeId === shot.keyframeId
        );
      }
      return (
        target.kind === "actVideo" &&
        target.chapterId === shot.chapterId &&
        target.actId === shot.actId
      );
    }) ??
    canvas.nodes[canvas.nodes.length - 1];
  const step = DEFAULT_NODE_WIDTH + CARD_GAP_PX;
  if (anchor === undefined) return { x: at * step, y: 0 };
  return {
    x: anchor.bounds.x + anchor.bounds.width + CARD_GAP_PX + at * step,
    y: anchor.bounds.y,
  };
}

/** The model this machine still has, named the way the picker names it. */
function usedModelName(model: string | null): string {
  return model === null
    ? i18n.t("editor:voiceRow.deploymentModel")
    : modelNameOf(useModelStore.getState().view, model);
}

/**
 * The line cards one shot still needs, planned the way the story room plans
 * the reading itself.
 *
 * A line whose card already stands is left alone, whatever mode that card is
 * in: a second card for the same line would only be drafted by the next
 * projection. What a new card carries is the story's own ask — the line's words
 * and nothing else, the voice chain resolved through `resolveVoice`, the
 * parameters `voiceParamsFor` writes and the reference recording
 * `referenceInputFor` attaches — so a card and the job that fills it cannot
 * disagree about what was asked.
 */
export function planLineVoiceCards(
  moka: MokaFile,
  canvas: CanvasDocument,
  story: StoryDocument,
  shot: VoiceShotRef,
): LineVoiceCardPlan[] {
  const act = actAt(story, shot.chapterId, shot.actId);
  const keyframe = act?.keyframes.find((held) => held.id === shot.keyframeId);
  if (act === undefined || keyframe === undefined) return [];
  const taken = new Set(
    canvas.nodes.flatMap((node) => {
      const link = node.story;
      if (link === undefined || link.storyId !== story.id) return [];
      return [targetKey(link.target)];
    }),
  );
  const missing = spokenLines(keyframe).filter(
    (line) => !taken.has(targetKey(lineVoiceTarget(shot, line.id))),
  );
  if (missing.length === 0) return [];

  const asks = new Map<
    string,
    {
      prompt: string;
      params: Record<string, unknown>;
      model: string | null;
      inputs: { role: string; assetId: AssetId }[];
    }
  >();
  for (const wave of planLineVoiceAsks(
    story,
    shot.chapterId,
    shot.actId,
    missing.map((line) => line.id),
  )) {
    for (const item of wave.items) {
      if (item.target.kind !== "lineVoice") continue;
      asks.set(item.target.lineId, {
        prompt: item.prompt,
        params: item.params ?? {},
        model: wave.model,
        inputs: item.inputs ?? [],
      });
    }
  }

  const order = spokenOrder(act);
  return missing.flatMap((line, at) => {
    const ask = asks.get(line.id);
    if (ask === undefined) return [];
    const configured = voiceFor(story, line.characterId, {
      model: "",
    }).model.trim();
    const gone = configured !== "" && ask.model !== configured;
    const speaker = line.speaker.trim();
    const title = [
      act.title,
      i18n.t("editor:voiceRow.cardLine", { number: order.get(line.id) ?? 1 }),
      ...(speaker === "" ? [] : [speaker]),
      ...(gone
        ? [
            i18n.t("editor:voiceRow.cardModel", {
              model: usedModelName(ask.model),
            }),
          ]
        : []),
    ].join(" · ");
    const node = createNode("audio", cardSpot(canvas, shot, at), { title });
    const take = recordedTake(keyframe, line.id);
    const assetId = take?.assetIds[0];
    node.data = {
      audioCategory: "voice",
      ...(assetId !== undefined && findResource(moka, assetId) !== undefined
        ? { assetId }
        : {}),
      generation: {
        capability: "speech",
        mode: "generate",
        model: ask.model ?? "",
        prompt: ask.prompt,
        inputMode: "upstream",
        params: ask.params,
        referenceNodeIds: [],
        updatedAt: nowIso(),
      },
    };
    node.story = {
      storyId: story.id,
      target: lineVoiceTarget(shot, line.id),
      mode: "production",
    };
    return [
      {
        node,
        lineId: line.id,
        model: ask.model,
        ...(gone ? { goneModel: configured } : {}),
        inputs: ask.inputs,
      },
    ];
  });
}

/** How showing a shot's line cards ended. */
export type VoiceCardsOutcome =
  | { ok: true; created: NodeId[]; shown: NodeId[] }
  | { ok: false; reason: string };

function canvasStory(canvasId: CanvasId): {
  moka: MokaFile;
  canvas: CanvasDocument;
  story: StoryDocument;
} | null {
  const { moka } = useProjectStore.getState();
  const canvas = moka?.canvas.find((held) => held.id === canvasId);
  const story =
    canvas?.storyId === undefined
      ? undefined
      : moka?.stories?.find((held) => held.id === canvas.storyId);
  if (moka === null || moka === undefined) return null;
  if (canvas === undefined || story === undefined) return null;
  return { moka, canvas, story };
}

/**
 * Shows one shot's line cards, making only the ones that are not there.
 *
 * Nothing is run and nothing is asked of a model: a card is made so that the
 * line has a place on the board, and the projection that follows adopts it as
 * the story's own card for that line.
 */
export function expandShotVoice(
  canvasId: CanvasId,
  shot: VoiceShotRef,
): VoiceCardsOutcome {
  const held = canvasStory(canvasId);
  if (held === null) {
    return { ok: false, reason: i18n.t("editor:voiceRow.storyGone") };
  }
  const key = voiceShotKey(shot);
  useVoiceFoldStore.getState().setExpanded(canvasId, key, true);
  const planned = planLineVoiceCards(held.moka, held.canvas, held.story, shot);
  const shown = held.canvas.nodes
    .filter((node) => voiceShotKeyOfNode(node) === key)
    .map((node) => node.id);
  if (planned.length === 0) return { ok: true, created: [], shown };
  const commands: DocumentCommand[] = planned.map((plan) => ({
    type: "addNode",
    canvasId,
    node: plan.node,
  }));
  // `execute` has already said why the document refused the change.
  if (execute(i18n.t("editor:voiceRow.history"), commands) === null) {
    return { ok: false, reason: i18n.t("editor:voiceRow.cardsNotMade") };
  }
  void requestStoryProjection(canvasId, held.story.id);
  return {
    ok: true,
    created: planned.map((plan) => plan.node.id),
    shown: [...shown, ...planned.map((plan) => plan.node.id)],
  };
}

/** Hides a shot's line cards again. Nothing is deleted, linked or unlinked. */
export function foldShotVoice(canvasId: CanvasId, shot: VoiceShotRef): void {
  useVoiceFoldStore.getState().setExpanded(canvasId, voiceShotKey(shot), false);
}

// ---------------------------------------------------------------------------
// Adopting a suggested shot length
// ---------------------------------------------------------------------------

/**
 * The production video cards a shot's length is part of.
 *
 * A shot filmed on its own is one card; an act filmed in one piece is cut where
 * its shots end, so the act's clip is made from this shot's length too.
 */
export function shotVideoNodeIds(
  moka: MokaFile,
  canvas: CanvasDocument,
  shot: VoiceShotRef,
): NodeId[] {
  return canvas.nodes.flatMap((node) => {
    if (node.kind !== "video") return [];
    const link = effectiveStoryLink(moka, node.story);
    if (link === undefined || link.mode !== "production") return [];
    const target = link.target;
    if (target.kind === "keyframeVideo") {
      return target.chapterId === shot.chapterId &&
        target.actId === shot.actId &&
        target.keyframeId === shot.keyframeId
        ? [node.id]
        : [];
    }
    if (target.kind === "actVideo") {
      return target.chapterId === shot.chapterId && target.actId === shot.actId
        ? [node.id]
        : [];
    }
    return [];
  });
}

/** How adopting a suggested shot length ended. */
export type ShotLengthOutcome =
  | { ok: true; durationMs: number; staleNodeIds: NodeId[] }
  | { ok: false; reason: string };

/**
 * Writes the length a shot needs for its lines to be read at their own pace.
 *
 * One field of the board and nothing else. The video made from the shot's old
 * length is left where it is and said to be out of date — no card is run, no
 * film is re-made and nothing is assembled — and a reader who would rather
 * keep the overrun simply does not press this.
 */
export function adoptSuggestedShotLength(
  canvasId: CanvasId,
  shot: VoiceShotRef,
): ShotLengthOutcome {
  const held = canvasStory(canvasId);
  if (held === null) {
    return { ok: false, reason: i18n.t("editor:fit.storyGone") };
  }
  const fit = shotVoiceFit(held.moka, held.story, shot);
  if (fit?.suggestedMs === undefined) {
    return { ok: false, reason: i18n.t("editor:fit.nothingToFit") };
  }
  const command: DocumentCommand = {
    type: "updateStoryKeyframe",
    storyId: held.story.id,
    chapterId: shot.chapterId,
    actId: shot.actId,
    keyframeId: shot.keyframeId,
    patch: { durationMs: fit.suggestedMs },
  };
  const staleNodeIds = shotVideoNodeIds(held.moka, held.canvas, shot);
  // `execute` has already said why the document refused the change.
  if (
    executeCanvasStoryEdit(canvasId, i18n.t("editor:fit.history"), [
      command,
    ]) === null
  ) {
    return { ok: false, reason: i18n.t("editor:fit.notWritten") };
  }
  useAppStore.getState().pushToast(
    "success",
    i18n.t("editor:fit.applied", {
      seconds: (fit.suggestedMs / 1000).toFixed(1),
    }),
    undefined,
    staleNodeIds.length === 0
      ? undefined
      : i18n.t("editor:fit.staleVideo", { count: staleNodeIds.length }),
  );
  return { ok: true, durationMs: fit.suggestedMs, staleNodeIds };
}
