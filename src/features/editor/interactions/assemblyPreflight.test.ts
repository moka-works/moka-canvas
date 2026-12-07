import { describe, expect, it } from "vitest";

import {
  applyCommands,
  chapterCut,
  type MokaFile,
  type ResourceEntry,
  type StoryDocument,
} from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { assemblyCommands, planAssembly } from "../../story/assembly";
import { buildAssemblyPreflight, readAssembly } from "./assemblyPreflight";

const ids = storyIds();
const canvasIds = canvasStoryIds();
const T0 = "2026-01-01T00:00:00.000Z";

/** A file on the shelf, as the project measured it. */
function file(id: string, durationMs: number): ResourceEntry {
  return {
    id,
    name: `${id}.mp3`,
    path: `assets/voice/${id}.mp3`,
    mime: "audio/mpeg",
    bytes: 2048,
    createdAt: T0,
    updatedAt: T0,
    probe: {
      mime: "audio/mpeg",
      bytes: 2048,
      sha256: "1".repeat(64),
      durationMs,
    },
  };
}

function storyOf(moka: MokaFile): StoryDocument {
  return moka.stories![0];
}

/** The first line of the first shot, read aloud as `durationMs` of sound. */
function readFirstLine(moka: MokaFile, durationMs: number): void {
  const keyframe = storyOf(moka).chapters[0].acts[0].keyframes[0];
  const line = keyframe.dialogue[0];
  moka.resources.voice.push(file("asset-line-1", durationMs));
  keyframe.voices = [
    {
      lineId: line.id,
      text: line.text.trim(),
      voice: "",
      slot: { takes: [{ assetIds: ["asset-line-1"], createdAt: T0 }] },
    },
  ];
}

describe("what an assembly would do", () => {
  it("counts the units and the seconds from the plan the assembly is made of", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.units).toBe(2);
    expect(preflight.seconds).toBe(7);
    expect(preflight.canAssemble).toBe(true);
    expect(preflight.blockers).toEqual([]);
  });

  it("uses the story's current take and nothing else on the board", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.usedTakes).toEqual([
      {
        target: {
          kind: "actVideo",
          chapterId: ids.chapterFirst,
          actId: ids.act,
        },
        assetIds: [ids.actVideo, canvasIds.actVideoTail],
      },
    ]);
  });

  it("lists a production result the story is not using, and keeps it out of the film", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    // The board holds one card for the first piece of an act that was filmed
    // in two: the story is using the whole take, so the card's own file is not
    // what the film is made of.
    expect(preflight.unarchivedCanvasResults).toHaveLength(1);
    const [row] = preflight.unarchivedCanvasResults;
    expect(row.nodeId).toBe(canvasIds.actVideoNode);
    expect(row.label).toBe("Act video · part 1");
    expect(row.reason).toBe("This result has not been put into the story yet.");
    expect(preflight.usedTakes.flatMap((used) => used.assetIds)).not.toContain(
      "asset-not-in-the-story",
    );
  });

  it("lists a draft card as a draft", () => {
    const moka = buildCanvasStoryMokaFile();
    const image = moka.canvas[0].nodes.find((node) => node.kind === "image")!;
    image.story = { ...image.story!, mode: "draft" };

    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    const row = preflight.unarchivedCanvasResults.find(
      (held) => held.nodeId === image.id,
    );
    expect(row?.reason).toBe(
      "A draft card: a draft is never laid into the film.",
    );
  });

  it("says a line nobody has read is a warning, and still assembles", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.voiceWarnings.map((issue) => issue.kind)).toEqual([
      "lineMissing",
    ]);
    expect(preflight.voiceWarnings[0].reason).toContain("车已经停运了。");
    expect(preflight.canAssemble).toBe(true);
  });

  it("says a reading that outruns its shot is a warning, and still assembles", () => {
    const moka = buildCanvasStoryMokaFile();
    readFirstLine(moka, 4_000);

    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    const overrun = preflight.voiceWarnings.find(
      (issue) => issue.kind === "lineOverrun",
    );
    expect(overrun?.overMs).toBeGreaterThan(0);
    expect(overrun?.reason).toContain("past the window of its shot");
    expect(preflight.blockers).toEqual([]);
    expect(preflight.canAssemble).toBe(true);
  });

  it("says an unarchived candidate is never a blocker", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.unarchivedCanvasResults.length).toBeGreaterThan(0);
    expect(preflight.canAssemble).toBe(true);
  });

  it("blocks when there is nothing to assemble", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterSecond,
      moka.canvas[0],
    );

    expect(preflight.units).toBe(0);
    expect(preflight.canAssemble).toBe(false);
    expect(preflight.blockers.map((issue) => issue.kind)).toEqual([
      "nothingToAssemble",
    ]);
    expect(preflight.blockers[0].reason).toContain("no shot of this episode");
  });

  it("blocks when a file a take is made of is no longer in the project", () => {
    const moka = buildCanvasStoryMokaFile();
    moka.resources.videos = moka.resources.videos.filter(
      (held) => held.id !== canvasIds.actVideoTail,
    );

    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.units).toBe(1);
    expect(preflight.canAssemble).toBe(false);
    expect(preflight.blockers.map((issue) => issue.kind)).toEqual([
      "assetMissing",
    ]);
    expect(preflight.blockers[0].reason).toContain("no longer in the project");
    expect(preflight.missingMedia.map((issue) => issue.kind)).toContain(
      "assetMissing",
    );
  });

  it("blocks when a sound file the story holds a take for is gone", () => {
    const moka = buildCanvasStoryMokaFile();
    readFirstLine(moka, 1_000);
    moka.resources.voice = [];

    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
      moka.canvas[0],
    );

    expect(preflight.canAssemble).toBe(false);
    expect(preflight.blockers.map((issue) => issue.kind)).toEqual([
      "assetMissing",
    ]);
    expect(preflight.blockers[0].reason).toContain("sound file");
    // The absence is named as what it is, not also as an unmeasured reading.
    expect(preflight.voiceWarnings.map((issue) => issue.kind)).toEqual([]);
  });

  it("lists nothing unarchived when no board is handed in", () => {
    const moka = buildCanvasStoryMokaFile();
    const preflight = buildAssemblyPreflight(
      storyOf(moka),
      moka,
      ids.chapterFirst,
    );

    expect(preflight.unarchivedCanvasResults).toEqual([]);
  });
});

describe("what the episode's own cut already holds", () => {
  /** The document after one assembly of the first episode. */
  function assembled(): { moka: MokaFile; timelineId: string } {
    const moka = buildCanvasStoryMokaFile();
    const story = storyOf(moka);
    const plan = planAssembly(story, moka, ids.chapterFirst);
    const made = assemblyCommands(story, moka, plan, {
      withSubtitles: true,
      timelineName: "cut",
    });
    const next = applyCommands(moka, [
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
    return { moka: next, timelineId: made.timelineId };
  }

  it("says the cut is untouched when nothing has been done to it", () => {
    const { moka, timelineId } = assembled();
    const reading = readAssembly(storyOf(moka), moka, ids.chapterFirst, {
      canvas: moka.canvas[0],
      withSubtitles: true,
    });

    expect(reading.cut.timelineId).toBe(timelineId);
    expect(reading.cut.handClips).toBe(0);
    expect(reading.cut.trimmedClips).toBe(0);
    expect(reading.tracks.pictures).toBe(2);
    expect(reading.tracks.lines).toBe(1);
  });

  it("counts a clip the story laid down that has since been trimmed", () => {
    const { moka, timelineId } = assembled();
    const timeline = moka.timelines!.find((held) => held.id === timelineId)!;
    timeline.clips[0] = { ...timeline.clips[0], durationMs: 1_234 };

    const reading = readAssembly(storyOf(moka), moka, ids.chapterFirst, {
      canvas: moka.canvas[0],
      withSubtitles: true,
    });

    expect(reading.cut.trimmedClips).toBe(1);
    expect(reading.cut.handClips).toBe(0);
  });

  it("counts a clip somebody added by hand, which a re-assembly keeps", () => {
    const { moka, timelineId } = assembled();
    const timeline = moka.timelines!.find((held) => held.id === timelineId)!;
    const video = timeline.tracks.find((track) => track.kind === "video")!;
    timeline.clips.push({
      ...timeline.clips[0],
      id: "clip-by-hand",
      trackId: video.id,
      startMs: 9_000,
    });

    const reading = readAssembly(storyOf(moka), moka, ids.chapterFirst, {
      canvas: moka.canvas[0],
      withSubtitles: true,
    });

    expect(reading.cut.handClips).toBe(1);
    expect(reading.cut.trimmedClips).toBe(0);
  });

  it("counts what the cut would carry, from the same plan", () => {
    const moka = buildCanvasStoryMokaFile();
    readFirstLine(moka, 1_000);
    const story = storyOf(moka);
    const act = story.chapters[0].acts[0];
    moka.resources.music.push({
      ...file("asset-music", 5_000),
      path: "assets/music/asset-music.mp3",
    });
    act.music = {
      takes: [{ assetIds: ["asset-music"], createdAt: T0 }],
    };

    const reading = readAssembly(story, moka, ids.chapterFirst, {
      canvas: moka.canvas[0],
      withSubtitles: true,
    });

    expect(reading.tracks).toEqual({
      pictures: 2,
      voices: 1,
      music: 1,
      lines: 1,
    });
    expect(reading.preflight.usedTakes.map((used) => used.target.kind)).toEqual(
      ["actVideo", "lineVoice", "actMusic"],
    );
  });

  it("says nothing about a cut the project no longer holds", () => {
    const { moka } = assembled();
    moka.timelines = [];
    const reading = readAssembly(storyOf(moka), moka, ids.chapterFirst, {
      canvas: moka.canvas[0],
      withSubtitles: true,
    });

    expect(reading.cut).toEqual({
      timelineId: null,
      handClips: 0,
      trimmedClips: 0,
    });
    expect(chapterCut(storyOf(moka), ids.chapterFirst)).toBeDefined();
  });
});
