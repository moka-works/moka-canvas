import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyCommands,
  chapterCut,
  type MokaFile,
  type StoryDocument,
} from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useClipStore } from "../../clip/stores/clipStore";
import {
  assemblyCommands,
  importTimelineCommands,
  planAssembly,
} from "../../story/assembly";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  assembleAndFineCut,
  assembleAndPreview,
  defaultFineCutName,
  reassembleStoryCut,
  useAssemblyStore,
} from "./canvasAssembly";

const { assembleStory, importStoryToTimeline } = vi.hoisted(() => ({
  assembleStory: vi.fn(),
  importStoryToTimeline: vi.fn(),
}));

vi.mock("../../story/assembleStory", () => ({
  assembleStory,
  AssembleTrouble: class AssembleTrouble extends Error {
    readonly detail: string | undefined;
    constructor(message: string, detail?: string) {
      super(message);
      this.detail = detail;
    }
  },
}));

vi.mock("../../story/importTimeline", () => ({ importStoryToTimeline }));

const ids = storyIds();

const ASK = {
  canvasId: "canvas-1",
  storyId: ids.story,
  chapterId: ids.chapterFirst,
};

function storyOf(moka: MokaFile): StoryDocument {
  return moka.stories![0];
}

/** The document after one assembly of the first episode, cut and all. */
function assembledDocument(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const story = storyOf(moka);
  const made = assemblyCommands(
    story,
    moka,
    planAssembly(story, moka, ids.chapterFirst),
    { withSubtitles: true, timelineName: "cut" },
  );
  return applyCommands(moka, [
    ...made.commands,
    {
      type: "setStoryEdit",
      storyId: story.id,
      patch: {
        chapterCuts: [
          {
            chapterId: ids.chapterFirst,
            timelineId: made.timelineId,
            clipByAct: made.clipByAct,
          },
        ],
      },
    },
  ]).next;
}

function open(moka: MokaFile): void {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-canvas-assembly",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

beforeEach(() => {
  assembleStory.mockReset();
  importStoryToTimeline.mockReset();
  assembleStory.mockResolvedValue({
    timelineId: "timeline-cut",
    units: 2,
    seconds: "7.0",
  });
  importStoryToTimeline.mockReturnValue("timeline-copy");
  useAppStore.setState({ phase: "editing", toasts: [] });
  useClipStore.getState().setActiveTimeline(null);
  useHistoryStore.getState().clear();
  useAssemblyStore.getState().close();
  open(buildCanvasStoryMokaFile());
});

afterEach(() => {
  useAssemblyStore.getState().close();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useClipStore.getState().setActiveTimeline(null);
  vi.restoreAllMocks();
});

describe("the three things an assembly can be asked for", () => {
  it("assembles and opens the timeline the episode owns", async () => {
    const outcome = await assembleAndPreview(ASK, { withSubtitles: true });

    expect(assembleStory).toHaveBeenCalledTimes(1);
    expect(assembleStory).toHaveBeenCalledWith(ids.story, ids.chapterFirst, {
      withSubtitles: true,
    });
    expect(outcome).toEqual({ ok: true, timelineId: "timeline-cut" });
    expect(useClipStore.getState().activeTimelineId).toBe("timeline-cut");
    expect(useAppStore.getState().phase).toBe("clip");
    expect(useAssemblyStore.getState().ask).toBeNull();
    expect(importStoryToTimeline).not.toHaveBeenCalled();
  });

  it("assembles and copies the cut under the reader's default name", async () => {
    open(assembledDocument());
    const moka = useProjectStore.getState().moka!;
    const story = storyOf(moka);

    const outcome = await assembleAndFineCut(ASK, {
      withSubtitles: false,
      name: "",
    });

    expect(assembleStory).toHaveBeenCalledWith(ids.story, ids.chapterFirst, {
      withSubtitles: false,
    });
    expect(importStoryToTimeline).toHaveBeenCalledTimes(1);
    expect(importStoryToTimeline).toHaveBeenCalledWith(
      story,
      moka,
      story.chapters[0],
      "雨夜列车 · Episode 1 · Fine cut",
    );
    expect(outcome).toEqual({ ok: true, timelineId: "timeline-copy" });
  });

  it("names the copy the way the reader named it", async () => {
    open(assembledDocument());

    await assembleAndFineCut(ASK, {
      withSubtitles: true,
      name: "  第一集 精剪  ",
    });

    expect(importStoryToTimeline.mock.calls[0][3]).toBe("第一集 精剪");
  });

  it("re-assembles the episode's own cut and leaves the reader where they are", async () => {
    const outcome = await reassembleStoryCut(ASK, { withSubtitles: true });

    expect(assembleStory).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ ok: true, timelineId: "timeline-cut" });
    expect(importStoryToTimeline).not.toHaveBeenCalled();
    expect(useAppStore.getState().phase).toBe("editing");
    expect(useAssemblyStore.getState().ask).toBeNull();
  });

  it("says the whole of what a refusal said, and keeps the dialog open", async () => {
    const { AssembleTrouble } = await import("../../story/assembleStory");
    assembleStory.mockRejectedValue(
      new AssembleTrouble("The project could not be saved", "revision 3 → 4"),
    );

    const outcome = await assembleAndPreview(ASK, { withSubtitles: true });

    expect(outcome).toEqual({
      ok: false,
      reason: "The project could not be saved\nrevision 3 → 4",
    });
    expect(useAssemblyStore.getState().refusal).toBe(
      "The project could not be saved\nrevision 3 → 4",
    );
    expect(useAppStore.getState().phase).toBe("editing");
  });

  it("refuses a copy of an episode that has no cut, with the real reason", async () => {
    const outcome = await assembleAndFineCut(ASK, {
      withSubtitles: true,
      name: "",
    });

    expect(outcome.ok).toBe(false);
    expect(importStoryToTimeline).not.toHaveBeenCalled();
    if (outcome.ok === false) expect(outcome.reason).toContain("assembled");
  });

  it("names a fine-cut copy after the story and the episode", () => {
    expect(defaultFineCutName("雨夜列车", 2)).toBe(
      "雨夜列车 · Episode 2 · Fine cut",
    );
  });
});

describe("a fine-cut copy beside the story's own cut", () => {
  it("is left alone when the episode is assembled again", () => {
    let moka = assembledDocument();
    const story = storyOf(moka);
    const own = chapterCut(story, ids.chapterFirst)!;

    // The reader copies the cut and trims a clip on the copy.
    const copy = importTimelineCommands(
      story,
      moka,
      story.chapters[0],
      "Fine cut",
    );
    moka = applyCommands(moka, copy.commands).next;
    const copied = moka.timelines!.find((held) => held.id === copy.timelineId)!;
    copied.clips[0] = { ...copied.clips[0], durationMs: 1_111 };
    const kept = JSON.stringify(copied);

    // The telling moves on: the act's take is cut shorter.
    const moved = storyOf(moka);
    moved.chapters[0].acts[0].video.takes[0].outMs = 3_000;

    const again = assemblyCommands(
      moved,
      moka,
      planAssembly(moved, moka, ids.chapterFirst),
      {
        withSubtitles: true,
        ...(chapterCut(moved, ids.chapterFirst) === undefined
          ? {}
          : { cut: chapterCut(moved, ids.chapterFirst) }),
      },
    );
    const after = applyCommands(moka, again.commands).next;

    // The story writes its own cut again…
    expect(again.timelineId).toBe(own.timelineId);
    const ownAfter = after.timelines!.find(
      (held) => held.id === own.timelineId,
    )!;
    expect(ownAfter.clips.map((clip) => clip.durationMs)).not.toEqual(
      copied.clips.map((clip) => clip.durationMs),
    );
    // …and the copy still holds the clip the reader trimmed.
    expect(
      JSON.stringify(
        after.timelines!.find((held) => held.id === copy.timelineId),
      ),
    ).toBe(kept);
  });
});
