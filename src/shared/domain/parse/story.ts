/**
 * Reading a written answer into the drafts a command takes.
 *
 * The shapes are the ones the prompts ask for, and what comes back is read the
 * way an editor would read it: a chapter without a title is a chapter that was
 * not written, a shot nobody can see is a shot that was not boarded, and
 * everything else is kept, trimmed, and said out loud if it had to be bent.
 * The rule underneath all of it is that a partly-good answer is applied partly
 * rather than thrown away — eight chapters with one bad line are eight chapters
 * — while an answer that says nothing at all is not applied and not pretended
 * about either.
 *
 * Nothing here invents a name, a chapter, or a place. A cast list naming
 * somebody the story does not have drops that name and warns: a reference
 * nobody can draw is not a reference, and a shot drawn with a stranger in it
 * is worse than a shot drawn from the words alone.
 *
 * Every note names what the model wrote — a chapter number, a word that was
 * not read — and is read in the interface's own language beside the answer it
 * came from.
 */

import {
  MAX_ACTS_PER_CHAPTER,
  MAX_KEYFRAMES_PER_ACT,
  MAX_KEYFRAME_MOTION,
  MAX_KEYFRAME_MS,
  MAX_VIDEO_SECONDS,
  MIN_KEYFRAME_MS,
} from "../constants";
import type {
  StoryChapterDraft,
  StoryElementDraft,
  StoryElementFormDraft,
} from "../story";
import { elementKey, mergeElementDrafts } from "../story";
import type { ActDraft, KeyframeDraft, StoryGuess } from "../story";
import type { StoryActSound, StoryElement, StoryElementKind } from "../types";
import { matchCameraAngle, matchCameraMove, matchShotSize } from "./aliases";
import { i18n } from "../../i18n";
import type { ParseResult } from "./json";

const diag = (key: string, params?: Record<string, unknown>) =>
  i18n.t(`story:diag.${key}`, params);

/** How much of an answer one field may keep, past which it is cut. */
const SYNOPSIS_MAX = 2000;
const DESCRIPTION_MAX = 2000;
const SUMMARY_MAX = 2000;
const CONTENT_MAX = 1000;
const TITLE_MAX = 200;

/** A failure is about the shape; the answer's own words stay with the caller. */
function fail<T>(error: string): ParseResult<T> {
  return { ok: false, error, raw: "" };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text a field holds, or nothing when it holds no words. */
function words(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** The same words, cut to what a field may keep. */
function cut(
  value: string,
  max: number,
  what: string,
  warnings: string[],
): string {
  if (value.length <= max) return value;
  warnings.push(diag("parse.cutLong", { what, max }));
  return value.slice(0, max);
}

/**
 * The list a shape asked for, from the key the shape names or from the answer
 * itself: a model that answers with a bare array meant the array.
 */
function listFrom(value: unknown, key: string): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!isObject(value)) return undefined;
  const held = value[key];
  return Array.isArray(held) ? held : undefined;
}

/**
 * The length an answer gave, in milliseconds.
 *
 * A number is milliseconds, as the shape says; a string may carry its unit, and
 * one that does not is read as milliseconds unless it is small enough that only
 * seconds make sense — `3` is three seconds, `3000` is three.
 */
function readDuration(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = words(value);
  if (text === undefined) return undefined;
  const held = /^(\d+(?:\.\d+)?)\s*(ms|毫秒|milliseconds?)?$/.exec(text);
  if (held) {
    const amount = Number(held[1]);
    if (!Number.isFinite(amount)) return undefined;
    return held[2] !== undefined
      ? amount
      : amount < 100
        ? amount * 1000
        : amount;
  }
  const seconds = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|秒)$/.exec(text);
  if (seconds) return Number(seconds[1]) * 1000;
  return undefined;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The whole number of milliseconds a shot is held for, inside the bounds.
 *
 * The upper bound is also the clip the shot is filmed in: a shot longer than
 * one clip cannot be cut anywhere inside itself, so keeping it inside is what
 * keeps the plan honest.
 */
function shotLength(value: number, ceilingMs: number): number {
  const high = Math.max(MIN_KEYFRAME_MS, Math.min(MAX_KEYFRAME_MS, ceilingMs));
  return Math.round(clamp(value, MIN_KEYFRAME_MS, high));
}

/** A length in seconds, as a warning says it. */
function secondsText(ms: number): string {
  return `${Math.round(ms / 100) / 10}`;
}

/**
 * An act's shots fitted inside the clip that films them.
 *
 * A board that plans an act longer than one clip is a board that will be shot
 * in pieces nobody planned; rather than let the length drift, the act's own
 * proportions are kept and the shots are shortened to the window. An act whose
 * shots cannot all fit even at their shortest is left as it is and said out
 * loud, since dropping a shot is not a thing the reading may do.
 */
function fitActShots(
  shots: KeyframeDraft[],
  ceilingMs: number,
  at: number,
  warnings: string[],
): KeyframeDraft[] {
  const total = shots.reduce((sum, shot) => sum + shot.durationMs, 0);
  if (total <= ceilingMs) return shots;
  if (shots.length * MIN_KEYFRAME_MS > ceilingMs) {
    warnings.push(
      diag("parse.fitTooLong", {
        at,
        seconds: secondsText(total),
        shots: shots.length,
        limit: secondsText(ceilingMs),
      }),
    );
    return shots;
  }
  const scale = ceilingMs / total;
  const fitted = shots.map((shot) => ({
    ...shot,
    durationMs: Math.max(
      MIN_KEYFRAME_MS,
      Math.round((shot.durationMs * scale) / 100) * 100,
    ),
  }));
  // Rounding and the shot floor can leave the sum a hair over the window;
  // shave it from the longest shots a tenth of a second at a time.
  let sum = fitted.reduce((held, shot) => held + shot.durationMs, 0);
  while (sum > ceilingMs) {
    let longest = -1;
    for (let index = 0; index < fitted.length; index += 1) {
      const shot = fitted[index];
      if (
        shot.durationMs > MIN_KEYFRAME_MS &&
        (longest < 0 || shot.durationMs > fitted[longest].durationMs)
      ) {
        longest = index;
      }
    }
    if (longest < 0) break;
    fitted[longest] = {
      ...fitted[longest],
      durationMs: fitted[longest].durationMs - 100,
    };
    sum -= 100;
  }
  warnings.push(
    diag("parse.fitShortened", {
      at,
      seconds: secondsText(total),
      limit: secondsText(ceilingMs),
    }),
  );
  return fitted;
}

// -----------------------------------------------------------------------------
// The outline
// -----------------------------------------------------------------------------

/** The chapters an outline answer holds. */
export function parseOutline(value: unknown): ParseResult<StoryChapterDraft[]> {
  const raw = listFrom(value, "chapters");
  if (raw === undefined) return fail(diag("parse.outlineNotList"));

  const warnings: string[] = [];
  const chapters: StoryChapterDraft[] = [];
  raw.forEach((entry, index) => {
    const at = index + 1;
    if (!isObject(entry)) {
      warnings.push(diag("parse.chapterNotObject", { at }));
      return;
    }
    const title = words(entry.title);
    const synopsis = words(entry.synopsis);
    if (title === undefined || synopsis === undefined) {
      warnings.push(
        diag("parse.chapterMissing", {
          at,
          field: diag(`field.${title === undefined ? "title" : "synopsis"}`),
        }),
      );
      return;
    }
    chapters.push({
      title: cut(
        title,
        TITLE_MAX,
        diag("label.chapterTitle", { n: at }),
        warnings,
      ),
      synopsis: cut(
        synopsis,
        SYNOPSIS_MAX,
        diag("label.chapterSynopsis", { n: at }),
        warnings,
      ),
    });
  });

  if (chapters.length === 0) return fail(diag("parse.outlineNone"));
  return { ok: true, value: chapters, warnings };
}

/** The one chapter a part of a manuscript was written into. */
export function parseChapter(
  value: unknown,
): ParseResult<{ title: string; synopsis: string }> {
  if (!isObject(value)) return fail(diag("parse.chapterShape"));
  const warnings: string[] = [];
  const title = words(value.title);
  const synopsis = words(value.synopsis);
  if (title === undefined || synopsis === undefined)
    return fail(
      diag("parse.chapterMissingOne", {
        field: diag(`field.${title === undefined ? "title" : "synopsis"}`),
      }),
    );
  return {
    ok: true,
    value: {
      title: cut(title, TITLE_MAX, diag("label.chapterOwnTitle"), warnings),
      synopsis: cut(
        synopsis,
        SYNOPSIS_MAX,
        diag("label.chapterOwnSynopsis"),
        warnings,
      ),
    },
    warnings,
  };
}

// -----------------------------------------------------------------------------
// The elements
// -----------------------------------------------------------------------------

const KINDS: StoryElementKind[] = ["character", "scene", "prop"];
const GROUPS: Record<StoryElementKind, string> = {
  character: "characters",
  scene: "scenes",
  prop: "props",
};

/**
 * The other names an answer gives the three groups.
 *
 * A model that answered `places` and `things` has not answered wrongly — it
 * used the words the ask described them with — and a reading that kept only
 * what it recognized would lose two thirds of it without a word. The shape's
 * own names win where both are there: what was asked for is what was meant.
 */
const ALSO_NAMED: Record<StoryElementKind, string[]> = {
  character: ["people"],
  scene: ["places", "locations"],
  prop: ["things", "items", "objects"],
};

/** The list an answer gave for one kind, under whichever of its names. */
function namedGroup(
  value: Record<string, unknown>,
  kind: StoryElementKind,
): { name: string; entries: unknown[] } | undefined {
  for (const name of [GROUPS[kind], ...ALSO_NAMED[kind]]) {
    const entries = value[name];
    if (Array.isArray(entries)) return { name, entries };
  }
  return undefined;
}

/**
 * The characters, places and things an answer names.
 *
 * An answer that is one flat list is read as characters, since a model that
 * answers with a list has stopped saying which is which and the caller can
 * still tell them apart by what it finds in the story.
 *
 * A group under a name none of the three is known by is not read, and is not
 * passed over in silence either: half an answer read as a whole one is how a
 * telling ends up with its cast and nothing to draw behind them.
 */
export function parseElements(
  value: unknown,
): ParseResult<StoryElementDraft[]> {
  const warnings: string[] = [];
  const elements: StoryElementDraft[] = [];

  const take = (entry: unknown, kind: StoryElementKind, where: string) => {
    if (!isObject(entry)) {
      warnings.push(diag("parse.elementNotObject", { where }));
      return;
    }
    const name = words(entry.name);
    const description = words(entry.description);
    if (name === undefined || description === undefined) {
      warnings.push(
        diag("parse.elementMissing", {
          where,
          field: diag(`field.${name === undefined ? "name" : "description"}`),
        }),
      );
      return;
    }
    const chapters = Array.isArray(entry.chapters)
      ? entry.chapters
          .filter((number): number is number => Number.isFinite(number))
          .map((number) => Math.round(number) - 1)
          .filter((index) => index >= 0)
      : [];
    let forms: StoryElementFormDraft[] | undefined;
    if (entry.forms !== undefined) {
      if (!Array.isArray(entry.forms)) {
        warnings.push(diag("parse.formsNotList", { where }));
      } else {
        const parsedForms: StoryElementFormDraft[] = [];
        entry.forms.forEach((form, index) => {
          const formWhere = diag("label.formOf", { where, n: index + 1 });
          if (!isObject(form)) {
            warnings.push(diag("parse.formNotObject", { where: formWhere }));
            return;
          }
          const formName = words(form.name);
          const formDescription = words(form.description);
          if (formName === undefined || formDescription === undefined) {
            warnings.push(
              diag("parse.formMissing", {
                where: formWhere,
                field: diag(
                  `field.${formName === undefined ? "name" : "description"}`,
                ),
              }),
            );
            return;
          }
          parsedForms.push({
            name: cut(
              formName,
              TITLE_MAX,
              diag("label.nameOf", { where: formWhere }),
              warnings,
            ),
            description: cut(
              formDescription,
              DESCRIPTION_MAX,
              diag("label.descriptionOf", { where: formWhere }),
              warnings,
            ),
          });
        });
        forms = parsedForms;
      }
    }
    elements.push({
      kind,
      name: cut(name, TITLE_MAX, diag("label.nameOf", { where }), warnings),
      description: cut(
        description,
        DESCRIPTION_MAX,
        diag("label.descriptionOf", { where }),
        warnings,
      ),
      ...(forms === undefined ? {} : { forms }),
      ...(chapters.length > 0 ? { chapterIndexes: chapters } : {}),
    });
  };

  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      take(entry, "character", diag("label.element", { n: index + 1 })),
    );
  } else if (isObject(value)) {
    const groups = new Map<
      StoryElementKind,
      { name: string; entries: unknown[] }
    >();
    for (const kind of KINDS) {
      const group = namedGroup(value, kind);
      if (group !== undefined) groups.set(kind, group);
    }
    if (groups.size === 0) return fail(diag("parse.elementsNoneNamed"));
    for (const [kind, group] of groups) {
      group.entries.forEach((entry, index) =>
        take(
          entry,
          kind,
          diag("label.groupNumber", {
            group: diag(`group.${kind}`),
            n: index + 1,
          }),
        ),
      );
    }
    const known = new Set([
      ...Object.values(GROUPS),
      ...Object.values(ALSO_NAMED).flat(),
    ]);
    const unread = Object.keys(value).filter(
      (key) => !known.has(key) && Array.isArray(value[key]),
    );
    if (unread.length > 0) {
      warnings.push(
        diag("parse.elementsUnread", {
          names: unread.join(", "),
          pronoun: unread.length === 1 ? "it" : "them",
        }),
      );
    }
  } else {
    return fail(diag("parse.elementsNotList"));
  }

  if (elements.length === 0) return fail(diag("parse.elementsNoneComplete"));
  return { ok: true, value: readAsOne(elements, warnings), warnings };
}

/**
 * The answer's elements with the ones it named twice read as one.
 *
 * An answer that names the same thing twice has named one thing twice, and
 * filing it twice would put two characters who are the same person into the
 * cast. Only a name of the same kind is the same thing — a place and a character
 * may share a name — and the words with more in them stand while the chapters
 * add up. What was folded is said out loud, since the second telling of a name
 * may have held something the first did not.
 */
function readAsOne(
  elements: StoryElementDraft[],
  warnings: string[],
): StoryElementDraft[] {
  const at = new Map<string, number>();
  const read: StoryElementDraft[] = [];
  for (const draft of elements) {
    const key = elementKey(draft.kind, draft.name);
    const seen = at.get(key);
    const held = seen === undefined ? undefined : read[seen];
    if (seen === undefined || held === undefined) {
      at.set(key, read.length);
      read.push(draft);
      continue;
    }
    read[seen] = mergeElementDrafts(held, draft);
    warnings.push(
      diag("parse.namedTwice", {
        group: diag(`group.${draft.kind}`),
        name: draft.name,
      }),
    );
  }
  return read;
}

// -----------------------------------------------------------------------------
// The board
// -----------------------------------------------------------------------------

/** What the board of one episode is read against. */
export interface BoardContext {
  /** The elements on file, which is what a cast name is matched to. */
  elements: StoryElement[];
  /** How long the episode runs, which is what missing shot lengths share. */
  targetDurationMs: number;
  /** How long one clip may run, in seconds: the video model's own window. */
  maxVideoSeconds?: number;
}

/** The acts, shots and spoken lines a boarded episode holds. */
export function parseStoryboard(
  value: unknown,
  ctx: BoardContext,
): ParseResult<ActDraft[]> {
  const raw = listFrom(value, "acts");
  if (raw === undefined) return fail(diag("parse.boardNotActs"));
  if (raw.length === 0) return fail(diag("parse.boardNoActs"));

  const warnings: string[] = [];
  if (raw.length > MAX_ACTS_PER_CHAPTER) {
    warnings.push(
      diag("parse.boardKept", {
        acts: raw.length,
        max: MAX_ACTS_PER_CHAPTER,
      }),
    );
  }

  const kept = raw.slice(0, MAX_ACTS_PER_CHAPTER);
  // What a shot does not say about its length is shared out of the episode
  // across every shot it boards, not once per act: an act that says nothing
  // about its own length is a hole in the episode, not a second episode.
  const shotCount = kept.reduce<number>((sum, entry) => {
    if (!isObject(entry) || !Array.isArray(entry.keyframes)) return sum;
    return sum + Math.min(entry.keyframes.length, MAX_KEYFRAMES_PER_ACT);
  }, 0);
  const plannedMs =
    shotCount === 0 ? ctx.targetDurationMs : ctx.targetDurationMs / shotCount;
  // The video model's own window bounds both a shot and an act: a shot longer
  // than one clip cannot be cut, and an act longer than one is filmed in pieces
  // the board never planned.
  const ceilingMs = Math.max(
    MIN_KEYFRAME_MS,
    Math.min(
      ctx.maxVideoSeconds === undefined
        ? MAX_VIDEO_SECONDS
        : ctx.maxVideoSeconds,
      MAX_VIDEO_SECONDS,
    ) * 1000,
  );

  const acts: ActDraft[] = [];
  kept.forEach((entry, index) => {
    const at = index + 1;
    const act = readAct(entry, at, ctx, warnings, plannedMs, ceilingMs);
    if (act !== undefined) acts.push(act);
  });

  if (acts.length === 0) return fail(diag("parse.boardNoneRead"));
  return { ok: true, value: acts, warnings };
}

function readAct(
  value: unknown,
  at: number,
  ctx: BoardContext,
  warnings: string[],
  plannedMs: number,
  ceilingMs: number,
): ActDraft | undefined {
  if (!isObject(value)) {
    warnings.push(diag("parse.actNotObject", { at }));
    return undefined;
  }
  const keyframes = Array.isArray(value.keyframes) ? value.keyframes : [];
  if (keyframes.length === 0) {
    warnings.push(diag("parse.actNoShots", { at }));
    return undefined;
  }
  if (keyframes.length > MAX_KEYFRAMES_PER_ACT) {
    warnings.push(
      diag("parse.actKept", {
        at,
        shots: keyframes.length,
        max: MAX_KEYFRAMES_PER_ACT,
      }),
    );
  }

  const title = words(value.title);
  const summary = words(value.summary);
  const actId = words(value.actId)?.trim();
  if (title === undefined) warnings.push(diag("parse.actNoTitle", { at }));
  if (summary === undefined) warnings.push(diag("parse.actNoSummary", { at }));

  const kept = keyframes.slice(0, MAX_KEYFRAMES_PER_ACT);
  const guesses: StoryGuess[] = [];
  const shots: KeyframeDraft[] = kept.flatMap((entry, index) => {
    const shot = readShot(
      entry,
      plannedMs,
      ceilingMs,
      at,
      index + 1,
      ctx,
      warnings,
      guesses,
    );
    return shot === undefined ? [] : [shot];
  });
  const fitted = fitActShots(shots, ceilingMs, at, warnings);
  const scene = matchedNames(
    value.scene === undefined ? [] : [value.scene],
    ctx.elements,
    "scene",
    at,
    warnings,
  )[0];

  return {
    ...(actId === undefined || actId === "" ? {} : { actId }),
    title:
      title === undefined
        ? ""
        : cut(title, TITLE_MAX, diag("label.actTitle", { n: at }), warnings),
    summary:
      summary === undefined
        ? ""
        : cut(
            summary,
            SUMMARY_MAX,
            diag("label.actSummary", { n: at }),
            warnings,
          ),
    characters: matchedNames(
      value.characters,
      ctx.elements,
      "character",
      at,
      warnings,
    ),
    ...(scene !== undefined ? { scene } : {}),
    props: matchedNames(value.props, ctx.elements, "prop", at, warnings),
    sound: readSound(value.sound),
    // The shots are read before the act is written out, since reading them is
    // what fills in the marks: an act written first would carry the empty list.
    ...(guesses.length === 0 ? {} : { guessed: guesses }),
    keyframes: fitted,
  };
}

function readSound(value: unknown): StoryActSound {
  if (!isObject(value)) return { music: "", sfx: "", ambience: "" };
  return {
    music: words(value.music) ?? "",
    sfx: words(value.sfx) ?? "",
    ambience: words(value.ambience) ?? "",
  };
}

/**
 * The names in a cast list that the story can draw.
 *
 * A name is matched to the element it names — first as it is written, then
 * without its airs, then as part of one — and a name that matches nothing is
 * dropped and said out loud. Guessing which character a stranger meant would
 * put the wrong face in the shot and never say so.
 */
function matchedNames(
  value: unknown,
  elements: StoryElement[],
  kind: StoryElementKind,
  at: number,
  warnings: string[],
): string[] {
  if (!Array.isArray(value)) return [];
  const pool = elements.filter((element) => element.kind === kind);
  const ids: string[] = [];
  for (const entry of value) {
    const name = words(entry);
    if (name === undefined) continue;
    const element = matchElement(pool, name);
    if (element === undefined) {
      warnings.push(
        diag("parse.castUnknown", {
          at,
          name,
          what: diag(`cast.${kind}`),
        }),
      );
      continue;
    }
    if (!ids.includes(element.id)) ids.push(element.id);
  }
  return ids;
}

/**
 * The element a written name names, by name, by airs, or by what was written
 * around it.
 *
 * The last reading is the one that has to be careful: a story with a 周 in it
 * does not have a 老周 in it, and reading one as the other puts the wrong face
 * in a shot without ever saying so. So a name is only read as a longer one when
 * it stands at the front of what was written — `林` for `林（男主）` — or when
 * the written name stands at the front of a longer one, which is a name the
 * answer shortened: `车厢` for `末班车车厢`.
 */
function matchElement(
  pool: StoryElement[],
  name: string,
): StoryElement | undefined {
  const wanted = name.trim();
  const lowered = wanted.toLowerCase();
  const byName = (test: (held: string) => boolean) =>
    pool.find((element) => test(element.name.trim()));

  return (
    pool.find((element) => element.name === wanted) ??
    byName((held) => held.toLowerCase() === lowered) ??
    byName((held) => wanted.startsWith(held)) ??
    pool.find(
      (element) => wanted.length >= 2 && element.name.trim().startsWith(wanted),
    )
  );
}

function readShot(
  value: unknown,
  plannedMs: number,
  ceilingMs: number,
  actAt: number,
  at: number,
  ctx: BoardContext,
  warnings: string[],
  guesses: StoryGuess[],
): KeyframeDraft | undefined {
  if (!isObject(value)) {
    warnings.push(diag("parse.shotNotObject", { shot: at, act: actAt }));
    return undefined;
  }
  const content = words(value.content);
  if (content === undefined) {
    warnings.push(diag("parse.shotEmpty", { shot: at, act: actAt }));
    return undefined;
  }
  // What moves is the clip's own material and may be nothing at all: a shot
  // held still is a shot, and a board written before this field existed films
  // the frame alone.
  const motion = words(value.motion);

  const shotSize = matchShotSize(String(value.shotSize ?? ""));
  const cameraMove = matchCameraMove(String(value.cameraMove ?? ""));
  const angle = matchCameraAngle(String(value.angle ?? ""));
  if (shotSize === undefined && value.shotSize !== undefined)
    warnings.push(
      diag("parse.shotFraming", {
        shot: at,
        act: actAt,
        said: String(value.shotSize),
      }),
    );
  if (cameraMove === undefined && value.cameraMove !== undefined)
    warnings.push(
      diag("parse.shotMove", {
        shot: at,
        act: actAt,
        said: String(value.cameraMove),
      }),
    );
  if (angle === undefined && value.angle !== undefined)
    warnings.push(
      diag("parse.shotAngle", {
        shot: at,
        act: actAt,
        said: String(value.angle),
      }),
    );
  // Which of the three the parser chose for: the cell is shown with a mark, so
  // a reader can tell a framing nobody offered from one the telling asked for.
  for (const [field, read] of [
    ["shotSize", shotSize],
    ["cameraMove", cameraMove],
    ["angle", angle],
  ] as const) {
    if (read !== undefined) continue;
    const said = value[field];
    if (said === undefined) continue;
    guesses.push({ keyframe: at, field, from: String(said) });
  }

  const given = readDuration(value.durationMs);
  const durationMs =
    given === undefined || given <= 0
      ? Math.round(plannedMs / 100) * 100
      : given;
  const fitted = shotLength(durationMs, ceilingMs);
  if (given !== undefined && given > 0 && given > fitted) {
    const clipSeconds = secondsText(Math.min(MAX_KEYFRAME_MS, ceilingMs));
    warnings.push(
      diag("parse.shotLong", {
        shot: at,
        act: actAt,
        seconds: secondsText(given),
        limit: clipSeconds,
      }),
    );
  }

  return {
    shotSize: shotSize ?? "medium",
    cameraMove: cameraMove ?? "static",
    angle: angle ?? "eyeLevel",
    content: cut(
      content,
      CONTENT_MAX,
      diag("label.shotOfAct", { shot: at, act: actAt }),
      warnings,
    ),
    motion:
      motion === undefined
        ? ""
        : cut(
            motion,
            MAX_KEYFRAME_MOTION,
            diag("label.shotMotion", { shot: at, act: actAt }),
            warnings,
          ),
    dialogue: readDialogue(value.dialogue, ctx.elements, actAt, at, warnings),
    durationMs: fitted,
  };
}

function readDialogue(
  value: unknown,
  elements: StoryElement[],
  actAt: number,
  at: number,
  warnings: string[],
): KeyframeDraft["dialogue"] {
  if (!Array.isArray(value)) return [];
  const characters = elements.filter((element) => element.kind === "character");
  const lines: KeyframeDraft["dialogue"] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const said = words(entry.text);
    if (said === undefined) {
      warnings.push(diag("parse.lineNoWords", { shot: at, act: actAt }));
      continue;
    }
    const speaker = words(entry.speaker);
    const character =
      speaker === undefined ? undefined : matchElement(characters, speaker);
    lines.push({
      ...(character !== undefined ? { characterId: character.id } : {}),
      speaker: character?.name ?? speaker ?? "",
      text: said,
      ...(words(entry.tone) !== undefined ? { tone: words(entry.tone) } : {}),
    });
  }
  return lines;
}
