/**
 * Whether a board's answer is a board the story can keep.
 *
 * Reading a board is deliberately forgiving — a framing nobody offered is read
 * as a medium shot rather than losing the shot — but an act with no shots, a
 * line for someone who is not in the cast, or a shot whose length no clip can
 * hold are not forgiving readings. They are answers that would put a board in
 * the story that the story cannot use, so they are asked about again with these
 * differences in hand instead of being written down.
 */

import {
  MAX_ACTS_PER_CHAPTER,
  MAX_DIALOGUE_LINE_LENGTH,
  MAX_DIALOGUE_LINES_PER_KEYFRAME,
  MAX_KEYFRAMES_PER_ACT,
  MAX_KEYFRAME_MS,
  MAX_VIDEO_SECONDS,
  MIN_KEYFRAME_MS,
} from "../../../shared/domain/constants";
import {
  chapterActPlan,
  storyMentions,
  type ActDraft,
  type KeyframeDraft,
} from "../../../shared/domain/story";
import type {
  StoryChapter,
  StoryDocument,
  StoryElement,
} from "../../../shared/domain/types";
import { i18n } from "../../../shared/i18n";
import { videoCeiling } from "./plan";

const diag = (key: string, params?: Record<string, unknown>) =>
  i18n.t(`story:diag.board.${key}`, params);

/** What a board's answer said, as the reading of it came out. */
export interface BoardAnswer {
  drafts?: ActDraft[];
  warnings: string[];
  /** The answer as it was read, before the board was fitted to the story. */
  raw?: unknown;
  /** Why it could not be read, when it could not. */
  error?: string;
}

/** What is wrong with a board, split by whether it may be written. */
export interface BoardCheck {
  errors: string[];
  warnings: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawActs(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw;
  if (!isObject(raw)) return undefined;
  return Array.isArray(raw.acts) ? raw.acts : undefined;
}

function rawShotCount(raw: unknown): number {
  return (rawActs(raw) ?? []).reduce<number>((sum, act) => {
    if (!isObject(act) || !Array.isArray(act.keyframes)) return sum;
    return sum + act.keyframes.length;
  }, 0);
}

/** The shot sizes that may leave their place out of the frame's words. */
function mayLeavePlace(shot: KeyframeDraft): boolean {
  return shot.shotSize === "close" || shot.shotSize === "extremeClose";
}

function elementName(
  elements: StoryElement[],
  id: string | undefined,
): string | undefined {
  if (id === undefined) return undefined;
  return elements.find((element) => element.id === id)?.name;
}

/**
 * The differences between a board's answer and a board the story can keep.
 *
 * Errors are the things that make the answer unusable — a lost act, an actor
 * the story does not hold, a line that cannot be cut. Warnings are things the
 * story can keep and a reader should be told: a place not named in a frame's
 * words, a name nothing can draw, a movement written with the app's own marks.
 */
export function checkBoard(
  story: StoryDocument,
  chapter: StoryChapter,
  answer: BoardAnswer,
): BoardCheck {
  const errors: string[] = [];
  const warnings: string[] = [...answer.warnings];

  if (answer.error !== undefined) {
    errors.push(diag("couldNotRead", { reason: answer.error }));
    return { errors, warnings };
  }

  const drafts = answer.drafts ?? [];
  if (drafts.length === 0) {
    errors.push(diag("noActs"));
    return { errors, warnings };
  }
  if (drafts.length > MAX_ACTS_PER_CHAPTER) {
    errors.push(
      diag("tooManyActs", {
        acts: drafts.length,
        max: MAX_ACTS_PER_CHAPTER,
      }),
    );
  }

  const rawRead = rawActs(answer.raw);
  if (rawRead !== undefined && rawRead.length > drafts.length) {
    errors.push(
      diag("wroteActs", { written: rawRead.length, read: drafts.length }),
    );
  }
  const shotsWritten = rawShotCount(answer.raw);
  const shotsRead = drafts.reduce((sum, act) => sum + act.keyframes.length, 0);
  if (shotsWritten > shotsRead) {
    errors.push(diag("wroteShots", { written: shotsWritten, read: shotsRead }));
  }

  // A chapter planned before its board is boarded as the acts it planned: the
  // answer must name them by id, in their order, and not invent or drop one.
  const planned = chapterActPlan(chapter) ?? [];
  if (planned.length > 0) {
    if (drafts.length !== planned.length) {
      errors.push(
        diag("plannedActs", {
          planned: planned.length,
          boarded: drafts.length,
        }),
      );
    }
    drafts.forEach((draft, at) => {
      const held = planned[at];
      if (held === undefined) {
        errors.push(diag("notPlanned", { at: at + 1 }));
        return;
      }
      if (draft.actId !== held.id) {
        errors.push(
          diag("plannedMismatch", {
            at: at + 1,
            id: held.id,
            said: draft.actId ?? diag("unnamedAct"),
          }),
        );
        return;
      }
      if (draft.title !== "" && draft.title !== held.title) {
        warnings.push(
          diag("renamed", {
            at: at + 1,
            from: held.title,
            to: draft.title,
          }),
        );
      }
    });
  }

  const ceilingMs = Math.max(
    MIN_KEYFRAME_MS,
    Math.min(videoCeiling(), MAX_VIDEO_SECONDS) * 1000,
  );
  const names = new Set(story.elements.map((element) => element.name));
  const characters = story.elements.filter(
    (element) => element.kind === "character",
  );

  drafts.forEach((act, actAt) => {
    const actNumber = actAt + 1;
    if (act.title.trim() === "") {
      warnings.push(diag("noTitle", { at: actNumber }));
    }
    if (act.summary.trim() === "") {
      warnings.push(diag("noSummary", { at: actNumber }));
    }
    if (act.keyframes.length === 0) {
      errors.push(diag("noShots", { at: actNumber }));
      return;
    }
    if (act.keyframes.length > MAX_KEYFRAMES_PER_ACT) {
      errors.push(
        diag("tooManyShots", {
          at: actNumber,
          shots: act.keyframes.length,
          max: MAX_KEYFRAMES_PER_ACT,
        }),
      );
    }
    const planned = act.keyframes.reduce(
      (sum, keyframe) => sum + keyframe.durationMs,
      0,
    );
    if (planned > ceilingMs) {
      warnings.push(
        diag("plansLong", {
          at: actNumber,
          seconds: Math.round(planned / 100) / 10,
          limit: Math.round(ceilingMs / 100) / 10,
        }),
      );
    }
    const sceneName = elementName(story.elements, act.scene);

    act.keyframes.forEach((keyframe, shotAt) => {
      const where = i18n.t("story:diag.label.shotOfAct", {
        shot: shotAt + 1,
        act: actNumber,
      });
      if (!Number.isInteger(keyframe.durationMs)) {
        errors.push(diag("notWhole", { where }));
      } else if (
        keyframe.durationMs < MIN_KEYFRAME_MS ||
        keyframe.durationMs > Math.min(MAX_KEYFRAME_MS, ceilingMs)
      ) {
        errors.push(
          diag("outside", {
            where,
            ms: keyframe.durationMs,
            min: MIN_KEYFRAME_MS,
            max: Math.min(MAX_KEYFRAME_MS, ceilingMs),
          }),
        );
      }
      if (keyframe.dialogue.length > MAX_DIALOGUE_LINES_PER_KEYFRAME) {
        errors.push(
          diag("tooManyLines", {
            where,
            lines: keyframe.dialogue.length,
            max: MAX_DIALOGUE_LINES_PER_KEYFRAME,
          }),
        );
      }
      const mentions = new Set(
        storyMentions(keyframe.content).map((mention) => mention.name),
      );
      for (const mention of storyMentions(keyframe.content)) {
        if (!names.has(mention.name)) {
          warnings.push(diag("unknownMention", { where, name: mention.name }));
        }
      }
      if (keyframe.motion.includes("`")) {
        warnings.push(diag("backticks", { where }));
      }
      if (
        sceneName !== undefined &&
        !mayLeavePlace(keyframe) &&
        !mentions.has(sceneName)
      ) {
        warnings.push(diag("placeNotNamed", { where, name: sceneName }));
      }
      keyframe.dialogue.forEach((line, lineAt) => {
        const said = i18n.t("story:diag.label.lineOfShot", {
          where,
          line: lineAt + 1,
        });
        if (line.text.length > MAX_DIALOGUE_LINE_LENGTH) {
          errors.push(
            diag("lineTooLong", {
              said,
              chars: line.text.length,
              max: MAX_DIALOGUE_LINE_LENGTH,
            }),
          );
        }
        if (line.speaker.trim() === "") {
          warnings.push(diag("noSpeaker", { said }));
          return;
        }
        const character =
          line.characterId === undefined
            ? undefined
            : characters.find((held) => held.id === line.characterId);
        if (character === undefined) {
          // A telling may speak through its narrator: a line whose speaker is
          // not in the cast is read aloud rather than refused.
          warnings.push(diag("narrator", { said, name: line.speaker }));
          return;
        }
        if (!mentions.has(character.name)) {
          warnings.push(diag("notNamed", { said, name: character.name }));
        }
      });
    });
  });

  return { errors, warnings };
}
