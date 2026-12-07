/**
 * The canvas's way into an assembly, and out of it into the cutting room.
 *
 * Three things are asked for here and they are not one thing with three
 * labels: laying the story's current takes onto the timeline the episode owns
 * and opening it; laying them down and copying that cut into one of the
 * reader's own naming that the next assembly never touches; and writing the
 * episode's own cut again. Each says what it does before it does it, and each
 * refuses with the reason rather than with a summary of one.
 *
 * Export is not here and does not belong here: the cutting room renders a
 * cut, and a canvas that could render one too would be a second path to the
 * same file with half the choices.
 */

import { create } from "zustand";

import type { CanvasId, TimelineId } from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useClipStore } from "../../clip/stores/clipStore";
import { importTimelineCommands } from "../../story/assembly";
import { AssembleTrouble, assembleStory } from "../../story/assembleStory";
import { importStoryToTimeline } from "../../story/importTimeline";
import { useAppStore } from "../stores/appStore";
import { useProjectStore } from "../stores/projectStore";

/** Which episode of which story, on which board, the dialog is about. */
export interface AssemblyAsk {
  canvasId: CanvasId;
  storyId: string;
  chapterId: string;
}

/** What an assembly did, or the whole of why it did nothing. */
export type AssemblyOutcome =
  { ok: true; timelineId: TimelineId } | { ok: false; reason: string };

interface AssemblyState {
  ask: AssemblyAsk | null;
  /** Whether the lines are written on the cut as a caption track. */
  withSubtitles: boolean;
  /** What the fine-cut copy will be called; the reader's to change. */
  fineCutName: string;
  busy: boolean;
  /** The whole of what was said when an assembly was refused; null otherwise. */
  refusal: string | null;
  open: (ask: AssemblyAsk) => void;
  close: () => void;
  setSubtitles: (on: boolean) => void;
  setFineCutName: (name: string) => void;
  setBusy: (busy: boolean) => void;
  setRefusal: (refusal: string | null) => void;
}

/**
 * What a fine-cut copy is called when nobody names it.
 *
 * The reader's own words come first: the story, the episode, and what the copy
 * is for — so a project holding several of them can be told apart at a glance.
 */
export function defaultFineCutName(
  storyName: string,
  chapterNumber: number,
): string {
  return i18n.t("editor:assemble.fineCut.defaultName", {
    name: storyName,
    chapter: chapterNumber,
  });
}

function defaultNameFor(ask: AssemblyAsk): string {
  const story = useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === ask.storyId);
  if (story === undefined) return "";
  const at = story.chapters.findIndex((held) => held.id === ask.chapterId);
  return defaultFineCutName(story.name, at + 1);
}

/** What the open dialog is about, kept per window rather than in the document. */
export const useAssemblyStore = create<AssemblyState>()((set) => ({
  ask: null,
  withSubtitles: true,
  fineCutName: "",
  busy: false,
  refusal: null,

  open(ask) {
    set({
      ask,
      withSubtitles: true,
      fineCutName: defaultNameFor(ask),
      busy: false,
      refusal: null,
    });
  },

  close() {
    set({ ask: null, busy: false, refusal: null });
  },

  setSubtitles(on) {
    set({ withSubtitles: on });
  },

  setFineCutName(name) {
    set({ fineCutName: name });
  },

  setBusy(busy) {
    set({ busy });
  },

  setRefusal(refusal) {
    set({ refusal });
  },
}));

/** The whole of what a refusal said, and nothing of it left out. */
function refusalOf(problem: unknown): string {
  const message = problem instanceof Error ? problem.message : String(problem);
  const detail =
    problem instanceof AssembleTrouble ? problem.detail : undefined;
  return [message, detail]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n");
}

function chapterNumber(ask: AssemblyAsk): number {
  const story = useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === ask.storyId);
  return (
    (story?.chapters.findIndex((held) => held.id === ask.chapterId) ?? -1) + 1
  );
}

function sayAssembled(ask: AssemblyAsk, units: number, seconds: string): void {
  useAppStore.getState().pushToast(
    "success",
    i18n.t("editor:assemble.assembled", {
      chapter: chapterNumber(ask),
      count: units,
      seconds,
    }),
  );
}

/**
 * Lays the story's current takes down and opens the timeline the episode owns.
 *
 * The cut that opens is the one the story itself owns, which is the one that
 * moves again the next time this episode is assembled — a preview, in the
 * plain sense of the word.
 */
export async function assembleAndPreview(
  ask: AssemblyAsk,
  options: { withSubtitles: boolean },
): Promise<AssemblyOutcome> {
  const store = useAssemblyStore.getState();
  store.setBusy(true);
  store.setRefusal(null);
  try {
    const made = await assembleStory(ask.storyId, ask.chapterId, {
      withSubtitles: options.withSubtitles,
    });
    sayAssembled(ask, made.units, made.seconds);
    useClipStore.getState().setActiveTimeline(made.timelineId);
    useAppStore.getState().setPhase("clip");
    useAssemblyStore.getState().close();
    return { ok: true, timelineId: made.timelineId };
  } catch (problem) {
    const reason = refusalOf(problem);
    useAssemblyStore.getState().setRefusal(reason);
    return { ok: false, reason };
  } finally {
    useAssemblyStore.getState().setBusy(false);
  }
}

/**
 * Lays the story's current takes down, then copies that cut into one of the
 * reader's own naming and opens the cutting room on it.
 *
 * The copy is a timeline like any other: nothing about it is written into the
 * telling, so the next assembly of this episode cannot walk over it.
 */
export async function assembleAndFineCut(
  ask: AssemblyAsk,
  options: { withSubtitles: boolean; name: string },
): Promise<AssemblyOutcome> {
  const store = useAssemblyStore.getState();
  store.setBusy(true);
  store.setRefusal(null);
  try {
    await assembleStory(ask.storyId, ask.chapterId, {
      withSubtitles: options.withSubtitles,
    });
    const moka = useProjectStore.getState().moka;
    const story = moka?.stories?.find((held) => held.id === ask.storyId);
    const chapter = story?.chapters.find((held) => held.id === ask.chapterId);
    if (moka === null || moka === undefined || story === undefined) {
      const reason = i18n.t("editor:assemble.storyGone");
      useAssemblyStore.getState().setRefusal(reason);
      return { ok: false, reason };
    }
    if (chapter === undefined) {
      const reason = i18n.t("editor:assemble.chapterGone");
      useAssemblyStore.getState().setRefusal(reason);
      return { ok: false, reason };
    }
    const name =
      options.name.trim() === ""
        ? defaultFineCutName(story.name, chapterNumber(ask))
        : options.name.trim();
    // Why a copy cannot be made is asked first, in full: the import itself
    // only answers with whether it landed, and its own toast says the rest.
    try {
      importTimelineCommands(story, moka, chapter, name);
    } catch (problem) {
      const reason = refusalOf(problem);
      useAssemblyStore.getState().setRefusal(reason);
      return { ok: false, reason };
    }
    const copied = importStoryToTimeline(story, moka, chapter, name);
    if (copied === null) {
      const reason = i18n.t("editor:assemble.fineCut.refused");
      useAssemblyStore.getState().setRefusal(reason);
      return { ok: false, reason };
    }
    useAssemblyStore.getState().close();
    return { ok: true, timelineId: copied };
  } catch (problem) {
    const reason = refusalOf(problem);
    useAssemblyStore.getState().setRefusal(reason);
    return { ok: false, reason };
  } finally {
    useAssemblyStore.getState().setBusy(false);
  }
}

/**
 * Writes the episode's own cut again, and nothing else.
 *
 * The clips the story laid down are taken back and laid again; a clip somebody
 * put on that timeline by hand stays where it is. The dialog says both before
 * this is pressed, and says what to do instead when the story's own clips have
 * been trimmed there.
 */
export async function reassembleStoryCut(
  ask: AssemblyAsk,
  options: { withSubtitles: boolean },
): Promise<AssemblyOutcome> {
  const store = useAssemblyStore.getState();
  store.setBusy(true);
  store.setRefusal(null);
  try {
    const made = await assembleStory(ask.storyId, ask.chapterId, {
      withSubtitles: options.withSubtitles,
    });
    sayAssembled(ask, made.units, made.seconds);
    useAssemblyStore.getState().close();
    return { ok: true, timelineId: made.timelineId };
  } catch (problem) {
    const reason = refusalOf(problem);
    useAssemblyStore.getState().setRefusal(reason);
    return { ok: false, reason };
  } finally {
    useAssemblyStore.getState().setBusy(false);
  }
}
