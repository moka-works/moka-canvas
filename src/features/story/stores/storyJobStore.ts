/**
 * The batches a story room has out, and what happens when they come back.
 *
 * A batch is minutes of a provider's time, so what is held here is not only the
 * list: it is the waiting, the reading of an answer into the document, and the
 * asking again for the pieces that did not come back. The page says what step
 * it is on; this says what is being tried for it.
 *
 * Nothing is remembered between sessions, and nothing has to be. The server
 * keeps the records, so a room opened tomorrow lists the same batches — and a
 * batch that ended while nobody was looking is read into the story then. What
 * keeps that from being a second reading of everything ever asked for is the
 * record's own memory: a batch whose answer is in the story says so, and no
 * room writes such an answer in again, however long ago it landed and whatever
 * the reader has said to the story since.
 */

import { useMemo } from "react";
import { create } from "zustand";

import {
  storyApi,
  type StoryJobItem,
  type StoryJobItemDraft,
  type StoryJobKind,
  type StoryJobRecord,
  type StoryTarget,
} from "../../../api/story";
import {
  errorText,
  isApiError,
  isConfigurationCode,
} from "../../../api/client";
import { failureText } from "../../../shared/i18n/problems";
import type { StoryDocument } from "../../../shared/domain/types";
import {
  actAt,
  chapterReadingWaves,
  chunkWaves,
  elementKey,
  keyframeAt,
  type StoryStep,
} from "../../../shared/domain/story";
import { MAX_ITEMS_PER_STORY_JOB } from "../../../shared/domain/constants";
import { newId } from "../../../shared/domain/ids";
import { i18n } from "../../../shared/i18n";
import { useAppStore } from "../../editor/stores/appStore";
import { saveTrouble, useProjectStore } from "../../editor/stores/projectStore";
import { useModelStore } from "../../settings/modelStore";
import {
  applyJobResults,
  collectElementRepeats,
  pendingArtSetId,
  readElementsAnswer,
  settlePendingArt,
} from "../jobs/apply";
import {
  clearDoctorAttempts,
  forgetAnswerRepair,
  planAnswerRepair,
} from "../jobs/doctor";
import {
  ELEMENT_MERGE_ID,
  itemsForTargets,
  jobKey,
  planActVideoWaves,
  planChapterRewrite,
  planElementArtWaves,
  planElementMergeWaves,
  planElements,
  planKeyframeArtWaves,
  planKeyframeVideoWaves,
  planOutlineRevision,
  storySplitChars,
} from "../jobs/plan";
import { storyAskModel } from "./storyModels";
import { storyParallel } from "./storyBatch";
import { chapterText } from "../readText";
import { useStoryStore } from "./storyStore";

/** How often a batch that is running is looked at. It runs for minutes. */
export const POLL_MS = 1500;

/**
 * How often a room with nothing running looks for work started elsewhere.
 *
 * An agent outside the app starts batches through the CLI and never tells the
 * room it did. A slow look is what lets those answers land in the room without
 * the reader having to leave and come back; it is slow because nothing is on
 * fire and the list is otherwise the same every time.
 */
export const IDLE_POLL_MS = 10_000;

// A fast batch can finish before its sibling waves have been started.
const startingArtSets = new Set<string>();

function artSetStarting(record: StoryJobRecord): boolean {
  const setId = pendingArtSetId(record);
  return setId !== undefined && startingArtSets.has(setId);
}

/** Which steps a batch of each kind is doing the work of. */
const STEP_OF_KIND: Record<StoryJobKind, StoryStep> = {
  outline: "outline",
  elements: "elements",
  storyboard: "storyboard",
  actPlan: "storyboard",
  continuity: "storyboard",
  outlineRevision: "storyboard",
  elementArt: "elements",
  keyframeArt: "storyboard",
  actVideo: "storyboard",
  keyframeVideo: "storyboard",
  voice: "storyboard",
  music: "storyboard",
};

function isRunning(status: StoryJobRecord["status"]): boolean {
  return status === "queued" || status === "running";
}

/** Whether this record carries outline prose rather than split boundaries. */
function hasOutlineAnswer(record: StoryJobRecord): boolean {
  return (
    record.kind === "outline" &&
    record.items.some(
      (item) =>
        item.status === "succeeded" &&
        item.target.kind === "outline" &&
        !item.id.startsWith("outline:split:"),
    )
  );
}

/** Whether a completed act plan or board belongs to the canvas's diff review. */
function hasBoardAnswer(record: StoryJobRecord): boolean {
  return (
    (record.kind === "actPlan" || record.kind === "storyboard") &&
    record.items.some((item) => item.status === "succeeded")
  );
}

/**
 * The batches a look leaves in the room's hands.
 *
 * A look answers with the newest records and every answer still owed one: a
 * batch that settled and was read into the story drops out of it once enough
 * newer ones have been asked for, and the room lets it go with the look that
 * dropped it. Held on to instead, the room goes on reading a list the server
 * has stopped carrying — a record whose answer the story has long held — until
 * a reload starts the list over.
 *
 * What the look did not carry is kept while it can still be owed: a batch
 * still out, or one whose answer no room has read. A look that raced the ask
 * which made such a batch would not carry it, and dropping it there would
 * drop the answer the ask is for.
 */
function carriedOver(
  held: StoryJobRecord[],
  storyId: string,
  listed: Set<string>,
): StoryJobRecord[] {
  return held.filter(
    (record) =>
      record.storyId !== storyId ||
      listed.has(record.id) ||
      isRunning(record.status) ||
      record.readAt === undefined,
  );
}

function toast(
  kind: "info" | "success" | "error",
  message: string,
  choice?: { label: string; go: () => void },
  detail?: string,
): void {
  useAppStore.getState().pushToast(kind, message, choice, detail);
}

/**
 * The first character card a failed reading is written on.
 *
 * A reading is asked of a line, or of a whole act from before every line had
 * a voice of its own; the repair is the speaker's card. Read at the press
 * rather than when the failure was said, so a telling edited since is
 * answered as it stands.
 */
function voiceCardOf(
  record: StoryJobRecord,
  items: StoryJobItem[],
): string | undefined {
  const story = useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === record.storyId);
  if (story === undefined) return undefined;
  for (const item of items) {
    const target = item.target;
    if (target.kind === "lineVoice") {
      const line = keyframeAt(story, target)?.dialogue.find(
        (held) => held.id === target.lineId,
      );
      if (line?.characterId !== undefined) return line.characterId;
    } else if (target.kind === "voice") {
      const card = actAt(story, target.chapterId, target.actId)
        ?.characterIds[0];
      if (card !== undefined) return card;
    }
  }
  return undefined;
}

/** The way back to the cards a missing voice or recording is written on. */
function goToVoices(record: StoryJobRecord, items: StoryJobItem[]): void {
  const held = useStoryStore.getState();
  const card = voiceCardOf(record, items);
  if (card === undefined) held.goStep("elements");
  else held.focusVoice(card);
}

/**
 * What a refused ask listed under its one line.
 *
 * A batch turned down for several reasons answers with the first of them as a
 * status and the whole list beside it. The list is what a reader can act on —
 * which places were wrong and why — so it travels under the toast rather than
 * being left in the response.
 */
function issuesUnder(problem: unknown): string | undefined {
  if (!isApiError(problem)) return undefined;
  const issues = problem.details?.issues;
  if (!Array.isArray(issues)) return undefined;
  const lines = issues.flatMap((issue) => {
    if (typeof issue !== "object" || issue === null) return [];
    const held = issue as { code?: unknown; message?: unknown };
    const code = typeof held.code === "string" ? held.code : "";
    const message = typeof held.message === "string" ? held.message : "";
    if (message === "") return code === "" ? [] : [code];
    return code === "" ? [message] : [`${code}: ${message}`];
  });
  return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * What a batch that came back short has to say.
 *
 * The count, and the reason under it: a reader told only how many pieces did
 * not come back has been told the one thing they can see for themselves. One
 * reason is the whole of it — the toast keeps the rest of a long one — and
 * several are laid out under the line, because a batch can lose one piece to
 * a busy provider and another to a model that is not configured.
 *
 * Said apart from the words: whether every one of the failures is a
 * configuration the reader has to fix, which is what decides between offering
 * the place that fixes it and offering the same ask again.
 */
function failedTrouble(
  failed: StoryJobRecord["items"],
  record: StoryJobRecord,
): {
  message: string;
  detail?: string;
  blockedByConfiguration?: boolean;
} {
  const reasons = [
    ...new Set(
      failed
        .map((item) => failureText(item))
        .filter((said): said is string => said !== null),
    ),
  ];
  const count = { failed: failed.length, total: record.items.length };
  const first = reasons[0];
  const message =
    first === undefined
      ? i18n.t("story:jobs.failed", count)
      : i18n.t("story:jobs.failedWith", { ...count, reason: first });
  return {
    message,
    ...(reasons.length > 1 ? { detail: reasons.join("\n") } : {}),
    ...(failed.every((item) => isConfigurationCode(item.errorCode))
      ? { blockedByConfiguration: true }
      : {}),
  };
}

/**
 * Saves everything the window is holding, and says whether it all went out.
 *
 * One flush takes the commands it was sent with, so anything written while it
 * was on its way waits for the next one — and a batch asked for on the tail of
 * a chapter written a moment ago is asked for against a document that does not
 * have it yet. Which is what this is for: the server reads the document, so
 * everything in the window has to be the server's before anything is asked of
 * it — or before the document is read back whole, which would drop what was
 * still waiting.
 */
export async function saveEverything(): Promise<boolean> {
  for (let turn = 0; turn < 8; turn += 1) {
    await useProjectStore.getState().flush();
    const { pending, saveStatus } = useProjectStore.getState();
    if (pending.length === 0) return true;
    // A save another caller started is still on its way: the next turn shares
    // it rather than reading a state that is mid-flight as a refusal. Two
    // answers read at once — an answer being written while a part is sent —
    // is exactly where this is met.
    if (saveStatus === "saving") continue;
    // Nothing is on its way any more, and something is still waiting: the save
    // was refused or could not be made, and asking now would ask against a
    // document the server does not hold.
    if (saveStatus !== "saved") return false;
  }
  return useProjectStore.getState().pending.length === 0;
}

/**
 * A whole element reading, rather than only its batch currently on the server.
 *
 * The production canvas can put its elements area away while a long telling is
 * read. The remaining waves and the one merge that follows them therefore live
 * with the story job lifecycle, not with a panel's refs or effects. `runId`
 * also makes a reset or a deliberate later reading unable to advance this one.
 */
export interface ElementExtractionRun {
  storyId: string;
  runId: string;
  wave: number;
  totalWaves: number;
  merging: boolean;
}

interface StoryJobState {
  /** The story these batches belong to, which is the one being looked at. */
  storyId: string | null;
  /** The multi-wave reading owned by the job lifecycle, if one is active. */
  elementRun: ElementExtractionRun | null;
  /** That story's batches, newest first. */
  jobs: StoryJobRecord[];
  starting: boolean;
  /** Why starting failed, shown beside the button that asked. */
  error: string | null;
  /** Batches whose answers are being written into the document just now. */
  applying: string[];
  /**
   * Batches this room has asked to stop and not yet seen end.
   *
   * A batch waiting in a model's queue is ended by the ask at once, but one
   * with a piece at a provider ends when that piece does — and the record's
   * own mark is only written when it settles, so what a press was heard by
   * has to be kept here rather than read off the record between looks.
   */
  cancelling: string[];
  /**
   * Failures the reader has put aside, by batch and piece.
   *
   * The badge over a step counts what the room has seen come home and not been
   * told to forget. A failure put aside here is still on its record and still
   * says what went wrong — it simply stops being counted until the same place
   * is asked for again and fails afresh.
   */
  ignored: string[];
  /** How outline answers are consumed by the page watching this story. */
  outlineMode: "apply" | "preview";
  /** How act plans and storyboard answers are consumed by the watching page. */
  boardMode: "apply" | "preview";
  /** Lists the story's batches and reads in whatever has come back. */
  load: (
    storyId: string | null,
    options?: {
      outline?: "apply" | "preview";
      board?: "apply" | "preview";
    },
  ) => Promise<void>;
  start: (
    storyId: string,
    kind: StoryJobKind,
    items: StoryJobItemDraft[],
    /** The model to ask of; undefined is the room's own pick, as before. */
    model?: string | null,
    /** The recognition run this batch is part of, where it is one. */
    run?: string,
  ) => Promise<StoryJobRecord | null>;
  /** Reads every chapter wave serially, then merges repeated elements once. */
  extractElements: (story: StoryDocument) => Promise<void>;
  /**
   * Asks one wave of pieces after another, each wave settled before the next
   * is sent: a telling's lines may be read by several models, and a batch
   * carries one model, so what is one ask to a reader is several to the room.
   */
  startWaves: (
    storyId: string,
    kind: StoryJobKind,
    waves: Array<{ model?: string | null; items: StoryJobItemDraft[] }>,
  ) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  /** Fetches one batch and reads it in, which is what a poll does. */
  adopt: (id: string) => Promise<void>;
  /** Stops counting one failed piece, without touching its record. */
  ignoreFailure: (jobId: string, itemId: string) => void;
  /** Counts a failure that was put aside again. */
  restoreFailure: (jobId: string, itemId: string) => void;
  /**
   * Says a revision's proposal has been read — applied or left — so the room
   * stops offering it as something waiting to be looked at.
   */
  markRevisionRead: (id: string) => Promise<void>;
  /** Stops the slow or fast look without forgetting the batches read so far. */
  stopWatching: () => void;
  reset: () => void;
}

/**
 * What has been read out of a batch so far, by batch id.
 *
 * An optimisation, not the record: what says whether an answer has been applied
 * is the document itself, and reading an applied answer again writes nothing.
 * This is here so a room that is open all afternoon does not reload the project
 * once a second for batches that ended hours ago — and so a batch still running
 * is known by the pieces of it already written in.
 */
interface BatchRead {
  /** The pieces whose answers are already written into the document. */
  pieces: Set<string>;
  /** How many answers of this batch were written in all. */
  applied: number;
  /** Whether the batch's ending — its count, and what did not come back — is said. */
  endingSaid: boolean;
  /**
   * Whether the document refusing the batch has been said.
   *
   * A refusal is not a moment: the batch stays unread, and every look after it
   * tries the same answer against the same document until the conflict is
   * dealt with. Said once, not once a look.
   */
  refusalSaid: boolean;
}

let readIn = new Map<string, BatchRead>();

/**
 * The turn an answer is read into the document on.
 *
 * A look comes every second and a half whether the look before it has finished
 * or not, and reading an answer in is a stretch of work: reload the document,
 * write onto it, save. Two readings at once each reload the same revision and
 * each save onto it, so the second save arrives with a revision the first has
 * already replaced — the file is refused as changed elsewhere, and the answer
 * is read in again on a document that moved under it. Readings queue here, so
 * what one look read is in the document before the next look reads its own.
 */
let readingTurn: Promise<unknown> = Promise.resolve();

function oneReadingAtATime<T>(work: () => Promise<T>): Promise<T> {
  const turn = readingTurn.then(work, work);
  readingTurn = turn.then(
    () => undefined,
    () => undefined,
  );
  return turn;
}

/**
 * The batches this room has watched be made, by the id of the record.
 *
 * A step's red badge counts the pieces that did not come back, and counts them
 * over these: a batch the room asked for itself, or one it took in still out.
 * A failure that came home before the room was looking — an ending from while
 * the app was closed, or a record the list has carried since some other day —
 * is not the room's news, and a number standing over the step until the
 * project is opened again says nothing a reader can act on.
 *
 * Held in memory and started over when the room takes up a story, so a project
 * opened again counts what is happening now rather than everything that ever
 * went wrong.
 */
let watched = new Set<string>();

/**
 * Which recognition run each element batch belongs to, by the id of the record.
 *
 * One recognition is several asks, and the parts after the first must not write
 * over the words a part before them already wrote: they hold their descriptions
 * for the merge instead. A run only means anything while this window is reading
 * it — a batch from another day carries no run and is read the way it always
 * was — so this is memory alone, and it is cleared with the story.
 */
let jobRun = new Map<string, string>();

/** Takes these records in as ones the room is watching, while they are out. */
function watching(records: StoryJobRecord[]): void {
  for (const record of records) {
    if (isRunning(record.status)) watched.add(record.id);
  }
}

/**
 * The places a batch being handed over is asking for, named by story and place.
 *
 * Read only while an ask is on its way, which is the one moment the jobs list
 * cannot say that a place is already being asked for.
 */
let handingOver = new Set<string>();

let pollTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The trouble a look last reported, so that a look which keeps failing at the
 * same thing says it once.
 *
 * A look comes every second and a half while a batch is out, and the local
 * process being unreachable is not fifteen pieces of news a minute. Held by
 * the reason itself: one that changes is a different trouble and is said, and
 * a look that gets through clears it.
 */
let lookTrouble: string | null = null;

/** Says why a look failed, once per reason, and never twice in a row. */
function sayLookTrouble(reason: string): void {
  if (reason === lookTrouble) return;
  lookTrouble = reason;
  toast("error", i18n.t("story:jobs.lookFailed", { reason }));
}

/** The same, for a failure in words of its own. */
function sayLookProblem(problem: unknown): void {
  sayLookTrouble(errorText(problem).message);
}

/** One part of a telling's elements reading: `elements:1`, `elements:2`… */
const ELEMENT_PART = /^elements:(\d+)$/;

function partOf(record: StoryJobRecord): number {
  const found = record.items
    .map((item) => ELEMENT_PART.exec(item.id))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]));
  return found.length === 0 ? Number.MAX_SAFE_INTEGER : Math.min(...found);
}

/**
 * The names an earlier part of the same recognition already described.
 *
 * A part after the first holds its words for the merge rather than writing
 * them: its answer is still the part's own, but the description the element
 * keeps is the one the merge writes from every part's words together. Parts
 * asked for outside a run — a retry, or a batch from an older session — carry
 * no run and are read as they always were.
 */
function heldDescriptionKeys(
  jobs: StoryJobRecord[],
  record: StoryJobRecord,
): Set<string> | undefined {
  const run = jobRun.get(record.id);
  if (run === undefined) return undefined;
  const at = partOf(record);
  const keys = new Set<string>();
  for (const job of jobs) {
    if (job.id === record.id || jobRun.get(job.id) !== run) continue;
    if (partOf(job) >= at) continue;
    for (const item of job.items) {
      if (item.status !== "succeeded" || ELEMENT_PART.exec(item.id) === null) {
        continue;
      }
      const read = readElementsAnswer(item.text ?? "");
      for (const draft of read.drafts ?? []) {
        keys.add(elementKey(draft.kind, draft.name));
      }
    }
  }
  return keys.size === 0 ? undefined : keys;
}

export const useStoryJobStore = create<StoryJobState>()((set, get) => {
  /**
   * Reads what has come home of a batch into the document, whether it just
   * landed or landed while the app was closed.
   *
   * Read as the batch runs rather than only once it ends: a batch of drawings
   * comes home one picture at a time, and each one is shown as it lands rather
   * than the whole lot at the end. A look that brought answers for several
   * batches reloads the project once for all of them, and for a reason: the
   * assets a batch filed arrived on the server's side of the document, and a
   * command that points at one of them is refused until this client has been
   * told about it. An answer of words — a cast, an outline, a board — names no
   * new file and moved nothing on the server, so it is written onto the
   * document the reader already holds rather than reading the project back
   * whole for every piece that comes home.
   */
  const readAnswersNow = async (records: StoryJobRecord[]): Promise<void> => {
    // Oldest first, though the room lists batches newest first: a batch asked
    // for later than another is the newer word on the places both of them
    // answered for, so reading them in the order they were asked for is what
    // leaves the newest one standing. Turned round before the sort, so that
    // two batches asked for in the same breath — a retry a moment after the
    // ask it retries — are read in the order the room listed them.
    const inOrder = [...records]
      .reverse()
      .sort((one, other) => one.createdAt.localeCompare(other.createdAt));
    const waiting = inOrder.flatMap((record) => {
      // An answer already read into the story is not read into it a second
      // time, whatever it says: the reader has had it, and what they have said
      // to the story since — a description rewritten, an element added or
      // dropped — is what reading it again would write over.
      // A revision is a proposal the reader applies from its own preview: a
      // look never writes it in, and it stays unread until that preview is
      // settled, so the proposal survives a reload.
      if (
        record.kind === "outlineRevision" &&
        record.items.some((item) => item.status === "succeeded")
      ) {
        return [];
      }
      if (record.readAt !== undefined) return [];
      const known = readIn.get(record.id) ?? {
        pieces: new Set<string>(),
        applied: 0,
        endingSaid: false,
        refusalSaid: false,
      };
      readIn.set(record.id, known);
      const fresh = record.items.filter(
        (item) => item.status === "succeeded" && !known.pieces.has(item.id),
      );
      const previewed =
        (get().outlineMode === "preview" && hasOutlineAnswer(record)) ||
        (get().boardMode === "preview" && hasBoardAnswer(record));
      // A readable answer belongs to the canvas until its diff is accepted or
      // dismissed. A later poll must not mark it read merely because its pieces
      // were already inspected by the first one.
      if (previewed && fresh.length === 0) return [];
      const ending = !isRunning(record.status);
      // A batch still going with nothing new to write has nothing to say; one
      // that has ended is seen to even with nothing new in it, since the
      // record itself is still owed the note that its answer is in.
      if (fresh.length === 0 && !ending) return [];
      return [{ record, known, fresh, ending }];
    });
    if (waiting.length === 0) return;
    // A piece that came home with files is a drawing, a voice or a film filed
    // on the server, and the document the reader holds has not heard of those
    // files or of the revision they moved. Only then is the project read back:
    // what is written has nothing to learn from the server, and reading it
    // again for every written piece is a whole document decoded per answer.
    const filedFiles = waiting.some(({ fresh }) =>
      fresh.some((item) => (item.assetIds?.length ?? 0) > 0),
    );
    if (filedFiles) {
      // What the answers are written onto has to be the document as it stands,
      // so anything still waiting to be saved goes first: a reload would read
      // the server's copy over whatever the reader typed a moment ago. A save
      // that cannot land leaves the answers on their records for the next look
      // rather than losing the reader's work to read them in.
      if (!(await saveEverything())) return;
      try {
        if (!(await useProjectStore.getState().reload())) {
          // A change made between the save settling and the read keeps the
          // document. The answers are on the records and are read in by the
          // next look, once what is waiting has gone out.
          sayLookTrouble(saveTrouble().message);
          return;
        }
        lookTrouble = null;
      } catch (problem) {
        // The project could not be read again, so nothing can be written into
        // it just now. The answers are on the records and are read in by the
        // next look — and by the room the next time it stands up. Said once,
        // because the next look is a second and a half away.
        sayLookProblem(problem);
        return;
      }
    }
    set({
      applying: [...get().applying, ...waiting.map(({ record }) => record.id)],
    });
    // Answers that were read as prose rather than as the shape they were asked
    // for are asked again below, after this look has written what it could.
    const repairs = new Map<
      string,
      { kind: StoryJobKind; model: string; items: StoryJobItemDraft[] }
    >();
    try {
      const settled: string[] = [];
      for (const { record, known, fresh, ending } of waiting) {
        let heldForPreview = false;
        if (fresh.length > 0) {
          const previewOutline =
            get().outlineMode === "preview" && hasOutlineAnswer(record);
          const previewBoard =
            get().boardMode === "preview" && hasBoardAnswer(record);
          const report = applyJobResults(
            { ...record, items: fresh },
            {
              holdDescriptionKeys: heldDescriptionKeys(get().jobs, record),
              previewOutline,
              previewBoard,
            },
          );
          heldForPreview = (report.previewed ?? 0) > 0;
          if (report.unreadable !== undefined && report.unreadable.length > 0) {
            const story = useProjectStore
              .getState()
              .moka?.stories?.find((held) => held.id === record.storyId);
            if (story !== undefined) {
              for (const entry of report.unreadable) {
                const planned = planAnswerRepair(story, record, entry);
                if (planned === undefined) continue;
                const key = `${record.kind}:${record.model}`;
                const group = repairs.get(key) ?? {
                  kind: record.kind,
                  model: record.model,
                  items: [],
                };
                group.items.push(planned);
                repairs.set(key, group);
              }
            }
          } else if (report.applied > 0) {
            // A whole answer for these places: a later failure starts its
            // repairs from the beginning rather than from the last ask's count.
            for (const item of record.items) {
              if (
                item.target.kind === "outline" ||
                item.target.kind === "elements"
              ) {
                forgetAnswerRepair(record.storyId, item.target.kind, item.id);
              }
            }
          }

          if (report.refused === true) {
            // The document would not take it, so it is not in: nothing of the
            // answer is written down about it and the next look asks again. The
            // reason is said once — a look comes every second and a half, and a
            // reader does not need the same refusal fifteen times a minute.
            if (!known.refusalSaid) {
              known.refusalSaid = true;
              toast("error", report.notes.join(" "));
            }
            continue;
          }
          if (known.refusalSaid) known.refusalSaid = false;
          for (const item of fresh) known.pieces.add(item.id);
          known.applied += report.applied;
          if (report.notes.length > 0) toast("info", report.notes.join(" "));
        }
        const starting = ending && artSetStarting(record);
        // A set of drawings that came home short is closed with what did
        // arrive, so the place offers the choice instead of waiting forever
        // for a drawing nobody is making.
        if (ending && !starting) settlePendingArt(record, inOrder);
        if (ending && !known.endingSaid) {
          known.endingSaid = true;
          const failedItems = record.items.filter(
            (item) => item.status === "failed",
          );
          if (known.applied > 0) {
            toast(
              "success",
              i18n.t("story:jobs.done", { count: known.applied }),
            );
          }
          if (failedItems.length > 0) {
            const story = useProjectStore
              .getState()
              .moka?.stories?.find((held) => held.id === record.storyId);
            const trouble = failedTrouble(failedItems, record);
            // A batch that lost every piece to a missing voice is repaired on
            // the character cards the voices are written on — a step back
            // into the telling, not a page of Settings — and one that lost
            // every piece for want of a recording the same way: the row the
            // recording is picked on is on those cards too.
            const voiceless = failedItems.every(
              (item) => item.errorCode === "MODEL_VOICE_REQUIRED",
            );
            const unreferenced = failedItems.every(
              (item) => item.errorCode === "MODEL_REFERENCE_AUDIO_REQUIRED",
            );
            // A split's piece is not a place that can be asked for again on its
            // own: asking again means reading the manuscript from a window that
            // only the step knows. The step says so itself, so no retry is
            // offered over the top of it.
            const split = failedItems.some((item) =>
              item.id.startsWith("outline:split:"),
            );
            toast(
              "error",
              voiceless
                ? i18n.t("story:jobs.voiceMissing")
                : unreferenced
                  ? i18n.t("story:jobs.referenceMissing")
                  : trouble.message,
              voiceless
                ? {
                    label: i18n.t("story:jobs.voiceMissingGo"),
                    go: () => goToVoices(record, failedItems),
                  }
                : unreferenced
                  ? {
                      label: i18n.t("story:jobs.referenceMissingGo"),
                      go: () => goToVoices(record, failedItems),
                    }
                  : trouble.blockedByConfiguration === true
                    ? {
                        // Every one of them failed at its own model, and a batch
                        // is one step's worth of one capability, so the first
                        // failure names the page that holds the fix.
                        label: i18n.t("story:jobs.openSettings"),
                        go: () =>
                          useModelStore
                            .getState()
                            .openSettings(failedItems[0].capability),
                      }
                    : story === undefined || split
                      ? undefined
                      : {
                          label: i18n.t("story:jobs.retryFailed"),
                          go: () => void retryFailed(story, record),
                        },
              trouble.detail,
            );
          }
        }
        if (ending && !starting && !heldForPreview) settled.push(record.id);
      }
      // A batch is written down as read only once what it answered is really
      // in the story: nothing of this look's may still be waiting to be saved,
      // or the note would outlive the change it is about — no room reads that
      // batch again, and an answer lost that way is lost for good. A save that
      // cannot land leaves the note for the next look, which sees the batch as
      // it stands.
      if (settled.length > 0 && (await saveEverything())) {
        await markRead(settled);
      }
    } finally {
      const finished = new Set(waiting.map(({ record }) => record.id));
      set({ applying: get().applying.filter((id) => !finished.has(id)) });
    }
    // The answers that could not be read are asked for again now that what
    // could be written is in — one ask per model, as the first ones were.
    for (const group of repairs.values()) {
      if (group.items.length === 0) continue;
      const storyId = get().storyId;
      if (storyId === null) return;
      await get().start(storyId, group.kind, group.items, group.model);
    }
  };

  const readAnswers = (records: StoryJobRecord[]): Promise<void> =>
    oneReadingAtATime(() => readAnswersNow(records));

  /** Puts a record where it belongs: newest first, replacing an older copy. */
  const integrate = (record: StoryJobRecord): void => {
    const held = get().jobs;
    const at = held.findIndex((job) => job.id === record.id);
    const jobs =
      at === -1
        ? [record, ...held]
        : held.map((job) => (job.id === record.id ? record : job));
    // A batch that has settled is no longer one this room is waiting to see
    // stop, whichever way it ended.
    const cancelling = isRunning(record.status)
      ? get().cancelling
      : get().cancelling.filter((id) => id !== record.id);
    set({ jobs, cancelling });
  };

  /**
   * Writes down that these batches' answers are in their story.
   *
   * One ask each, and a shrug at an ask that cannot be made: a note that does
   * not land leaves the record unread, which the next look sees and tries
   * again — the one thing worse than saying it twice is not saying it at all.
   */
  const markRead = async (ids: string[]): Promise<void> => {
    for (const id of ids) {
      try {
        integrate(await storyApi.readIn(id));
        lookTrouble = null;
      } catch (problem) {
        // Said again by the next look, which is where the note is retried —
        // and said out loud the first time it fails, since a note that does
        // not land is a batch the room will read into the story a second time.
        sayLookProblem(problem);
      }
    }
  };

  const schedulePoll = (delay: number): void => {
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delay);
  };

  const pollOnce = async (): Promise<void> => {
    const { storyId } = get();
    if (storyId === null) {
      stopPolling();
      return;
    }
    try {
      const read = await storyApi.list(storyId);
      lookTrouble = null;
      watching(read);
      set({
        jobs: carriedOver(
          get().jobs,
          storyId,
          new Set(read.map((record) => record.id)),
        ),
      });
      for (const record of read) integrate(record);
      await readAnswers(read);
    } catch (problem) {
      // A poll that failed is a poll: the next one asks again, and a room that
      // has been closed has stopped asking anyway. What it is not is silent: a
      // process that has gone away would otherwise leave the room waiting for
      // answers that are never coming.
      sayLookProblem(problem);
    }
    // A room that has been left while the look was out has nothing to schedule.
    if (get().storyId !== storyId) return;
    const running = get().jobs.some((job) => isRunning(job.status));
    schedulePoll(running ? POLL_MS : IDLE_POLL_MS);
  };

  const startPolling = (): void => {
    schedulePoll(POLL_MS);
  };

  const stopPolling = (): void => {
    if (pollTimer === null) return;
    clearTimeout(pollTimer);
    pollTimer = null;
  };

  return {
    storyId: null,
    jobs: [],
    elementRun: null,
    outlineMode: "apply",
    boardMode: "apply",
    starting: false,
    error: null,
    applying: [],
    cancelling: [],
    ignored: [],

    async load(storyId, options) {
      set({
        outlineMode: options?.outline ?? "apply",
        boardMode: options?.board ?? "apply",
      });
      if (storyId === null) {
        get().reset();
        return;
      }
      // What was read in for another story says nothing about this one, and a
      // room reopened reads the whole story's batches again by design — the
      // batches it was watching with them, since the count of pieces that did
      // not come back is the room's own and starts from this reading.
      if (get().storyId !== storyId) {
        readIn = new Map<string, BatchRead>();
        watched = new Set<string>();
        jobRun = new Map<string, string>();
        clearDoctorAttempts();
        set({ cancelling: [], ignored: [] });
      }
      set({ storyId });
      try {
        const read = await storyApi.list(storyId);
        watching(read);
        set({ jobs: read, error: null });
        await readAnswers(read);
        // Even a room with nothing running keeps a slow look out for work an
        // agent started elsewhere; a running batch is looked at at the fast pace.
        startPolling();
      } catch (problem) {
        set({
          error: problem instanceof Error ? problem.message : String(problem),
        });
      }
    },

    async extractElements(story) {
      // A second press must neither write over the first reading nor schedule a
      // second merge beside it. This guard is synchronous, before the first
      // await, so a fast double click cannot pass it twice.
      if (get().elementRun !== null || kindRunning(get().jobs, "elements")) {
        return;
      }
      const pieces = chapterReadingWaves(
        story.chapters,
        storySplitChars(),
        chapterText,
      );
      const cut = pieces.length === 0 ? [[]] : pieces;
      const runId = newId();
      const partIds: string[] = [];
      set({
        elementRun: {
          storyId: story.id,
          runId,
          wave: 1,
          totalWaves: cut.length,
          merging: false,
        },
        error: null,
      });
      const ownsRun = () => get().elementRun?.runId === runId;
      const liveStory = () =>
        useProjectStore
          .getState()
          .moka?.stories?.find((held) => held.id === story.id);
      try {
        for (let index = 0; index < cut.length; index += 1) {
          if (!ownsRun()) return;
          const live = liveStory();
          if (live === undefined) return;
          set({
            elementRun: {
              storyId: story.id,
              runId,
              wave: index + 1,
              totalWaves: cut.length,
              merging: false,
            },
          });
          const record = await get().start(
            story.id,
            "elements",
            planElements(live, {
              pieces: cut[index] ?? [],
              ...(cut.length <= 1
                ? {}
                : { part: index + 1, total: cut.length }),
            }),
            undefined,
            runId,
          );
          if (record === null || !ownsRun()) return;
          if (cut.length > 1) partIds.push(record.id);
          const settled = await waitForJob(record.id);
          if (!ownsRun() || settled.status === "cancelled") return;
        }

        if (cut.length <= 1 || !ownsRun()) return;
        const final = get().jobs.find((job) => job.id === partIds.at(-1));
        const last = final?.items.find((item) => ELEMENT_PART.test(item.id));
        // Without the final part there is no complete set of descriptions to
        // merge. Earlier answers remain filed and can be read again explicitly.
        if (
          final === undefined ||
          last === undefined ||
          last.status !== "succeeded" ||
          (last.text ?? "").trim() === ""
        ) {
          return;
        }
        const reads = partIds.flatMap((id) => {
          const record = get().jobs.find((job) => job.id === id);
          return record === undefined ? [] : [record];
        });
        const repeats = collectElementRepeats(reads);
        if (repeats.length === 0) return;
        const live = liveStory();
        if (live === undefined) return;
        const merges = planElementMergeWaves(live, repeats);
        if (merges.length === 0) return;
        set({
          elementRun: {
            storyId: story.id,
            runId,
            wave: cut.length,
            totalWaves: cut.length,
            merging: true,
          },
        });
        await get().startWaves(story.id, "elements", merges);
      } catch (problem) {
        if (!ownsRun()) return;
        const said = errorText(problem);
        set({ error: said.message });
        toast("error", said.message, undefined, said.detail);
      } finally {
        if (ownsRun()) set({ elementRun: null });
      }
    },

    async start(storyId, kind, items, model, run) {
      // A place asked for twice at once is paid for twice: the second ask is
      // planned against a document the first has not finished saving, so it
      // carries the same description and the same reference as the first. The
      // pieces on their way are remembered by their own names, and one that is
      // already out is left to come home. Places beside it are unaffected.
      const asking = items.map((item) => `${storyId}:${jobKey(item.target)}`);
      if (asking.some((key) => handingOver.has(key))) return null;
      for (const key of asking) handingOver.add(key);
      set({ starting: true, error: null });
      try {
        // The server reads the document it holds when it is asked for a batch:
        // a story that is still only in this window is a story it has never
        // heard of, and a chapter written a moment ago is not there to be
        // asked about. So what is still waiting to be saved goes first.
        if (!(await saveEverything())) {
          set({ starting: false });
          const blocked = saveTrouble();
          toast("error", blocked.message, undefined, blocked.detail);
          return null;
        }
        // Read here rather than where a batch is planned: every ask is made
        // with the model the room is set to now, and the count it is asked to
        // run at now — a retry after either was changed is asked of what the
        // room says at the press. A caller naming a model asks of that one
        // instead, which is what a character's own voice does.
        const record = await storyApi.start(
          storyId,
          kind,
          items,
          model === undefined ? storyAskModel(kind) : model,
          storyParallel(),
        );
        if (run !== undefined) jobRun.set(record.id, run);
        // Watched from the asking whatever the record comes back as: a batch
        // the room asked for is the room's own news.
        watched.add(record.id);
        // A batch started for the story the room is showing: the list it is
        // put at the head of is that story's, whichever one it was.
        set({ storyId, jobs: [record, ...get().jobs], starting: false });
        startPolling();
        return record;
      } catch (problem) {
        set({ starting: false });
        if (isApiError(problem, "PROVIDER_NOT_CONFIGURED")) {
          toast("error", problem.message, {
            label: i18n.t("story:jobs.openSettings"),
            go: () => useModelStore.getState().openSettings(),
          });
        } else {
          const said =
            problem instanceof Error ? problem.message : String(problem);
          set({ error: said });
          // A refused ask says which of its pieces were wrong beside the one
          // line it is refused with; the toast keeps that list, so a reader is
          // told what to fix rather than only that the ask was turned down.
          const detail = issuesUnder(problem);
          if (detail !== undefined) toast("error", said, undefined, detail);
        }
        return null;
      } finally {
        for (const key of asking) handingOver.delete(key);
      }
    },

    async startWaves(storyId, kind, waves) {
      // One wave at a time, and the next only once the one before it has
      // settled: the batches share a room, and a wave that failed is not a
      // reason to lose the waves that have not been sent — what did not come
      // back is on its record, and the badge beside the step says so.
      for (const wave of waves) {
        if (wave.items.length === 0) continue;
        const record = await get().start(storyId, kind, wave.items, wave.model);
        if (record === null) return;
        await awaitSettled(record.id);
      }
    },

    async cancel(id) {
      // Said before the ask goes out: a press is answered where it was made,
      // not only once the far end has stopped. The record's own mark is written
      // when the batch settles, and every look until then would otherwise read
      // back a batch that says nothing has been asked of it.
      const held = get().cancelling;
      if (!held.includes(id)) set({ cancelling: [...held, id] });
      try {
        const record = await storyApi.cancel(id);
        integrate(record);
        await readAnswers([record]);
      } catch (problem) {
        set({ cancelling: get().cancelling.filter((jobId) => jobId !== id) });
        const said = errorText(problem);
        toast("error", said.message, undefined, said.detail);
      }
    },

    async adopt(id) {
      const record = await storyApi.get(id);
      integrate(record);
      await readAnswers([record]);
    },

    ignoreFailure(jobId, itemId) {
      const key = failureKey(jobId, itemId);
      if (get().ignored.includes(key)) return;
      set({ ignored: [...get().ignored, key] });
    },

    restoreFailure(jobId, itemId) {
      const key = failureKey(jobId, itemId);
      const held = get().ignored;
      if (!held.includes(key)) return;
      set({ ignored: held.filter((each) => each !== key) });
    },

    async markRevisionRead(id) {
      try {
        integrate(await storyApi.readIn(id));
        lookTrouble = null;
      } catch (problem) {
        // The next look retries the note; a revision that is not written down
        // as read is offered again, which is better than a proposal lost.
        sayLookProblem(problem);
      }
    },

    stopWatching() {
      stopPolling();
    },

    reset() {
      stopPolling();
      readIn = new Map<string, BatchRead>();
      watched = new Set<string>();
      jobRun = new Map<string, string>();
      handingOver = new Set<string>();
      lookTrouble = null;
      clearDoctorAttempts();
      set({
        storyId: null,
        jobs: [],
        elementRun: null,
        outlineMode: "apply",
        boardMode: "apply",
        starting: false,
        error: null,
        applying: [],
        cancelling: [],
        ignored: [],
      });
    },
  };
});

/**
 * Waits out one batch, whichever way it ends, and answers with it as it is.
 *
 * The room's own poll goes on looking the batch up all the same; this is the
 * asker's own wait, so that what comes next is not planned against a story the
 * answers have not been read into yet.
 */
export async function waitForJob(id: string): Promise<StoryJobRecord> {
  for (;;) {
    await useStoryJobStore.getState().adopt(id);
    const held = useStoryJobStore.getState().jobs.find((job) => job.id === id);
    if (held === undefined) {
      throw new Error(i18n.t("story:diag.jobs.batchGone", { id }));
    }
    if (!isRunning(held.status)) return held;
    await new Promise((settle) => setTimeout(settle, POLL_MS));
  }
}

/** The same wait, for a caller with nothing to do with the record after it. */
async function awaitSettled(id: string): Promise<void> {
  try {
    await waitForJob(id);
  } catch {
    // A batch that cannot be looked up cannot be waited on: the room's own
    // poll goes on asking, and what came back is read into the story then.
  }
}

/**
 * The drawing places a batch lost, one per place, with the set size it asked
 * for.
 *
 * A place asked for several drawings is one choice: asking again for only the
 * pieces that failed would draw into a set that is no longer whole, so the
 * place is asked for the whole set again. Places whose pieces did not name a
 * count are ordinary single drawings.
 */
function artTargetsWithCount(
  failed: StoryJobItem[],
): Array<{ target: StoryTarget; count: number }> {
  const held = new Map<string, { target: StoryTarget; count: number }>();
  for (const item of failed) {
    if (item.target.kind !== "elementArt" && item.target.kind !== "keyframeArt")
      continue;
    const key = jobKey(item.target);
    const count = item.copies ?? 1;
    const before = held.get(key);
    held.set(key, {
      target: item.target,
      count: Math.max(before?.count ?? 1, count),
    });
  }
  return [...held.values()];
}

/**
 * Asks again for the pieces of a batch that failed, planned from the story as
 * it stands now.
 *
 * Not the same ask twice: a description edited since the batch went out belongs
 * to the new ask, and so does a reference that has been redrawn. A manuscript's
 * part is the exception, and not really one: the part is the ask, and the file
 * it was cut from is the same file — planning it again would cut the manuscript
 * at edges the first ask did not use.
 */
export async function retryFailed(
  story: StoryDocument,
  job: StoryJobRecord,
): Promise<void> {
  const failed = job.items.filter(
    (item) => item.status === "failed" && !item.id.startsWith("outline:split:"),
  );
  if (failed.length === 0) return;
  // A revision is planned from the outline as it stands now: a chapter that
  // has moved on since the failed ask is revised against its latest words.
  if (job.kind === "outlineRevision") {
    for (const item of failed) {
      if (item.target.kind !== "outlineRevision") continue;
      const planned = planOutlineRevision(story, item.target.chapterId);
      if (planned === undefined) continue;
      const record = await useStoryJobStore
        .getState()
        .start(story.id, "outlineRevision", [planned]);
      if (record === null) return;
    }
    return;
  }
  // A place's ask is one piece per name however many of the old batch's pieces
  // failed: an act filmed in pieces that lost two of them is asked for again as
  // the act, and not as the same piece twice.
  // An element's drawings are asked of the model its card names, so a batch
  // that lost several of them is handed over as one ask per model rather than
  // all of them to the room's own.
  if (job.kind === "elementArt") {
    const targets = artTargetsWithCount(failed).flatMap(({ target, count }) =>
      target.kind === "elementArt"
        ? [
            {
              elementId: target.elementId,
              view: target.view,
              count,
              ...(target.variantId === undefined
                ? {}
                : { variantId: target.variantId }),
            },
          ]
        : [],
    );
    const waves = planElementArtWaves(story, targets);
    await askWaves(story.id, "elementArt", waves);
    return;
  }
  // A frame is drawn by the model its row names, so a batch that lost several
  // of them is handed over as one ask per model rather than all of them to the
  // step's own.
  if (job.kind === "keyframeArt") {
    const targets = artTargetsWithCount(failed).flatMap(({ target, count }) =>
      target.kind === "keyframeArt"
        ? [
            {
              chapterId: target.chapterId,
              actId: target.actId,
              keyframeId: target.keyframeId,
              count,
            },
          ]
        : [],
    );
    const waves = planKeyframeArtWaves(story, targets);
    await askWaves(story.id, "keyframeArt", waves);
    return;
  }
  // An act filmed by a model of its own is asked of that model again, and the
  // acts that share a model share a batch.
  if (job.kind === "actVideo") {
    const byChapter = new Map<string, string[]>();
    for (const item of failed) {
      if (item.target.kind !== "actVideo") continue;
      const held = byChapter.get(item.target.chapterId) ?? [];
      if (!held.includes(item.target.actId)) held.push(item.target.actId);
      byChapter.set(item.target.chapterId, held);
    }
    for (const [chapterId, actIds] of byChapter) {
      for (const wave of planActVideoWaves(story, chapterId, actIds)) {
        const record = await useStoryJobStore
          .getState()
          .start(story.id, "actVideo", wave.items, wave.model);
        if (record === null) return;
      }
    }
    return;
  }
  if (job.kind === "keyframeVideo") {
    const byAct = new Map<
      string,
      { chapterId: string; actId: string; keyframeIds: string[] }
    >();
    for (const item of failed) {
      if (item.target.kind !== "keyframeVideo") continue;
      const key = `${item.target.chapterId}:${item.target.actId}`;
      const held = byAct.get(key) ?? {
        chapterId: item.target.chapterId,
        actId: item.target.actId,
        keyframeIds: [],
      };
      if (!held.keyframeIds.includes(item.target.keyframeId)) {
        held.keyframeIds.push(item.target.keyframeId);
      }
      byAct.set(key, held);
    }
    for (const { chapterId, actId, keyframeIds } of byAct.values()) {
      for (const wave of planKeyframeVideoWaves(
        story,
        chapterId,
        actId,
        keyframeIds,
      )) {
        const record = await useStoryJobStore
          .getState()
          .start(story.id, "keyframeVideo", wave.items, wave.model);
        if (record === null) return;
      }
    }
    return;
  }
  const planned = failed.flatMap((item) => againFor(story, item));
  const items = [...new Map(planned.map((item) => [item.id, item])).values()];
  if (items.length === 0) return;
  for (const wave of spreadWaves(job.kind, items)) {
    const record = await useStoryJobStore
      .getState()
      .start(story.id, job.kind, wave.items, wave.model);
    if (record === null) return;
  }
}

/** One failed piece, as it is asked for the second time. */
function againFor(
  story: StoryDocument,
  item: StoryJobRecord["items"][number],
): StoryJobItemDraft[] {
  // A merge ask is its own piece: what failed is sent again with the words it
  // was asked with, since the parts' descriptions are the run's own and do not
  // need reading out of the cast a second time.
  if (item.id.startsWith(ELEMENT_MERGE_ID)) {
    return [
      {
        id: item.id,
        target: item.target,
        capability: item.capability,
        prompt: item.prompt,
        system: item.system,
      },
    ];
  }
  if (item.target.kind === "outline" && PART_ITEM.test(item.id)) {
    return [
      {
        id: item.id,
        target: item.target,
        capability: item.capability,
        prompt: item.prompt,
        system: item.system,
      },
    ];
  }
  return itemsForTargets(story, [item.target]);
}

/** An outline piece that answers for one place in the table, not for all. */
const PART_ITEM = /^outline:(?:rewrite:)?\d+$/;

/**
 * Asks again for one chapter that was written from a premise.
 *
 * A chapter cut from a manuscript is not written at all, so there is nothing
 * to ask for again: only the chapters the telling invented have a synopsis a
 * second answer could replace.
 */
export async function redoGeneratedChapter(
  story: StoryDocument,
  chapterIndex: number,
): Promise<void> {
  const item = planChapterRewrite(story, chapterIndex);
  if (item === undefined) {
    toast("info", i18n.t("story:outline.chapterGone"));
    return;
  }
  await useStoryJobStore.getState().start(story.id, "outline", [item]);
}

/**
 * The same, for asks that are several models' work but do not wait on each
 * other: one model's drawings are its own batch, and the next model's need not
 * sit idle until the first has finished painting.
 */
type StoryAskWaves = Array<{
  model: string | null;
  items: StoryJobItemDraft[];
}>;

async function askWaves(
  storyId: string,
  kind: StoryJobKind,
  waves: StoryAskWaves,
): Promise<string[]> {
  const start = useStoryJobStore.getState().start;
  const promised = waves.filter((wave) => wave.items.length > 0);
  if (promised.length === 0) {
    toast("info", i18n.t("story:jobs.nothingToAsk"));
    return [];
  }
  const setId = promised.some((wave) =>
    wave.items.some((item) => (item.copies ?? 1) > 1),
  )
    ? newId()
    : undefined;
  if (setId !== undefined) startingArtSets.add(setId);
  const records: string[] = [];
  let stopped = false;
  try {
    for (const wave of promised) {
      const items =
        setId === undefined
          ? wave.items
          : wave.items.map((item) =>
              (item.copies ?? 1) > 1 ? { ...item, setId } : item,
            );
      const record = await start(storyId, kind, items, wave.model);
      if (record === null) {
        stopped = true;
        break;
      }
      records.push(record.id);
    }
  } finally {
    if (setId !== undefined) startingArtSets.delete(setId);
  }
  if (stopped && setId !== undefined) {
    await useStoryJobStore.getState().load(storyId);
  }
  return records;
}

export function useStoryWavesAsk(): typeof askWaves {
  return askWaves;
}

/** Makes one place again, from the story as it stands now. */
export async function redoTarget(
  story: StoryDocument,
  target: StoryJobRecord["items"][number]["target"],
): Promise<void> {
  if (target.kind === "elementArt") {
    await askWaves(
      story.id,
      "elementArt",
      planElementArtWaves(story, [target]),
    );
    return;
  }
  if (target.kind === "keyframeArt") {
    await askWaves(
      story.id,
      "keyframeArt",
      planKeyframeArtWaves(story, [target]),
    );
    return;
  }
  if (target.kind === "actVideo") {
    for (const wave of planActVideoWaves(story, target.chapterId, [
      target.actId,
    ])) {
      const record = await useStoryJobStore
        .getState()
        .start(story.id, "actVideo", wave.items, wave.model);
      if (record === null) return;
    }
    return;
  }
  if (target.kind === "keyframeVideo") {
    for (const wave of planKeyframeVideoWaves(
      story,
      target.chapterId,
      target.actId,
      [target.keyframeId],
    )) {
      const record = await useStoryJobStore
        .getState()
        .start(story.id, "keyframeVideo", wave.items, wave.model);
      if (record === null) return;
    }
    return;
  }
  const items = itemsForTargets(story, [target]);
  if (items.length === 0) return;
  await useStoryJobStore
    .getState()
    .start(story.id, target.kind as StoryJobKind, items);
}

// -----------------------------------------------------------------------------
// What the room reads off the batches
// -----------------------------------------------------------------------------

/** How far along a set of pieces is, counted in pieces. */
export function piecesProgress(items: StoryJobItem[]): {
  done: number;
  total: number;
} {
  const done = items.filter((item) => !isRunning(item.status)).length;
  return { done, total: items.length };
}

/** The same, for a whole batch. */
export function jobProgress(job: StoryJobRecord): {
  done: number;
  total: number;
} {
  return piecesProgress(job.items);
}

/** The batch of this one kind a story has out just now, if it has one. */
export function kindJob(
  jobs: StoryJobRecord[],
  kind: StoryJobKind,
): StoryJobRecord | null {
  return jobs.find((job) => job.kind === kind && isRunning(job.status)) ?? null;
}

/** Whether a story has a batch of this one kind out just now. */
export function kindRunning(
  jobs: StoryJobRecord[],
  kind: StoryJobKind,
): boolean {
  return kindJob(jobs, kind) !== null;
}

/** Given a story's batches, only the ones working on this step. */
function forStep(
  jobs: StoryJobRecord[],
  storyId: string | null,
  step: StoryStep,
): StoryJobRecord[] {
  if (storyId === null) return [];
  return jobs.filter(
    (job) => job.storyId === storyId && STEP_OF_KIND[job.kind] === step,
  );
}

/**
 * What a step's badge stands on: the pieces it is short of, which batch says
 * so, and the reasons under the count.
 */
export interface StepFailure {
  failed: number;
  jobId: string;
  reasons: string[];
}

/** The batch a step's badge stands on, with the pieces still counted and put aside. */
export interface StepFailureDetail {
  job: StoryJobRecord;
  /** Failed pieces that are still counted. */
  failed: StoryJobItem[];
  /** Failed pieces the reader has put aside this session, in the order they failed. */
  putAside: StoryJobItem[];
}

/** The name a failure is put aside by: one piece of one batch. */
export function failureKey(jobId: string, itemId: string): string {
  return `${jobId}:${itemId}`;
}

/**
 * The pieces of a step that failed among the batches it is handed, and what
 * each of them said.
 *
 * The badge is this reading taken over the batches the room has watched
 * ({@link watchedStepFailure}); what a batch from before the room was looking
 * says is history, and history is not a count that stands over the step.
 *
 * The reasons travel with the count because the bubble over the badge is the
 * only place a step says why it is red: a reader who has to open the batch to
 * find out what went wrong will not.
 *
 * A piece that came back later is not a piece that has not come back: the
 * batches are read newest first, and a piece an answer names takes the
 * failures of that piece off the step with it. Asking again for what did not
 * come back is what the badge is for, and one that outlived the answer it
 * asked for would go on saying a step is short of pieces it holds.
 */
export function stepFailure(
  jobs: StoryJobRecord[],
  storyId: string | null,
  step: StoryStep,
): StepFailure | null {
  const detail = stepFailureDetail(jobs, storyId, step);
  if (detail === null) return null;
  return {
    failed: detail.failed.length,
    jobId: detail.job.id,
    reasons: failureReasons(detail.failed),
  };
}

/**
 * The same reading, with the batch and pieces kept whole for the panel the
 * badge opens.
 *
 * The batch is chosen exactly as the count chooses it — the newest one with a
 * piece still short — before anything is put aside. A failure put aside is not
 * a reason to reach further back and count a batch the badge was not standing
 * on; the panel shows that batch's pieces under two headings instead.
 */
export function stepFailureDetail(
  jobs: StoryJobRecord[],
  storyId: string | null,
  step: StoryStep,
  putAside: Iterable<string> = [],
): StepFailureDetail | null {
  const aside = new Set(putAside);
  const answered = new Set<string>();
  for (const job of forStep(jobs, storyId, step)) {
    const failed = job.items.filter(
      (item) => item.status === "failed" && !answered.has(item.id),
    );
    for (const item of job.items) {
      if (item.status === "succeeded") answered.add(item.id);
    }
    if (failed.length === 0) continue;
    return {
      job,
      failed: failed.filter((item) => !aside.has(failureKey(job.id, item.id))),
      putAside: failed.filter((item) => aside.has(failureKey(job.id, item.id))),
    };
  }
  return null;
}

/** The distinct things these failed pieces said, in the order they failed. */
function failureReasons(failed: StoryJobItem[]): string[] {
  return [
    ...new Set(
      failed
        .map((item) => failureText(item))
        .filter((said): said is string => said !== null),
    ),
  ];
}

/** Whether a place is being made just now, by whichever batch is making it. */
export function targetRunning(
  jobs: StoryJobRecord[],
  storyId: string | null,
  key: string,
): boolean {
  if (storyId === null) return false;
  return jobs.some(
    (job) =>
      job.storyId === storyId &&
      isRunning(job.status) &&
      job.items.some(
        (item) => jobKey(item.target) === key && isRunning(item.status),
      ),
  );
}

/**
 * Whether the piece kept under this name is out just now, by the name it keeps.
 *
 * A place is not always enough to name what is being made — a telling's
 * chapters are one table, and each chapter's own ask is a numbered piece of it
 * — so a step that asks for one chapter at a time reads the piece itself.
 */
export function pieceRunning(jobs: StoryJobRecord[], id: string): boolean {
  return jobs.some((job) =>
    job.items.some((item) => item.id === id && isRunning(item.status)),
  );
}

/** Whether a place a piece is being made for stands inside one act. */
function inAct(target: StoryTarget, chapterId: string, actId: string): boolean {
  return (
    (target.kind === "keyframeArt" ||
      target.kind === "keyframeVideo" ||
      target.kind === "actVideo" ||
      target.kind === "voice" ||
      target.kind === "lineVoice" ||
      target.kind === "music") &&
    target.chapterId === chapterId &&
    target.actId === actId
  );
}

/** One batch working inside an act, with the pieces of it that stand there. */
export interface ActRun {
  job: StoryJobRecord;
  items: StoryJobItem[];
}

/**
 * The batches working inside one act just now, each with the pieces of it that
 * stand there: a shot being drawn or filmed, the act's own clip, its lines, its
 * score.
 *
 * A batch stands in the act while any of its pieces there is still out, and in
 * the act beside it just the same, since one ask may reach across a board.
 * Nothing is folded together: two batches working in one act are two things the
 * reader is waiting on, each with a clock of its own.
 */
export function actRuns(
  jobs: StoryJobRecord[],
  chapterId: string,
  actId: string,
): ActRun[] {
  const runs: ActRun[] = [];
  for (const job of jobs) {
    if (!isRunning(job.status)) continue;
    const items = job.items.filter((item) =>
      inAct(item.target, chapterId, actId),
    );
    if (!items.some((item) => isRunning(item.status))) continue;
    runs.push({ job, items });
  }
  return runs;
}

/**
 * The batches writing one episode's own board just now.
 *
 * A board is one numbered piece per episode, so a batch stands here while that
 * episode's piece is still out — and the bar belongs to the episode rather than
 * to anything inside it, which is why it is read apart from the acts.
 */
export function boardRuns(
  jobs: StoryJobRecord[],
  chapterId: string,
): StoryJobRecord[] {
  return jobs.filter(
    (job) =>
      job.kind === "storyboard" &&
      isRunning(job.status) &&
      job.items.some(
        (item) =>
          item.target.kind === "storyboard" &&
          item.target.chapterId === chapterId &&
          isRunning(item.status),
      ),
  );
}

/** A story's batches, newest first, as the room shows them. */
export function useStoryJobs(storyId: string | null): StoryJobRecord[] {
  const jobs = useStoryJobStore((state) => state.jobs);
  const held = useStoryJobStore((state) => state.storyId);
  // The list keeps its identity between renders that read the same batches:
  // a step that derives sets from it can hold on to them across a page turned
  // or a card checked, rather than rebuild them for the same records.
  return useMemo(
    () =>
      storyId === null || held !== storyId
        ? []
        : jobs.filter((job) => job.storyId === storyId),
    [jobs, held, storyId],
  );
}

/**
 * The failures standing on one step, for the badge and the retry wording.
 *
 * Counted over the batches the room has watched and not over everything the
 * server holds: a step stays marked for a failure the room saw come home, and
 * a project opened again starts the count over. Failures the reader has put
 * aside are taken off the count, but the batch they belong to is still the one
 * the badge stands on.
 */
export function watchedStepFailure(
  jobs: StoryJobRecord[],
  storyId: string | null,
  step: StoryStep,
  putAside: Iterable<string> = [],
): StepFailure | null {
  const detail = stepFailureDetail(
    jobs.filter((job) => watched.has(job.id)),
    storyId,
    step,
    putAside,
  );
  if (detail === null || detail.failed.length === 0) return null;
  return {
    failed: detail.failed.length,
    jobId: detail.job.id,
    reasons: failureReasons(detail.failed),
  };
}

/** The same, for the step the room is showing: the badge's own reading. */
export function useStoryStepFailure(
  storyId: string | null,
  step: StoryStep,
): StepFailure | null {
  const jobs = useStoryJobs(storyId);
  const putAside = useStoryJobStore((state) => state.ignored);
  return watchedStepFailure(jobs, storyId, step, putAside);
}

/** The batch behind a step's badge, whole, for the panel it opens. */
export function useStoryStepFailureDetail(
  storyId: string | null,
  step: StoryStep,
): StepFailureDetail | null {
  const jobs = useStoryJobs(storyId);
  const putAside = useStoryJobStore((state) => state.ignored);
  return stepFailureDetail(
    jobs.filter((job) => watched.has(job.id)),
    storyId,
    step,
    putAside,
  );
}

/** Whether the place this key names is being made just now. */
export function useTargetRunning(storyId: string | null, key: string): boolean {
  const jobs = useStoryJobs(storyId);
  return targetRunning(jobs, storyId, key);
}

/** The batch a story is running just now, if it is running one. */
export function useRunningJob(storyId: string | null): StoryJobRecord | null {
  const jobs = useStoryJobs(storyId);
  return jobs.find((job) => isRunning(job.status)) ?? null;
}

/** Whether this room has asked a batch to stop and not yet seen it end. */
export function useStoryJobStopping(id: string | null): boolean {
  return useStoryJobStore((state) =>
    id === null ? false : state.cancelling.includes(id),
  );
}

/**
 * The one way a step's button asks for work.
 *
 * A step plans its pieces ({@link planOutline} and its sisters) and hands them
 * over; what happens next — the wait, the reading in, the toast when it cannot
 * start — is not the step's to tell. A button with nothing to ask for says so
 * rather than starting a batch that would come back empty.
 */
export function useStoryRun(): (
  storyId: string,
  kind: StoryJobKind,
  items: StoryJobItemDraft[],
) => Promise<void> {
  const start = useStoryJobStore((state) => state.start);
  return async (storyId, kind, items) => {
    if (items.length === 0) {
      toast("info", i18n.t("story:jobs.nothingToAsk"));
      return;
    }
    const waves = spreadWaves(kind, items);
    for (const wave of waves) {
      const record = await start(storyId, kind, wave.items, wave.model);
      if (record === null) return;
    }
  };
}

/**
 * One step's requests, gathered by the model each takes its turn with.
 *
 * A step's list is walked once per request rather than once per batch, so a
 * batch of ten chapters takes ten turns; the requests that land on one model
 * then travel as one batch, because the server's batch carries one model. The
 * pieces are cut to what a batch may carry.
 */
export function spreadWaves(
  kind: StoryJobKind,
  items: StoryJobItemDraft[],
): Array<{ model: string | null; items: StoryJobItemDraft[] }> {
  const groups = new Map<
    string,
    { model: string | null; items: StoryJobItemDraft[] }
  >();
  for (const item of items) {
    const model = storyAskModel(kind);
    const key = model ?? "";
    const group = groups.get(key) ?? { model, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap(({ model, items }) =>
    chunkWaves(items, MAX_ITEMS_PER_STORY_JOB).map((wave) => ({
      model,
      items: wave,
    })),
  );
}

/**
 * The same, for work that is several asks: a telling's lines read in the
 * voices of whoever speaks them, one model's worth of them at a time.
 */
export function useStoryWavesRun(): (
  storyId: string,
  kind: StoryJobKind,
  waves: Array<{ model: string | null; items: StoryJobItemDraft[] }>,
) => Promise<void> {
  const startWaves = useStoryJobStore((state) => state.startWaves);
  return async (storyId, kind, waves) => {
    const promised = waves.filter((wave) => wave.items.length > 0);
    if (promised.length === 0) {
      toast("info", i18n.t("story:jobs.nothingToAsk"));
      return;
    }
    await startWaves(storyId, kind, promised);
  };
}

/**
 * The same, for a step that planned more pieces than one batch may carry.
 *
 * A telling's whole cast or board can be asked for at once, and the server
 * refuses such a batch whole rather than half-running it. The list is cut at
 * the bound it refuses past and asked in waves, each taking the next model of
 * the place's list in its turn — the list read where each ask is made, so a
 * picker changed a moment ago is the one the first wave is asked of.
 *
 * A list that fits in one wave is one ask, placed as any other: nothing needs
 * sequencing until there is a second wave to wait for the first.
 */
export function useStoryBulkRun(): (
  storyId: string,
  kind: StoryJobKind,
  items: StoryJobItemDraft[],
) => Promise<void> {
  const start = useStoryJobStore((state) => state.start);
  const startWaves = useStoryJobStore((state) => state.startWaves);
  return async (storyId, kind, items) => {
    if (items.length === 0) {
      toast("info", i18n.t("story:jobs.nothingToAsk"));
      return;
    }
    const waves = spreadWaves(kind, items);
    if (waves.length === 1) {
      await start(storyId, kind, waves[0]!.items, waves[0]!.model);
      return;
    }
    await startWaves(storyId, kind, waves);
  };
}
