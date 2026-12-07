import { assetsApi } from "../../../api";
import type { StoryJobItem, StoryJobRecord } from "../../../api/story";
import type {
  DocumentCommand,
  StoryChapter,
  StoryDocument,
} from "../../../shared/domain/types";
import { i18n } from "../../../shared/i18n";
import {
  planManuscriptApplication,
  planOutlineApplication,
} from "../../story/jobs/outlineApplication";
import type { ManuscriptCut } from "../../story/jobs/split";
import {
  saveEverything,
  useStoryJobStore,
} from "../../story/stores/storyJobStore";
import { requestStoryProjection } from "../interactions/storyProjection";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";

interface ProposalBase {
  story: StoryDocument;
  chapters: StoryChapter[];
  notes: string[];
}

export interface JobOutlineProposal extends ProposalBase {
  kind: "job";
  jobId: string;
  items: StoryJobItem[];
}

export interface ManuscriptOutlineProposal extends ProposalBase {
  kind: "manuscript";
  cut: ManuscriptCut;
  sourceAssetId: string;
}

export type CanvasOutlineProposal =
  JobOutlineProposal | ManuscriptOutlineProposal;

/** Turns an externally or locally completed job into a preview, never a write. */
export function outlineProposalFromJob(
  story: StoryDocument,
  record: StoryJobRecord,
): JobOutlineProposal | null {
  if (record.kind !== "outline" || record.readAt !== undefined) return null;
  const items = record.items.filter(
    (item) =>
      item.target.kind === "outline" && !item.id.startsWith("outline:split:"),
  );
  if (!items.some((item) => item.status === "succeeded")) return null;
  const planned = planOutlineApplication(story, items);
  if (planned.read === 0) return null;
  return {
    kind: "job",
    jobId: record.id,
    items,
    story,
    chapters: planned.chapters,
    notes: planned.notes,
  };
}

/** A manuscript cut is likewise only a proposal until the reader accepts it. */
export function outlineProposalFromManuscript(
  story: StoryDocument,
  cut: ManuscriptCut,
): ManuscriptOutlineProposal {
  const planned = planManuscriptApplication(story, cut);
  return {
    kind: "manuscript",
    cut,
    sourceAssetId: planned.sourceAssetId,
    story,
    chapters: planned.chapters,
    notes: [],
  };
}

export interface ChapterDiffEntry {
  id: string;
  kind: "added" | "modified" | "deleted";
  index: number;
  before?: StoryChapter;
  after?: StoryChapter;
}

function comparable(chapter: StoryChapter): string {
  return JSON.stringify({
    title: chapter.title,
    synopsis: chapter.synopsis,
    targetDurationMs: chapter.targetDurationMs,
  });
}

/** Structural changes shown before any generated chapter reaches the story. */
export function diffChapters(
  before: StoryChapter[],
  after: StoryChapter[],
): ChapterDiffEntry[] {
  const oldById = new Map(before.map((chapter) => [chapter.id, chapter]));
  const newById = new Map(after.map((chapter) => [chapter.id, chapter]));
  const entries: ChapterDiffEntry[] = [];
  after.forEach((chapter, index) => {
    const held = oldById.get(chapter.id);
    if (held === undefined) {
      entries.push({ id: chapter.id, kind: "added", index, after: chapter });
    } else if (comparable(held) !== comparable(chapter)) {
      entries.push({
        id: chapter.id,
        kind: "modified",
        index,
        before: held,
        after: chapter,
      });
    }
  });
  before.forEach((chapter, index) => {
    if (!newById.has(chapter.id)) {
      entries.push({ id: chapter.id, kind: "deleted", index, before: chapter });
    }
  });
  return entries.sort((one, other) => one.index - other.index);
}

function currentStory(storyId: string): StoryDocument | undefined {
  return useProjectStore
    .getState()
    .moka?.stories?.find((story) => story.id === storyId);
}

function baseSignature(story: StoryDocument): string {
  return JSON.stringify({
    chapters: story.chapters,
    overview: story.overview,
    brief: story.brief,
  });
}

function commandsFor(
  proposal: CanvasOutlineProposal,
  story: StoryDocument,
): DocumentCommand[] {
  return proposal.kind === "job"
    ? planOutlineApplication(story, proposal.items).commands
    : planManuscriptApplication(story, proposal.cut).commands;
}

function reportSaveFailure(): void {
  const trouble = saveTrouble();
  useAppStore
    .getState()
    .pushToast("error", trouble.message, undefined, trouble.detail);
}

/**
 * Accepts a diff as one history step. A changed base is refused rather than
 * overwriting edits made while the answer was being read. The source file is
 * removed only after the accepted manuscript has really saved.
 */
export async function acceptCanvasOutlineProposal(
  proposal: CanvasOutlineProposal,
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
      .pushToast("error", i18n.t("editor:scriptPanel.proposalStale"));
    return false;
  }
  const commands = commandsFor(proposal, story);
  if (commands.length === 0) return false;
  if (
    execute(
      i18n.t("story:history.apply.outline"),
      commands,
      proposal.kind === "job" ? proposal.jobId : undefined,
    ) === null
  ) {
    return false;
  }
  if (!(await saveEverything())) {
    reportSaveFailure();
    return false;
  }

  if (proposal.kind === "manuscript") {
    try {
      const removed = await assetsApi.remove(proposal.sourceAssetId);
      useProjectStore
        .getState()
        .removeAssetEntry(proposal.sourceAssetId, removed);
    } catch (problem) {
      useAppStore.getState().pushToast(
        "error",
        i18n.t("story:outline.sourceKeepFailed", {
          reason: problem instanceof Error ? problem.message : String(problem),
        }),
      );
    }
  } else {
    await useStoryJobStore.getState().markRevisionRead(proposal.jobId);
  }
  if (canvasId !== undefined) {
    void requestStoryProjection(canvasId, story.id);
  }
  return true;
}

/** Dismissal changes only the job's read marker, never the story document. */
export async function dismissCanvasOutlineProposal(
  proposal: CanvasOutlineProposal,
): Promise<void> {
  if (proposal.kind === "job") {
    await useStoryJobStore.getState().markRevisionRead(proposal.jobId);
  }
}
