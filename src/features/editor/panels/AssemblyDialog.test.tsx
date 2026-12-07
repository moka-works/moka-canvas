// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";

import type { MokaFile } from "../../../shared/domain";
import { applyCommands } from "../../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { assemblyCommands, planAssembly } from "../../story/assembly";
import { useVoiceBatchStore } from "../interactions/voiceBatch";
import { useAssemblyStore } from "../interactions/canvasAssembly";
import { useEditorStore } from "../stores/editorStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { AssemblyDialog } from "./AssemblyDialog";

const { assembleAndPreview, assembleAndFineCut, reassembleStoryCut } =
  vi.hoisted(() => ({
    assembleAndPreview: vi.fn(),
    assembleAndFineCut: vi.fn(),
    reassembleStoryCut: vi.fn(),
  }));

vi.mock("../interactions/canvasAssembly", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../interactions/canvasAssembly")>()),
  assembleAndPreview,
  assembleAndFineCut,
  reassembleStoryCut,
}));

const ids = storyIds();
const canvasIds = canvasStoryIds();

const ASK = {
  canvasId: buildCanvasStoryMokaFile().canvas[0].id,
  storyId: ids.story,
  chapterId: ids.chapterFirst,
};

function hydrate(moka: MokaFile): void {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-assembly-dialog",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

/** The document after one assembly, with a story clip trimmed by hand. */
function assembledThenTrimmed(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const story = moka.stories![0];
  const made = assemblyCommands(
    story,
    moka,
    planAssembly(story, moka, ids.chapterFirst),
    { withSubtitles: true, timelineName: "cut" },
  );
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
  const timeline = next.timelines!.find((held) => held.id === made.timelineId)!;
  timeline.clips[0] = { ...timeline.clips[0], durationMs: 1_234 };
  return next;
}

async function openDialog(moka: MokaFile): Promise<void> {
  hydrate(moka);
  render(<AssemblyDialog />);
  act(() => useAssemblyStore.getState().open(ASK));
  await screen.findByTestId("assembly-dialog");
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useEditorStore.setState({ selection: { nodeIds: [], edgeIds: [] } });
  useVoiceBatchStore.getState().close();
  useAssemblyStore.getState().close();
  assembleAndPreview.mockReset();
  assembleAndFineCut.mockReset();
  reassembleStoryCut.mockReset();
});

afterEach(() => {
  cleanup();
  useAssemblyStore.getState().close();
  useVoiceBatchStore.getState().close();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  vi.restoreAllMocks();
});

describe("the assembly dialog", () => {
  it("says what the cut would carry, before anything is done", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    expect(screen.getByTestId("assembly-scope").textContent).toContain(
      "Episode 1 · 第一章 站台",
    );
    expect(screen.getByTestId("assembly-units").textContent).toBe("2 clips");
    expect(screen.getByTestId("assembly-seconds").textContent).toBe("runs 7 s");
    expect(screen.getByTestId("assembly-track-pictures").textContent).toBe(
      "2 picture clips",
    );
    expect(screen.getByTestId("assembly-track-voices").textContent).toBe(
      "0 readings",
    );
    expect(screen.getByTestId("assembly-track-music").textContent).toBe(
      "0 scores",
    );
    expect(screen.getByTestId("assembly-track-captions").textContent).toBe(
      "captions on, from 1 line",
    );
    expect(
      screen.getByTestId("assembly-used-actVideo-0").textContent,
    ).toContain("Act clip");
  });

  it("turns the caption track off when the reader says so", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    fireEvent.click(screen.getByTestId("assembly-subtitles"));

    expect(screen.getByTestId("assembly-track-captions").textContent).toBe(
      "captions off",
    );
  });

  it("lists a line nobody has read, with a hand that opens its dubbing", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    const warnings = screen.getByTestId("assembly-warnings");
    expect(warnings.textContent).toContain("This line has no recording yet");
    expect(warnings.textContent).toContain("车已经停运了。");

    fireEvent.click(
      screen.getByTestId(
        `assembly-warning-lineMissing-${ids.act}-${ids.frameFirst}-${ids.lineFirst}-go`,
      ),
    );

    const ask = useVoiceBatchStore.getState().ask;
    expect(ask?.scope).toEqual({
      kind: "line",
      chapterId: ids.chapterFirst,
      actId: ids.act,
      keyframeId: ids.frameFirst,
      lineId: ids.lineFirst,
    });
    expect(ask?.mode).toBe("missing");
    expect(screen.queryByTestId("assembly-dialog")).toBeNull();
  });

  it("lists a card whose result the story is not using, with a hand that opens it", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    const row = screen.getByTestId(
      `assembly-unarchived-${canvasIds.actVideoNode}`,
    );
    expect(row.textContent).toContain("Act video · part 1");
    expect(row.textContent).toContain("has not been put into the story yet");

    fireEvent.click(
      screen.getByTestId(`assembly-unarchived-${canvasIds.actVideoNode}-open`),
    );

    expect(useEditorStore.getState().selection.nodeIds).toEqual([
      canvasIds.actVideoNode,
    ]);
    expect(screen.queryByTestId("assembly-dialog")).toBeNull();
  });

  it("says why an episode cannot be assembled, and offers nothing to press", async () => {
    await openDialog(buildCanvasStoryMokaFile());
    act(() =>
      useAssemblyStore
        .getState()
        .open({ ...ASK, chapterId: ids.chapterSecond }),
    );

    const blockers = screen.getByTestId("assembly-blockers");
    expect(blockers.textContent).toContain("Nothing to assemble");
    expect(screen.getByTestId("assembly-preview")).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByTestId("assembly-finecut")).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByTestId("assembly-reassemble")).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("goes to the cards of an act when a picture is missing", async () => {
    const moka = buildCanvasStoryMokaFile();
    moka.resources.videos = moka.resources.videos.filter(
      (held) => held.id !== canvasIds.actVideoTail,
    );
    await openDialog(moka);

    fireEvent.click(
      screen.getByTestId(`assembly-blocker-assetMissing-${ids.act}-go`),
    );

    expect(useEditorStore.getState().selection.nodeIds).toEqual([
      canvasIds.actVideoNode,
    ]);
  });

  it("asks for the three different things with three different buttons", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    fireEvent.click(screen.getByTestId("assembly-preview"));
    expect(assembleAndPreview).toHaveBeenCalledWith(ASK, {
      withSubtitles: true,
    });
    expect(assembleAndFineCut).not.toHaveBeenCalled();
    expect(reassembleStoryCut).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("assembly-finecut"));
    expect(assembleAndFineCut).toHaveBeenCalledWith(ASK, {
      withSubtitles: true,
      name: "雨夜列车 · Episode 1 · Fine cut",
    });

    fireEvent.click(screen.getByTestId("assembly-reassemble"));
    expect(reassembleStoryCut).toHaveBeenCalledWith(ASK, {
      withSubtitles: true,
    });
  });

  it("says what a re-assembly replaces and what it keeps", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    expect(screen.getByTestId("assembly-reassemble-note").textContent).toBe(
      "Updates only the cut this episode owns: the clips the story laid down are replaced, and clips you added by hand are kept.",
    );
    expect(screen.queryByTestId("assembly-trimmed-note")).toBeNull();
  });

  it("says the story's own clips have been trimmed, and offers the copy instead", async () => {
    await openDialog(assembledThenTrimmed());

    expect(screen.getByTestId("assembly-trimmed-note").textContent).toContain(
      "no longer stands the way an assembly writes it",
    );

    fireEvent.click(screen.getByTestId("assembly-finecut-instead"));
    expect(assembleAndFineCut).toHaveBeenCalledWith(ASK, {
      withSubtitles: true,
      name: "雨夜列车 · Episode 1 · Fine cut",
    });
  });

  it("says the whole of what a refusal said", async () => {
    await openDialog(buildCanvasStoryMokaFile());
    act(() =>
      useAssemblyStore
        .getState()
        .setRefusal("The project could not be saved\nrevision 3 → 4"),
    );

    expect(screen.getByTestId("assembly-refused").textContent).toContain(
      "revision 3 → 4",
    );
  });

  it("closes on Escape without assembling anything", async () => {
    await openDialog(buildCanvasStoryMokaFile());

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByTestId("assembly-dialog")).toBeNull();
    expect(assembleAndPreview).not.toHaveBeenCalled();
    expect(assembleAndFineCut).not.toHaveBeenCalled();
    expect(reassembleStoryCut).not.toHaveBeenCalled();
  });
});
