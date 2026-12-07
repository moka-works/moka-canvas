/**
 * The canvas's one way into production dubbing.
 *
 * A line read aloud, an act's lines, a chapter's lines and the shots a reader
 * selected are all the same ask with a different `only` list: every one of them
 * is planned by {@link planLineVoiceAsks} and handed to the story job start, so
 * a single line is not a second execution path beside the batch — it is the
 * batch with one piece in it. The story room's own act and line buttons use the
 * same entry.
 *
 * What this file adds on top of that path is the two things the canvas owes a
 * dubbing card. The first is the preflight: nothing is asked of a model before
 * one confirmation, and that confirmation says how many lines each model will
 * read, how many reference recordings travel with them, what the resolver had
 * to fall back to, and how many lines the chosen mode leaves alone.
 *
 * The second is the card. The server files an answer into the story's slot
 * itself, and says on the piece whether the line moved under it — a piece whose
 * line moved is never filed, and its recording stays a candidate. What is left
 * for the canvas is to keep the story room's own reader from writing such a
 * recording over the story's take, and to stamp the audio card linked to the
 * line the way a production card that ran is stamped.
 */

import { create } from "zustand";

import { ApiError, projectsApi } from "../../../api";
import {
  storyApi,
  type StoryJobItem,
  type StoryJobItemDraft,
  type StoryJobRecord,
} from "../../../api/story";
import {
  actAt,
  currentTake,
  findNode,
  keyframeAt,
  nowIso,
  slotAt,
  targetKey,
  voiceFor,
  voiceHoldsLine,
  voiceTakeOf,
  type CanvasDocument,
  type DocumentCommand,
  type NodeData,
  type ResultSlot,
  type RunStamp,
  type StoryDocument,
  type StoryKeyframe,
  type StorySlotTarget,
  type WorkflowNode,
} from "../../../shared/domain";
import { MAX_RESULT_SLOTS } from "../../../shared/domain/constants";
import { canonicalJson, fnv1a64 } from "../../../shared/domain/runDigest";
import { i18n } from "../../../shared/i18n";
import { failureText } from "../../../shared/i18n/problems";
import { applyJobResults } from "../../story/jobs/apply";
import {
  planLineVoiceAsks,
  resolveVoice,
  type LineVoiceWave,
} from "../../story/jobs/plan";
import { storyParallel } from "../../story/stores/storyBatch";
import { POLL_MS } from "../../story/stores/storyJobStore";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { failureDetail } from "./runFreshness";

/**
 * The batch kind the server knows a line reading by.
 *
 * A batch is one step of one capability, and every line read aloud travels as
 * a `voice` batch whose pieces name `lineVoice` targets — which is the entry
 * the story room's own buttons use, and the only one the server accepts.
 */
const LINE_VOICE_JOB_KIND = "voice" as const;

/** How many looks one batch is followed for before this window lets it go. */
const WATCH_LOOKS = 600;

/**
 * What the server's target guard adds to a piece.
 *
 * Read defensively: a record written before the guard existed carries none of
 * it, and a window that has not been told about these fields still has to read
 * the ones it does carry.
 */
interface GuardedPiece {
  inputDigest?: string;
  stale?: boolean;
  staleFields?: string[];
  applied?: boolean;
  applyError?: string;
  blockedReason?: string;
}

function guarded(item: StoryJobItem): GuardedPiece {
  return item as StoryJobItem & GuardedPiece;
}

/** One line of the telling, by the place it is said in. */
export interface VoicePlace {
  chapterId: string;
  actId: string;
  keyframeId: string;
  lineId: string;
}

/** What an entry asks about. Every scope is the same ask over fewer lines. */
export type VoiceBatchScope =
  | ({ kind: "line" } & VoicePlace)
  | { kind: "act"; chapterId: string; actId: string }
  | { kind: "chapter"; chapterId: string }
  | {
      kind: "shots";
      shots: Array<{ chapterId: string; actId: string; keyframeId: string }>;
    };

/** What an entry asks for: what is missing, what changed, or everything. */
export type VoiceBatchMode = "missing" | "changed" | "all";

/** The modes an entry offers, in the order the dialog lists them. */
export const VOICE_BATCH_MODES: VoiceBatchMode[] = [
  "missing",
  "changed",
  "all",
];

/** What one scope says about itself, for every place that offers it. */
export const VOICE_SCOPE_LABEL: Record<VoiceBatchScope["kind"], string> = {
  line: "editor:voice.scope.line",
  act: "editor:voice.scope.act",
  chapter: "editor:voice.scope.chapter",
  shots: "editor:voice.scope.shots",
};

/** What a mode is called, for every place that offers one. */
export const VOICE_MODE_LABEL: Record<VoiceBatchMode, string> = {
  missing: "editor:voice.mode.missing",
  changed: "editor:voice.mode.changed",
  all: "editor:voice.mode.all",
};

/** One piece of the batch, with what it was planned from. */
export interface VoiceItemPlan {
  itemId: string;
  place: VoicePlace;
  /** The model this piece is asked of; null is the deployment's own. */
  model: string | null;
  /** The normalized reading this piece was asked from. */
  askDigest: string;
  speaker: string;
  text: string;
  /** How many reference recordings travel with the piece. */
  references: number;
  /** What the line was recorded as when the batch was planned. */
  read: { text: string; voice: string };
}

/** One model's share of the batch. */
export interface VoiceModelGroup {
  model: string | null;
  items: StoryJobItemDraft[];
  lines: number;
  references: number;
}

/** Something the resolver had to fall back to for one line. */
export interface VoiceFallback {
  itemId: string;
  speaker: string;
  text: string;
  kind: "voice" | "model";
  /** What the story named, which this machine cannot use. */
  named: string;
  /** Where the answer came from instead. */
  source: "default" | "room";
}

/** Everything one confirmation would send, and everything it would not. */
export interface VoicePreflight {
  scope: VoiceBatchScope;
  mode: VoiceBatchMode;
  /** What would be asked, one wave a model, already cut to a batch's size. */
  waves: LineVoiceWave[];
  groups: VoiceModelGroup[];
  plans: VoiceItemPlan[];
  /** How many lines would be read. */
  lines: number;
  /** How many reference recordings travel with them. */
  references: number;
  /** Lines with a current recording this mode leaves alone. */
  skippedCurrent: number;
  /** Lines with no recording at all that "changed" leaves alone. */
  skippedMissing: number;
  fallbacks: VoiceFallback[];
}

// ---------------------------------------------------------------------------
// Scopes
// ---------------------------------------------------------------------------

/** The scope one line's own card stands for. */
export function lineVoiceScope(
  place: VoicePlace,
): Extract<VoiceBatchScope, { kind: "line" }> {
  // The kind is written last so a place handed over with one of its own — a
  // slot target, say — cannot turn the scope into something else.
  return { ...place, kind: "line" };
}

/** The scope one act's lines stand for. */
export function actVoiceScope(
  chapterId: string,
  actId: string,
): Extract<VoiceBatchScope, { kind: "act" }> {
  return { kind: "act", chapterId, actId };
}

/** The scope one chapter's lines stand for. */
export function chapterVoiceScope(
  chapterId: string,
): Extract<VoiceBatchScope, { kind: "chapter" }> {
  return { kind: "chapter", chapterId };
}

/** The shots the selected cards stand for, in the order they were chosen. */
export function shotsVoiceScope(
  canvas: CanvasDocument,
  nodeIds: readonly string[],
): Extract<VoiceBatchScope, { kind: "shots" }> {
  const shots: Array<{
    chapterId: string;
    actId: string;
    keyframeId: string;
  }> = [];
  const seen = new Set<string>();
  for (const nodeId of nodeIds) {
    const target = findNode(canvas, nodeId)?.story?.target;
    if (target === undefined || !("keyframeId" in target)) continue;
    const shot = {
      chapterId: target.chapterId,
      actId: target.actId,
      keyframeId: target.keyframeId,
    };
    const key = `${shot.chapterId}:${shot.actId}:${shot.keyframeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shots.push(shot);
  }
  return { kind: "shots", shots };
}

/** The one line a selected card is linked to, when the selection names one. */
export function selectedLineScope(
  canvas: CanvasDocument,
  nodeIds: readonly string[],
): Extract<VoiceBatchScope, { kind: "line" }> | null {
  const first = nodeIds
    .map((nodeId) => findNode(canvas, nodeId)?.story?.target)
    .find((target) => target !== undefined && target.kind === "lineVoice");
  if (first === undefined || first.kind !== "lineVoice") return null;
  return lineVoiceScope({
    chapterId: first.chapterId,
    actId: first.actId,
    keyframeId: first.keyframeId,
    lineId: first.lineId,
  });
}

/** The lines a scope stands for, in the order the board holds them. */
export function voiceScopePlaces(
  story: StoryDocument,
  scope: VoiceBatchScope,
): VoicePlace[] {
  const places: VoicePlace[] = [];
  const push = (
    chapterId: string,
    actId: string,
    keyframe: StoryKeyframe,
    only?: string,
  ) => {
    for (const line of keyframe.dialogue) {
      if (line.text.trim() === "") continue;
      if (only !== undefined && line.id !== only) continue;
      places.push({
        chapterId,
        actId,
        keyframeId: keyframe.id,
        lineId: line.id,
      });
    }
  };
  switch (scope.kind) {
    case "line": {
      const keyframe = keyframeAt(story, scope);
      if (keyframe !== undefined) {
        push(scope.chapterId, scope.actId, keyframe, scope.lineId);
      }
      return places;
    }
    case "act": {
      const act = actAt(story, scope.chapterId, scope.actId);
      for (const keyframe of act?.keyframes ?? []) {
        push(scope.chapterId, scope.actId, keyframe);
      }
      return places;
    }
    case "chapter": {
      const chapter = story.chapters.find(
        (held) => held.id === scope.chapterId,
      );
      for (const act of chapter?.acts ?? []) {
        for (const keyframe of act.keyframes) {
          push(scope.chapterId, act.id, keyframe);
        }
      }
      return places;
    }
    case "shots": {
      for (const shot of scope.shots) {
        const keyframe = keyframeAt(story, shot);
        if (keyframe !== undefined) push(shot.chapterId, shot.actId, keyframe);
      }
      return places;
    }
  }
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** The line a place names, when the story still holds it. */
function lineAt(story: StoryDocument, place: VoicePlace) {
  return keyframeAt(story, place)?.dialogue.find(
    (line) => line.id === place.lineId,
  );
}

/**
 * The reading one ask was made from, normalized.
 *
 * The words, the tone, the character and the voice the resolver settled on —
 * its name, pace, pitch, standing instructions and reference recording — and
 * the act the line is said in. Everything a change to the ask would move is
 * here and nothing that merely describes the window is, so the same line gives
 * the same digest in every window and in either language.
 *
 * Empty means the story no longer holds the line at all.
 */
export function voiceAskDigest(
  story: StoryDocument,
  place: VoicePlace,
): string {
  const line = lineAt(story, place);
  if (line === undefined) return "";
  const act = actAt(story, place.chapterId, place.actId);
  const voice = resolveVoice(story, line.characterId);
  return fnv1a64(
    canonicalJson({
      text: line.text.trim(),
      tone: (line.tone ?? "").trim(),
      characterId: line.characterId ?? null,
      act: act?.summary ?? "",
      model: voice.model,
      voice: voice.voice,
      rate: voice.rate ?? null,
      pitch: voice.pitch ?? null,
      instructions: voice.instructions ?? "",
      referenceAssetId: voice.referenceAssetId ?? null,
    }),
  );
}

/** The audio cards standing for one line, in the order the board holds them. */
export function linkedVoiceCards(
  canvas: CanvasDocument | null | undefined,
  storyId: string,
  target: StorySlotTarget,
): WorkflowNode[] {
  if (!canvas) return [];
  const key = targetKey(target);
  return canvas.nodes.filter(
    (node) =>
      node.kind === "audio" &&
      node.story?.storyId === storyId &&
      targetKey(node.story.target) === key,
  );
}

/**
 * What one confirmation would send.
 *
 * The mode decides which of the scope's lines are asked for; the planner then
 * decides which model each of them lands on and how the asks are cut into
 * batches. Nothing is sent, and nothing here is spent.
 */
export function planVoiceBatch(
  story: StoryDocument,
  scope: VoiceBatchScope,
  mode: VoiceBatchMode,
): VoicePreflight {
  const kept: VoicePlace[] = [];
  let skippedCurrent = 0;
  let skippedMissing = 0;
  for (const place of voiceScopePlaces(story, scope)) {
    const keyframe = keyframeAt(story, place);
    const line = lineAt(story, place);
    if (keyframe === undefined || line === undefined) continue;
    const take = voiceTakeOf(keyframe, line.id);
    const has = take !== undefined && currentTake(take.slot) !== undefined;
    if (mode === "missing") {
      if (has) {
        skippedCurrent += 1;
        continue;
      }
    } else if (mode === "changed") {
      if (!has) {
        skippedMissing += 1;
        continue;
      }
      if (voiceHoldsLine(keyframe, line)) {
        skippedCurrent += 1;
        continue;
      }
    }
    kept.push(place);
  }

  // One ask per act: the planner reads the act's shots in board order and
  // keeps the lines named here, so a scope reaching into one act twice cannot
  // ask for the same line twice.
  const byAct = new Map<
    string,
    { chapterId: string; actId: string; lineIds: string[] }
  >();
  for (const place of kept) {
    const key = `${place.chapterId}:${place.actId}`;
    const group = byAct.get(key) ?? {
      chapterId: place.chapterId,
      actId: place.actId,
      lineIds: [],
    };
    group.lineIds.push(place.lineId);
    byAct.set(key, group);
  }

  const waves: LineVoiceWave[] = [];
  for (const group of byAct.values()) {
    waves.push(
      ...planLineVoiceAsks(story, group.chapterId, group.actId, group.lineIds),
    );
  }

  const groups = new Map<string, VoiceModelGroup>();
  const plans: VoiceItemPlan[] = [];
  const fallbacks: VoiceFallback[] = [];
  for (const wave of waves) {
    const key = wave.model ?? "";
    const group = groups.get(key) ?? {
      model: wave.model,
      items: [],
      lines: 0,
      references: 0,
    };
    for (const item of wave.items) {
      const target = item.target;
      if (target.kind !== "lineVoice") continue;
      const place: VoicePlace = {
        chapterId: target.chapterId,
        actId: target.actId,
        keyframeId: target.keyframeId,
        lineId: target.lineId,
      };
      const line = lineAt(story, place);
      const references = (item.inputs ?? []).length;
      const keyframe = keyframeAt(story, place);
      const held =
        keyframe === undefined
          ? undefined
          : voiceTakeOf(keyframe, place.lineId);
      const plan: VoiceItemPlan = {
        itemId: item.id,
        place,
        model: wave.model,
        askDigest: voiceAskDigest(story, place),
        speaker: (line?.speaker ?? "").trim(),
        text: line?.text.trim() ?? "",
        references,
        read: { text: held?.text ?? "", voice: held?.voice ?? "" },
      };
      plans.push(plan);
      group.items.push(item);
      group.lines += 1;
      group.references += references;
      fallbacks.push(...fallbacksFor(story, place, item.id, plan));
    }
    groups.set(key, group);
  }

  return {
    scope,
    mode,
    waves,
    groups: [...groups.values()],
    plans,
    lines: plans.length,
    references: plans.reduce((sum, plan) => sum + plan.references, 0),
    skippedCurrent,
    skippedMissing,
    fallbacks,
  };
}

/** What the resolver had to fall back to for this line, if anything. */
function fallbacksFor(
  story: StoryDocument,
  place: VoicePlace,
  itemId: string,
  plan: VoiceItemPlan,
): VoiceFallback[] {
  const line = lineAt(story, place);
  if (line === undefined) return [];
  const named = voiceFor(story, line.characterId, { model: "" });
  const resolved = resolveVoice(story, line.characterId);
  const found: VoiceFallback[] = [];
  if (named.voice.trim() === "" && named.referenceAssetId === undefined) {
    found.push({
      itemId,
      speaker: plan.speaker,
      text: plan.text,
      kind: "voice",
      named: "",
      source: "default",
    });
  }
  const model = named.model.trim();
  if (model !== "" && model !== resolved.model) {
    found.push({
      itemId,
      speaker: plan.speaker,
      text: plan.text,
      kind: "model",
      named: model,
      source: resolved.model === "" ? "default" : "room",
    });
  }
  return found;
}

// ---------------------------------------------------------------------------
// What an answer is allowed to become
// ---------------------------------------------------------------------------

/** One line of a batch, as the dialog shows it. */
export interface VoiceLineView {
  itemId: string;
  jobId: string;
  speaker: string;
  text: string;
  status: "pending" | "succeeded" | "failed" | "cancelled";
  /** A recording that came home for words or a voice that have moved on. */
  stale: boolean;
  /** The whole of what was said about it, when anything was. */
  error?: string;
}

/** One batch the canvas has out, as the dialog shows it. */
export interface VoiceJobView {
  jobId: string;
  canvasId: string;
  storyId: string;
  model: string | null;
  lines: VoiceLineView[];
  settled: boolean;
  cancelling: boolean;
}

/** What one answer would write onto a linked card. */
export interface VoiceCardWrite {
  canvasId: string;
  nodeId: string;
  data: NodeData;
  run: RunStamp | null;
}

export interface VoiceSettlement {
  lines: VoiceLineView[];
  /** Story writes: only what takes a stale answer off the story's take. */
  commands: DocumentCommand[];
  /** Card writes, in the order the cards are held. */
  cardWrites: VoiceCardWrite[];
  /** Pieces whose answers belong to the room's own apply path. */
  unapplied: StoryJobItem[];
}

export interface VoiceSettleInput {
  story: StoryDocument;
  canvas: CanvasDocument | null;
  record: StoryJobRecord;
  plans: Map<string, VoiceItemPlan>;
  now?: string;
}

/** The place in the story a piece names, in the commands' own words. */
function slotTargetOf(item: StoryJobItem): StorySlotTarget | undefined {
  const target = item.target;
  return target.kind === "lineVoice" ? { ...target } : undefined;
}

/** The whole of what a piece said about itself, with nothing left out. */
function wholeFailure(item: StoryJobItem): string | undefined {
  const parts = [
    failureText(item) ?? "",
    item.error ?? "",
    item.errorCode ?? "",
    item.errorDetails === undefined
      ? ""
      : JSON.stringify(item.errorDetails, null, 2),
  ].filter((part, at, all) => part !== "" && all.indexOf(part) === at);
  return parts.length === 0 ? undefined : parts.join("\n");
}

/** The id the runner gives the slot at this place of a card's list. */
function slotId(index: number): string {
  return index === 0 ? "result" : `result-${index + 1}`;
}

/**
 * What takes a stale answer off the story's take.
 *
 * The server never files one, but the story room's own reader knows nothing of
 * that and would write it as the newest take; this puts the slot back the way
 * the story had it — the same takes, and what the line was recorded as before
 * this batch — so a recording made from words the line no longer has never
 * becomes the story's current take.
 */
function staleSlotCommands(
  story: StoryDocument,
  target: StorySlotTarget,
  assetId: string,
  read: { text: string; voice: string },
): DocumentCommand[] {
  const held = slotAt(story, target);
  if (held === undefined) return [];
  const takes = held.takes.filter((take) => !take.assetIds.includes(assetId));
  if (takes.length === held.takes.length) return [];
  return [
    {
      type: "setStorySlot",
      storyId: story.id,
      target,
      slot: { ...held, takes },
      read,
    },
  ];
}

/**
 * What one answer writes onto the cards linked to its line.
 *
 * A current answer takes the card over the way a run's own answer does: the
 * earlier results stay listed and demoted, the new one is primary, the card
 * shows it, and the stamp says which input made it. A stale one joins the list
 * as a candidate and leaves the stamp, the primary result and the file the
 * card shows exactly where they were — a card must never claim an input made a
 * recording it did not make.
 */
function cardWritesFor(
  canvas: CanvasDocument,
  record: StoryJobRecord,
  target: StorySlotTarget,
  assetId: string,
  digest: string,
  current: boolean,
  at: string,
): VoiceCardWrite[] {
  const writes: VoiceCardWrite[] = [];
  for (const node of linkedVoiceCards(canvas, record.storyId, target)) {
    const data = { ...(node.data as Record<string, unknown>) } as NodeData & {
      assetId?: string;
      resultSlots?: ResultSlot[];
    };
    const held = (data.resultSlots ?? []).filter(
      (slot) => slot.assetId !== assetId,
    );
    const answer: ResultSlot = {
      id: "",
      status: "succeeded",
      assetId,
      isPrimary: current,
      runId: record.id,
      digest,
    };
    const slots = current
      ? [...held.map((slot) => ({ ...slot, isPrimary: false })), answer]
      : [...held, answer];
    while (slots.length > MAX_RESULT_SLOTS) {
      const drop = slots.findIndex((slot) => !slot.isPrimary);
      slots.splice(drop < 0 ? 0 : drop, 1);
    }
    data.resultSlots = slots.map((slot, index) => ({
      ...slot,
      id: slotId(index),
    }));
    if (current) data.assetId = assetId;
    writes.push({
      canvasId: canvas.id,
      nodeId: node.id,
      data,
      run: current ? { digest, at } : (node.run ?? null),
    });
  }
  return writes;
}

/** Whether this piece's answer was made from a reading that has moved on. */
function answerIsStale(
  story: StoryDocument,
  item: StoryJobItem,
  plan: VoiceItemPlan,
): boolean {
  const piece = guarded(item);
  // The guard read the line when the piece started and again when its answer
  // came home; where it ran, its word is the whole of it.
  if (piece.inputDigest !== undefined) return piece.stale === true;
  const ask = voiceAskDigest(story, plan.place);
  return ask === "" || ask !== plan.askDigest;
}

/**
 * What a settled batch may write, read from the document as it stands.
 *
 * Pure, so what an answer is allowed to become is decided in one place: a
 * failure writes nothing and never stops the lines beside it, an answer the
 * server filed is left alone, one it could not file is left to the room's own
 * apply path, and a stale one is taken off the story's take and joined to its
 * card as a candidate.
 */
export function planVoiceSettlement({
  story,
  canvas,
  record,
  plans,
  now = nowIso(),
}: VoiceSettleInput): VoiceSettlement {
  const lines: VoiceLineView[] = [];
  const commands: DocumentCommand[] = [];
  const cardWrites: VoiceCardWrite[] = [];
  const unapplied: StoryJobItem[] = [];
  for (const item of record.items) {
    const plan = plans.get(item.id);
    const piece = guarded(item);
    const view: VoiceLineView = {
      itemId: item.id,
      jobId: record.id,
      speaker: plan?.speaker ?? "",
      text: plan?.text ?? item.prompt,
      status:
        item.status === "succeeded"
          ? "succeeded"
          : item.status === "failed"
            ? "failed"
            : item.status === "cancelled"
              ? "cancelled"
              : "pending",
      stale: false,
    };
    if (item.status === "failed") {
      const error = wholeFailure(item);
      if (error !== undefined) view.error = error;
    }
    if (item.status === "succeeded" && piece.applyError !== undefined) {
      view.error = piece.applyError;
    }
    lines.push(view);
    if (item.status !== "succeeded" || plan === undefined) continue;
    const target = slotTargetOf(item);
    const assetId = item.assetIds?.[0];
    if (target === undefined || assetId === undefined) continue;

    const stale = answerIsStale(story, item, plan);
    view.stale = stale;
    if (stale) {
      commands.push(...staleSlotCommands(story, target, assetId, plan.read));
    } else if (piece.applied !== true && piece.applyError === undefined) {
      // Nothing has filed it: the room's own apply path is what writes a take.
      unapplied.push(item);
    }

    if (canvas === null) continue;
    cardWrites.push(
      ...cardWritesFor(
        canvas,
        record,
        target,
        assetId,
        piece.inputDigest ?? plan.askDigest,
        !stale,
        now,
      ),
    );
  }
  return { lines, commands, cardWrites, unapplied };
}

/** The lines of a batch as they stand, before anything has been decided. */
export function voiceLineViews(
  record: StoryJobRecord,
  plans: Map<string, VoiceItemPlan>,
): VoiceLineView[] {
  return record.items.map((item) => {
    const plan = plans.get(item.id);
    const piece = guarded(item);
    const view: VoiceLineView = {
      itemId: item.id,
      jobId: record.id,
      speaker: plan?.speaker ?? "",
      text: plan?.text ?? item.prompt,
      status:
        item.status === "succeeded"
          ? "succeeded"
          : item.status === "failed"
            ? "failed"
            : item.status === "cancelled"
              ? "cancelled"
              : "pending",
      stale: piece.stale === true,
    };
    if (item.status === "failed") {
      const error = wholeFailure(item);
      if (error !== undefined) view.error = error;
    }
    if (item.status === "succeeded" && piece.applyError !== undefined) {
      view.error = piece.applyError;
    }
    return view;
  });
}

// ---------------------------------------------------------------------------
// Starting, watching and stopping
// ---------------------------------------------------------------------------

/** What the canvas is asking about right now. */
export interface VoiceBatchAsk {
  canvasId: string;
  storyId: string;
  scope: VoiceBatchScope;
  mode: VoiceBatchMode;
}

interface VoiceBatchState {
  ask: VoiceBatchAsk | null;
  starting: boolean;
  /** The whole of what the server said when it refused; null when it did not. */
  refusal: string | null;
  jobs: Record<string, VoiceJobView>;
  open: (ask: VoiceBatchAsk) => void;
  close: () => void;
  setMode: (mode: VoiceBatchMode) => void;
  setStarting: (starting: boolean) => void;
  setRefusal: (refusal: string | null) => void;
  noteJob: (view: VoiceJobView) => void;
  noteCancelling: (jobId: string, cancelling: boolean) => void;
}

/** What the canvas has asked for and what has come back, kept per window. */
export const useVoiceBatchStore = create<VoiceBatchState>()((set, get) => ({
  ask: null,
  starting: false,
  refusal: null,
  jobs: {},

  open(ask) {
    set({ ask, refusal: null, starting: false });
  },

  close() {
    set({ ask: null });
  },

  setMode(mode) {
    const ask = get().ask;
    if (ask === null) return;
    set({ ask: { ...ask, mode }, refusal: null });
  },

  setStarting(starting) {
    set({ starting });
  },

  setRefusal(refusal) {
    set({ refusal });
  },

  noteJob(view) {
    set((state) => ({ jobs: { ...state.jobs, [view.jobId]: view } }));
  },

  noteCancelling(jobId, cancelling) {
    set((state) => {
      const held = state.jobs[jobId];
      if (held === undefined) return state;
      return { jobs: { ...state.jobs, [jobId]: { ...held, cancelling } } };
    });
  },
}));

/** What one batch's pieces were planned from, by the id of the record. */
const plansByJob = new Map<string, Map<string, VoiceItemPlan>>();

function settled(status: StoryJobRecord["status"]): boolean {
  return status !== "queued" && status !== "running";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function liveStory(storyId: string): StoryDocument | undefined {
  return useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === storyId);
}

function liveCanvas(canvasId: string): CanvasDocument | null {
  return (
    useProjectStore
      .getState()
      .moka?.canvas.find((held) => held.id === canvasId) ?? null
  );
}

/** The whole of what the server said when it refused, code included. */
function refusalText(error: unknown): string {
  const code = error instanceof ApiError ? error.code : "";
  return [failureDetail(error), code]
    .filter((part, at, all) => part !== "" && all.indexOf(part) === at)
    .join("\n");
}

function saveTroubleText(): string {
  const trouble = saveTrouble();
  return [trouble.message, trouble.detail].filter(Boolean).join("\n");
}

/** The card writes the server alone may make, and what it answered. */
async function commitCardWrites(
  writes: VoiceCardWrite[],
): Promise<string | null> {
  if (writes.length === 0) return null;
  await useProjectStore.getState().flush();
  const project = useProjectStore.getState();
  if (project.moka === null) return i18n.t("editor:stores.noProjectOpen");
  if (project.pending.length > 0) return saveTroubleText();
  // The result committer is the runner's own write: a general node patch
  // cannot reach a card's run stamp, so these go to the server as they are and
  // the document is read back with the stamps on it.
  const commands = writes.map((write) => ({
    type: "commitNodeResult",
    canvasId: write.canvasId,
    nodeId: write.nodeId,
    data: write.data,
    run: write.run,
  }));
  try {
    await projectsApi.applyCommands(
      project.moka.metadata.revision,
      commands as unknown as DocumentCommand[],
    );
    return null;
  } catch (error) {
    return failureDetail(error);
  }
}

/**
 * Says what one settled batch did, and writes what it may still write.
 *
 * The server has filed what it could by now, so nothing here makes a current
 * take. What it does is take an answer whose reading moved on off the story's
 * take if the room's own reader wrote it there, and stamp the cards linked to
 * the lines that answered.
 */
async function settleVoiceJob(
  canvasId: string,
  storyId: string,
  record: StoryJobRecord,
  plans: Map<string, VoiceItemPlan>,
): Promise<void> {
  const story = liveStory(storyId);
  const canvas = liveCanvas(canvasId);
  if (story === undefined) return;
  const settlement = planVoiceSettlement({ story, canvas, record, plans });
  if (settlement.unapplied.length > 0) {
    applyJobResults({ ...record, items: settlement.unapplied });
  }
  if (settlement.commands.length > 0) {
    execute(
      i18n.t("editor:voice.history.staleCandidate"),
      settlement.commands,
      record.id,
    );
  }
  const refused = await commitCardWrites(settlement.cardWrites);
  if (refused !== null) {
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:voice.cardFailed"),
        undefined,
        refused,
      );
  }
  // What the server filed and what it stamped are on the document this window
  // is not holding yet.
  await useProjectStore.getState().reload();
  useVoiceBatchStore.getState().noteJob({
    jobId: record.id,
    canvasId,
    storyId,
    model: record.model,
    lines: settlement.lines,
    settled: true,
    cancelling: false,
  });
}

/**
 * Follows one batch at the pace the canvas watches story jobs.
 *
 * The record is marked read the moment it settles, so the story room's own
 * reader leaves it alone — it knows nothing of a line that moved under its
 * answer and would file the recording over the story's take — and only then is
 * what the answer may still become decided here.
 */
async function watchVoiceJob(
  canvasId: string,
  storyId: string,
  jobId: string,
): Promise<void> {
  const plans = plansByJob.get(jobId) ?? new Map<string, VoiceItemPlan>();
  for (let look = 0; look < WATCH_LOOKS; look += 1) {
    let record: StoryJobRecord;
    try {
      record = await storyApi.get(jobId);
    } catch (problem) {
      useAppStore
        .getState()
        .pushToast(
          "error",
          i18n.t("editor:voice.lookFailed"),
          undefined,
          failureDetail(problem),
        );
      await sleep(POLL_MS);
      continue;
    }
    const held = useVoiceBatchStore.getState().jobs[jobId];
    useVoiceBatchStore.getState().noteJob({
      jobId,
      canvasId,
      storyId,
      model: record.model,
      lines: voiceLineViews(record, plans),
      settled: settled(record.status),
      cancelling: held?.cancelling ?? false,
    });
    if (!settled(record.status)) {
      await sleep(POLL_MS);
      continue;
    }
    try {
      record = await storyApi.readIn(jobId);
    } catch {
      // A mark that did not land leaves the record to the room's own reader,
      // which is exactly what the correction in `settleVoiceJob` is for.
    }
    await settleVoiceJob(canvasId, storyId, record, plans);
    plansByJob.delete(jobId);
    return;
  }
}

/** What starting a batch did, for the dialog that asked. */
export type VoiceStartOutcome =
  { started: string[] } | { nothing: true } | { refused: string };

/**
 * Starts the batch one confirmation stands for.
 *
 * Nothing is asked of a model before this is called, and a refusal starts
 * nothing at all: the server's whole reason — its own words, its code and the
 * values it answered with — is handed back for the dialog to say.
 */
export async function startVoiceBatch(
  canvasId: string,
  storyId: string,
  preflight: VoicePreflight,
): Promise<VoiceStartOutcome> {
  const store = useVoiceBatchStore.getState();
  if (preflight.waves.length === 0) return { nothing: true };
  store.setStarting(true);
  store.setRefusal(null);
  try {
    // The server reads the document it holds, so what the reader has typed
    // goes out first: a line edited a moment ago is not there to be read.
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) {
      const refusal = saveTroubleText();
      store.setRefusal(refusal);
      return { refused: refusal };
    }
    const byItem = new Map(preflight.plans.map((plan) => [plan.itemId, plan]));
    const started: string[] = [];
    for (const wave of preflight.waves) {
      if (wave.items.length === 0) continue;
      let record: StoryJobRecord;
      try {
        record = await storyApi.start(
          storyId,
          LINE_VOICE_JOB_KIND,
          wave.items,
          wave.model,
          storyParallel(),
        );
      } catch (problem) {
        const refusal = refusalText(problem);
        store.setRefusal(refusal);
        return { refused: refusal };
      }
      const plans = new Map<string, VoiceItemPlan>();
      for (const item of record.items) {
        const plan = byItem.get(item.id);
        if (plan !== undefined) plans.set(item.id, plan);
      }
      plansByJob.set(record.id, plans);
      started.push(record.id);
      void watchVoiceJob(canvasId, storyId, record.id);
    }
    return { started };
  } finally {
    store.setStarting(false);
  }
}

/**
 * Asks one batch to stop, through the story room's own cancel.
 *
 * A piece already answered stays in the story and on its card: stopping a batch
 * is not taking back what it made.
 */
export async function cancelVoiceBatch(jobId: string): Promise<void> {
  useVoiceBatchStore.getState().noteCancelling(jobId, true);
  try {
    await storyApi.cancel(jobId);
  } catch (problem) {
    useVoiceBatchStore.getState().noteCancelling(jobId, false);
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:voice.cancelFailed"),
        undefined,
        failureDetail(problem),
      );
  }
}
