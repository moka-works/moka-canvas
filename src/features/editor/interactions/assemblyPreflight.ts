/**
 * What an assembly would lay down, read before anything is laid down.
 *
 * `planAssembly` is the one place the picture and the sound of a cut are
 * decided, so nothing here decides either: this reads that plan, says what it
 * would carry, and names everything it will not carry. The second half is the
 * whole point of the exercise — a production card holding a result the story is
 * not using, and every draft card, is listed here so that nobody finds one in
 * the finished film and wonders how it got there.
 *
 * A preflight is a reading of the document as it stands. It asks no model for
 * anything, it writes nothing, and it is the same answer in a test, in the
 * dialog and in the commands an assembly finally writes.
 *
 * What stops an assembly is deliberately narrow: nothing to lay down, or a
 * file a take is made of that the project no longer holds. A line nobody has
 * read yet, a reading that outruns its shot and a candidate that never reached
 * the story are all worth saying — and none of them is a reason to throw away
 * the work that is finished.
 */

import {
  chapterCut,
  currentTake,
  effectiveStoryLink,
  findResource,
  targetKey,
  voiceTakeOf,
  type AssetId,
  type CanvasDocument,
  type MokaFile,
  type NodeId,
  type StoryDocument,
  type StorySlotTarget,
  type TimelineClip,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import {
  assemblyCommands,
  planAssembly,
  shotWindows,
  soundCues,
  type AssemblyPlan,
} from "../../story/assembly";
import { planDubbing, spokenLines, type DubPlan } from "../../story/dubbing";
import { nodePending } from "../archive";
import { nodeHasResult } from "../runFreshness";
import { storyAdoptionView } from "./storyAdoption";

/** What kind of thing is being said about the cut. */
export type AssemblyIssueKind =
  | "nothingToAssemble"
  | "noVideo"
  | "assetMissing"
  | "noDuration"
  | "lineMissing"
  | "lineOverrun"
  | "lineUnmeasured";

/** One thing about an episode that a reader should know before assembling. */
export interface AssemblyIssue {
  kind: AssemblyIssueKind;
  /** Where in the telling it is, in the reader's words. */
  place: string;
  chapterId: string;
  actId?: string;
  keyframeId?: string;
  lineId?: string;
  /** What is wrong, in words: the real reason, never only "failed". */
  reason: string;
  /** How far past its window a reading runs, when it does. */
  overMs?: number;
}

/** One production result, or draft, that this cut will not carry. */
export interface UnarchivedResult {
  nodeId: NodeId;
  label: string;
  reason: string;
}

/** Everything a reader is shown before an episode is assembled. */
export interface AssemblyPreflight {
  units: number;
  seconds: number;
  missingMedia: AssemblyIssue[];
  voiceWarnings: AssemblyIssue[];
  unarchivedCanvasResults: UnarchivedResult[];
  usedTakes: Array<{ target: StorySlotTarget; assetIds: AssetId[] }>;
  canAssemble: boolean;
  blockers: AssemblyIssue[];
}

/** What the rows of the cut would carry, counted from the same plan. */
export interface AssemblyTracks {
  pictures: number;
  voices: number;
  music: number;
  /** The lines a caption track would be written from. */
  lines: number;
}

/** What the timeline this episode owns already holds, and whose it is. */
export interface StoryCutState {
  /** The timeline, when the project still holds it. */
  timelineId: string | null;
  /** Clips on it that no assembly of this episode laid down. */
  handClips: number;
  /**
   * Clips this episode's assembly laid down that no longer stand the way an
   * assembly writes them — what a reader trimmed or moved there by hand.
   */
  trimmedClips: number;
}

/** One reading of an episode, for the dialog that asks about it. */
export interface AssemblyReading {
  preflight: AssemblyPreflight;
  tracks: AssemblyTracks;
  cut: StoryCutState;
}

/** What a clip is, apart from the identity and the stamps a write gives it. */
function clipShape(clip: TimelineClip): string {
  return [
    clip.kind,
    clip.trackId,
    clip.assetId ?? "",
    clip.startMs,
    clip.durationMs,
    clip.inPointMs,
    clip.outPointMs,
    clip.speed,
    clip.volume,
    clip.muted ? "muted" : "live",
    clip.text?.content ?? "",
  ].join("|");
}

/** Where an act of an episode is, in the reader's words. */
function actPlace(story: StoryDocument, chapterId: string, actId: string) {
  const chapterAt = story.chapters.findIndex((held) => held.id === chapterId);
  const actAt = (story.chapters[chapterAt]?.acts ?? []).findIndex(
    (held) => held.id === actId,
  );
  return i18n.t("story:edit.place", {
    chapter: chapterAt + 1,
    act: actAt + 1,
  });
}

/** Every card on the board whose result this cut will not carry, and why. */
function unarchivedResults(
  moka: MokaFile,
  canvas: CanvasDocument,
): UnarchivedResult[] {
  const rows: UnarchivedResult[] = [];
  for (const node of canvas.nodes) {
    if (
      node.kind !== "image" &&
      node.kind !== "audio" &&
      node.kind !== "video"
    ) {
      continue;
    }
    const link = effectiveStoryLink(moka, node.story);
    if (link === undefined) continue;
    // A card with nothing on it is not a result anybody could find in a film.
    if (!nodeHasResult(node)) continue;
    if (link.mode === "draft") {
      rows.push({
        nodeId: node.id,
        label: node.title,
        reason:
          link.invalidReason === undefined
            ? i18n.t("editor:assemble.unarchived.draft")
            : i18n.t("editor:assemble.unarchived.targetGone"),
      });
      continue;
    }
    const pending = nodePending(moka, node);
    if (pending !== null) {
      rows.push({
        nodeId: node.id,
        label: node.title,
        reason: i18n.t("editor:assemble.unarchived.pending", {
          count: pending.count,
        }),
      });
      continue;
    }
    const view = storyAdoptionView(moka, canvas, [node.id]);
    // The story is using exactly what this card shows: nothing to say.
    if (view?.status === "current") continue;
    rows.push({
      nodeId: node.id,
      label: node.title,
      reason: i18n.t(
        view?.status === "history"
          ? "editor:assemble.unarchived.anotherTake"
          : "editor:assemble.unarchived.notInStory",
      ),
    });
  }
  return rows;
}

/** The take each place of the episode is using, as the plan lays it down. */
function usedTakesOf(
  story: StoryDocument,
  chapterId: string,
  plan: AssemblyPlan,
  dubbing: DubPlan,
  cues: ReturnType<typeof soundCues>,
): Array<{ target: StorySlotTarget; assetIds: AssetId[] }> {
  const chapterOfAct = new Map<string, string>();
  for (const chapter of story.chapters) {
    for (const act of chapter.acts) chapterOfAct.set(act.id, chapter.id);
  }
  const held = new Map<
    string,
    { target: StorySlotTarget; assetIds: AssetId[] }
  >();
  const note = (target: StorySlotTarget, assetIds: AssetId[]) => {
    const key = targetKey(target);
    const row = held.get(key);
    if (row === undefined) {
      held.set(key, { target, assetIds: [...assetIds] });
      return;
    }
    for (const assetId of assetIds) {
      if (!row.assetIds.includes(assetId)) row.assetIds.push(assetId);
    }
  };

  for (const unit of plan.units) {
    const at = chapterOfAct.get(unit.actId) ?? chapterId;
    note(
      unit.keyframeId === undefined
        ? { kind: "actVideo", chapterId: at, actId: unit.actId }
        : {
            kind: "keyframeVideo",
            chapterId: at,
            actId: unit.actId,
            keyframeId: unit.keyframeId,
          },
      [unit.assetId],
    );
  }
  for (const cue of dubbing.cues) {
    note(
      {
        kind: "lineVoice",
        chapterId: cue.chapterId,
        actId: cue.actId,
        keyframeId: cue.keyframeId,
        lineId: cue.lineId,
      },
      [cue.assetId],
    );
  }
  for (const cue of cues) {
    note(
      {
        kind: cue.kind === "voice" ? "actVoice" : "actMusic",
        chapterId: chapterOfAct.get(cue.actId) ?? chapterId,
        actId: cue.actId,
      },
      cue.take.assetIds,
    );
  }
  return [...held.values()];
}

/**
 * Everything one episode's assembly would do, and everything it would not.
 *
 * `withSubtitles` decides only what a caption track would be written from and
 * what the episode's own cut is compared against; the picture and the sound
 * are the same either way.
 */
export function readAssembly(
  story: StoryDocument,
  moka: MokaFile,
  chapterId: string,
  options: { canvas?: CanvasDocument; withSubtitles: boolean },
): AssemblyReading {
  const plan = planAssembly(story, moka, chapterId);
  const measure = (assetId: AssetId) =>
    findResource(moka, assetId)?.probe?.durationMs;
  const dubbing = planDubbing(story, plan.units, measure);
  const cues = soundCues(story, plan);
  const usedTakes = usedTakesOf(story, chapterId, plan, dubbing, cues);

  const missingMedia: AssemblyIssue[] = [];
  const voiceWarnings: AssemblyIssue[] = [];
  const blockers: AssemblyIssue[] = [];
  // One thing is said once in each list it belongs to: an absence of material
  // is both something to know and something that stops the assembly.
  const said = new Map<AssemblyIssue[], Set<string>>();
  const say = (issue: AssemblyIssue, into: AssemblyIssue[]) => {
    let seen = said.get(into);
    if (seen === undefined) {
      seen = new Set();
      said.set(into, seen);
    }
    const key = [
      issue.kind,
      issue.actId ?? "",
      issue.keyframeId ?? "",
      issue.lineId ?? "",
    ].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    into.push(issue);
  };

  for (const warning of plan.warnings) {
    const where = {
      chapterId: warning.chapterId,
      actId: warning.actId,
      ...(warning.keyframeId === undefined
        ? {}
        : { keyframeId: warning.keyframeId }),
      place: warning.place,
    };
    if (warning.kind === "assetMissing") {
      // A take whose file has gone cannot be laid down at all: the film would
      // be missing material the telling says it has.
      const issue: AssemblyIssue = {
        ...where,
        kind: "assetMissing",
        reason: i18n.t("editor:assemble.issue.assetMissing"),
      };
      say(issue, missingMedia);
      say(issue, blockers);
      continue;
    }
    say(
      {
        ...where,
        kind: warning.kind === "noVideo" ? "noVideo" : "noDuration",
        reason: i18n.t(
          warning.kind === "noVideo"
            ? "editor:assemble.issue.noVideo"
            : "editor:assemble.issue.noDuration",
        ),
      },
      missingMedia,
    );
  }

  // Sound the telling holds a take for, whose file the project no longer has.
  // The picture's own absences are already said by the plan; these are the
  // readings and the score.
  const goneSound = new Set<string>();
  for (const used of usedTakes) {
    const target = used.target;
    // Only sound is asked about here: the picture's own absences are already
    // said by the plan, and a place on a character has no row on a cut.
    if (!("actId" in target)) continue;
    if (target.kind === "actVideo" || target.kind === "keyframeVideo") continue;
    if (
      used.assetIds.every(
        (assetId) => findResource(moka, assetId) !== undefined,
      )
    ) {
      continue;
    }
    const where = {
      chapterId: target.chapterId,
      actId: target.actId,
      ...("keyframeId" in target ? { keyframeId: target.keyframeId } : {}),
      ...("lineId" in target ? { lineId: target.lineId } : {}),
      place: actPlace(story, target.chapterId, target.actId),
    };
    if (target.kind === "lineVoice") goneSound.add(target.lineId);
    const issue: AssemblyIssue = {
      ...where,
      kind: "assetMissing",
      reason: i18n.t("editor:assemble.issue.soundAssetMissing"),
    };
    say(issue, missingMedia);
    say(issue, blockers);
  }

  for (const warning of dubbing.warnings) {
    // A reading whose file has gone is said as what it is above; calling it
    // unmeasured as well would name the wrong trouble.
    if (warning.kind === "lineUnmeasured" && goneSound.has(warning.lineId))
      continue;
    say(
      {
        kind: warning.kind === "lineOverrun" ? "lineOverrun" : "lineUnmeasured",
        chapterId: warning.chapterId,
        actId: warning.actId,
        keyframeId: warning.keyframeId,
        lineId: warning.lineId,
        place: warning.place,
        ...(warning.overMs === undefined ? {} : { overMs: warning.overMs }),
        reason: i18n.t(
          warning.kind === "lineOverrun"
            ? "editor:assemble.issue.lineOverrun"
            : "editor:assemble.issue.lineUnmeasured",
          { over: ((warning.overMs ?? 0) / 1000).toFixed(1) },
        ),
      },
      voiceWarnings,
    );
  }

  // The lines that would be heard, and the ones nobody has read yet.
  let lines = 0;
  const chapter = story.chapters.find((held) => held.id === chapterId);
  for (const act of chapter?.acts ?? []) {
    const windows = shotWindows(story, act, plan.units);
    for (const keyframe of act.keyframes) {
      // Words with no picture under them are not laid down, so they are not
      // asked for here either.
      if (!windows.has(keyframe.id)) continue;
      for (const line of spokenLines(keyframe)) {
        lines += 1;
        const held = voiceTakeOf(keyframe, line.id);
        if (held !== undefined && currentTake(held.slot) !== undefined)
          continue;
        say(
          {
            kind: "lineMissing",
            chapterId,
            actId: act.id,
            keyframeId: keyframe.id,
            lineId: line.id,
            place: actPlace(story, chapterId, act.id),
            reason: i18n.t("editor:assemble.issue.lineMissing", {
              line: line.text.trim(),
            }),
          },
          voiceWarnings,
        );
      }
    }
  }

  if (plan.units.length === 0) {
    blockers.push({
      kind: "nothingToAssemble",
      chapterId,
      place: i18n.t("editor:assemble.place.chapter", {
        chapter: story.chapters.findIndex((held) => held.id === chapterId) + 1,
      }),
      reason: i18n.t("editor:assemble.issue.nothingToAssemble"),
    });
  }

  return {
    preflight: {
      units: plan.units.length,
      seconds: Number((plan.totalPlannedMs / 1000).toFixed(1)),
      missingMedia,
      voiceWarnings,
      unarchivedCanvasResults:
        options.canvas === undefined
          ? []
          : unarchivedResults(moka, options.canvas),
      usedTakes,
      canAssemble: blockers.length === 0,
      blockers,
    },
    tracks: {
      pictures: plan.units.length,
      voices: dubbing.cues.length,
      music: cues.filter((cue) => cue.kind === "music").length,
      lines,
    },
    cut: storyCutState(story, moka, chapterId, options.withSubtitles, plan),
  };
}

/**
 * What an assembly of one episode would do, as the dialog is told it.
 *
 * The shape is the contract: what would be laid down, what is missing, what is
 * only worth knowing, what the story is using, what it is not using, and
 * whether any of that stops the assembly.
 */
export function buildAssemblyPreflight(
  story: StoryDocument,
  moka: MokaFile,
  chapterId: string,
  canvas?: CanvasDocument,
): AssemblyPreflight {
  return readAssembly(story, moka, chapterId, {
    ...(canvas === undefined ? {} : { canvas }),
    withSubtitles: true,
  }).preflight;
}

/**
 * What the timeline this episode owns already holds.
 *
 * A re-assembly takes back only the clips its own assembly laid down, so a
 * clip somebody put there by hand is kept, and saying so is worth it. What it
 * cannot keep is a clip of its own that has since been trimmed or moved: the
 * assembly writes that place again from the telling. That is counted here by
 * reading what an assembly would write now against what stands there.
 */
function storyCutState(
  story: StoryDocument,
  moka: MokaFile,
  chapterId: string,
  withSubtitles: boolean,
  plan: AssemblyPlan,
): StoryCutState {
  const cut = chapterCut(story, chapterId);
  const timeline =
    cut === undefined
      ? undefined
      : (moka.timelines ?? []).find((held) => held.id === cut.timelineId);
  if (cut === undefined || timeline === undefined) {
    return { timelineId: null, handClips: 0, trimmedClips: 0 };
  }
  const mine = new Set(cut.clipByAct.map((entry) => entry.clipId));
  const standing = timeline.clips.filter((clip) => mine.has(clip.id));
  const handClips = timeline.clips.length - standing.length;
  // Nothing would be written, so nothing of the reader's could be replaced by
  // it — and the assembly is refused anyway.
  if (plan.units.length === 0) {
    return { timelineId: timeline.id, handClips, trimmedClips: 0 };
  }
  let written: TimelineClip[] = [];
  try {
    const { commands } = assemblyCommands(story, moka, plan, {
      withSubtitles,
      cut,
      timelineName: i18n.t("story:edit.timelineName", {
        name: story.name,
        chapter: story.chapters.findIndex((held) => held.id === chapterId) + 1,
      }),
    });
    for (const command of commands) {
      if (command.type === "addClips") written = [...written, ...command.clips];
      else if (command.type === "addTimeline")
        written = [...written, ...command.timeline.clips];
    }
  } catch {
    // A plan that cannot be written is the assembly's own refusal to say.
    return { timelineId: timeline.id, handClips, trimmedClips: 0 };
  }
  const shapes = new Set(written.map(clipShape));
  return {
    timelineId: timeline.id,
    handClips,
    trimmedClips: standing.filter((clip) => !shapes.has(clipShape(clip)))
      .length,
  };
}
