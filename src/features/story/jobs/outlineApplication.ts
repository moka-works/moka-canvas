import type { StoryJobItem } from "../../../api/story";
import { chapterTargetMs } from "../../../shared/domain/factories";
import { parseStoryJson } from "../../../shared/domain/parse/json";
import { parseChapter, parseOutline } from "../../../shared/domain/parse/story";
import {
  mergeChaptersAt,
  type ChapterWrite,
  type StoryChapterDraft,
} from "../../../shared/domain/story";
import type {
  DocumentCommand,
  StoryChapter,
  StoryDocument,
} from "../../../shared/domain/types";
import { i18n } from "../../../shared/i18n";
import type { ManuscriptCut } from "./split";

export interface OutlineReading {
  drafts?: StoryChapterDraft[];
  warnings: string[];
  error?: string;
}

/** Reads either a whole outline or one chapter, using the story's own parser. */
export function readOutlineAnswer(text: string): OutlineReading {
  const read = parseStoryJson(text);
  if (!read.ok) return { warnings: [], error: read.error };
  const many = parseOutline(read.value);
  if (many.ok) return { drafts: many.value, warnings: many.warnings };
  const one = parseChapter(read.value);
  if (one.ok) return { drafts: [one.value], warnings: one.warnings };
  return { warnings: [], error: one.error };
}

/** The place in the table an outline piece's answer belongs. */
const PART = /^outline:(?:rewrite:)?(\d+)$/;

function partAt(itemId: string): number {
  const part = PART.exec(itemId);
  return part === null ? 0 : Number(part[1]) - 1;
}

export interface OutlineApplication {
  /** The complete table the accepted answer would write. */
  chapters: StoryChapter[];
  /** Whether that table differs from the story's current one. */
  changed: boolean;
  /** How many successful pieces contributed chapters. */
  read: number;
  notes: string[];
  unreadable: Array<{ id: string; kind: "outline" }>;
  commands: DocumentCommand[];
}

/**
 * Reads outline answers into one proposed table without writing the story.
 *
 * The story room applies the returned command directly; the production canvas
 * shows a diff first and calls this same planner again when the reader accepts.
 */
export function planOutlineApplication(
  story: StoryDocument,
  items: Array<Pick<StoryJobItem, "id" | "target" | "status" | "text">>,
): OutlineApplication {
  const pieces = items.filter(
    (item) =>
      item.target.kind === "outline" &&
      // A manuscript split answers with boundaries, not chapter prose.
      !item.id.startsWith("outline:split:"),
  );
  const whole = pieces.some((item) => PART.exec(item.id) === null);
  const writes: ChapterWrite[] = [];
  const notes: string[] = [];
  const unreadable: OutlineApplication["unreadable"] = [];
  let read = 0;

  for (const item of pieces) {
    if (item.status !== "succeeded") continue;
    const answer = readOutlineAnswer(item.text ?? "");
    if (answer.drafts === undefined) {
      unreadable.push({ id: item.id, kind: "outline" });
      notes.push(i18n.t("story:jobs.unreadableAnswer", { at: item.id }));
      continue;
    }
    if (answer.warnings.length > 0) {
      notes.push(
        i18n.t("story:jobs.answerNotes", {
          at: item.id,
          notes: answer.warnings.join(" "),
        }),
      );
    }
    read += 1;
    const first = partAt(item.id);
    writes.push(
      ...answer.drafts.map((draft, index) => ({
        at: first + index,
        draft,
      })),
    );
  }

  const merged = mergeChaptersAt(story.chapters, writes, whole);
  const share = chapterTargetMs(story.brief.totalDurationMs, merged.length);
  const chapters = merged.map((chapter) =>
    chapter.targetDurationMs > 0
      ? chapter
      : { ...chapter, targetDurationMs: share },
  );
  const changed = JSON.stringify(chapters) !== JSON.stringify(story.chapters);
  return {
    chapters,
    changed,
    read,
    notes,
    unreadable,
    commands:
      read > 0 && changed
        ? [{ type: "setStoryChapters", storyId: story.id, chapters }]
        : [],
  };
}

export interface ManuscriptApplication {
  chapters: StoryChapter[];
  commands: DocumentCommand[];
  /** The source to remove only after the accepted document has saved. */
  sourceAssetId: string;
}

/**
 * Plans a manuscript cut as one undoable acceptance. The source stays linked
 * until this command is accepted; its file is never removed by planning.
 */
export function planManuscriptApplication(
  story: StoryDocument,
  cut: ManuscriptCut,
): ManuscriptApplication {
  const chapters = mergeChaptersAt(
    story.chapters,
    cut.chapters.map((draft, at) => ({ at, draft })),
    true,
  );
  const sourceAssetId = story.brief.sourceAssetId;
  if (sourceAssetId === undefined) {
    throw new Error(i18n.t("story:outline.splitNoSource"));
  }
  const patch: {
    sourceSplit?: boolean;
    sourceAssetId: null;
    sourceName: null;
  } = { sourceAssetId: null, sourceName: null };
  if (story.brief.sourceSplit !== true) patch.sourceSplit = true;
  const commands: DocumentCommand[] = [];
  if (cut.overview !== undefined) {
    commands.push({
      type: "setStoryOverview",
      storyId: story.id,
      overview: cut.overview,
    });
  }
  commands.push(
    { type: "updateStoryBrief", storyId: story.id, patch },
    { type: "setStoryChapters", storyId: story.id, chapters },
  );
  return { chapters, commands, sourceAssetId };
}
