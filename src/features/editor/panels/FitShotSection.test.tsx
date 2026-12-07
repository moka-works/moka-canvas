// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { projectsApi } from "../../../api";
import type { MokaFile, ResourceEntry } from "../../../shared/domain/types";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { isBoundary, useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  projectVoice,
  voiceShotKey,
  type ShotVoiceFit,
} from "../interactions/voiceProjection";
import { FitShotSection } from "./FitShotSection";

const ids = storyIds();
const canvasIds = canvasStoryIds();
const T0 = "2026-01-01T00:00:00.000Z";

function reading(id: string, durationMs: number): ResourceEntry {
  return {
    id,
    name: `${id}.mp3`,
    path: `assets/voice/${id}.mp3`,
    mime: "audio/mpeg",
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

/** The fixture's first shot, two lines in a two-second window. */
function told(longestMs: number): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const frame = moka.stories![0]!.chapters[0]!.acts[0]!.keyframes[0]!;
  frame.dialogue = [
    {
      id: "line-a",
      characterId: ids.hero,
      speaker: "林",
      text: "车已经停运了。",
    },
    {
      id: "line-b",
      characterId: ids.hero,
      speaker: "林",
      text: "门也不开了。",
    },
  ];
  frame.voices = frame.dialogue.map((line) => ({
    lineId: line.id,
    text: line.text,
    voice: "",
    slot: { takes: [{ assetIds: [`said-${line.id}`], createdAt: T0 }] },
  }));
  moka.resources.voice.push(
    reading("said-line-a", longestMs),
    reading("said-line-b", 900),
  );
  return moka;
}

function fitOf(moka: MokaFile): ShotVoiceFit {
  return projectVoice(moka, moka.canvas[0])!.fits.get(
    voiceShotKey({
      chapterId: ids.chapterFirst,
      actId: ids.act,
      keyframeId: ids.frameFirst,
    }),
  )!;
}

function hydrate(moka: MokaFile) {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-fit",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

beforeEach(() => {
  useHistoryStore.getState().clear();
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(async (rev) => ({
    revision: rev + 1,
    updatedAt: T0,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("a shot's fit section", () => {
  it("says a reading that has to be sped up, and offers the length it needs", () => {
    const moka = told(1_200);
    hydrate(moka);
    render(<FitShotSection canvasId={moka.canvas[0].id} fit={fitOf(moka)} />);

    expect(screen.getByTestId("voice-fit-kind-frame-1").textContent).toBe(
      "The lines fit at up to 1.20× speed.",
    );
    expect(screen.getByTestId("voice-fit-suggested-frame-1").textContent).toBe(
      "Suggested shot length 2.4s (now 2.0s)",
    );
    expect(screen.getByText("车已经停运了。 — played at 1.20×")).toBeTruthy();
  });

  it("writes only the shot's length and leaves the video where it was", () => {
    const moka = told(3_000);
    hydrate(moka);
    render(<FitShotSection canvasId={moka.canvas[0].id} fit={fitOf(moka)} />);
    expect(screen.getByTestId("voice-fit-kind-frame-1").textContent).toBe(
      "A line still runs 1222 ms past its window.",
    );

    fireEvent.click(screen.getByTestId("voice-fit-apply-frame-1"));

    const after = useProjectStore.getState().moka!;
    expect(after.stories![0].chapters[0].acts[0].keyframes[0].durationMs).toBe(
      6_000,
    );
    const history = useHistoryStore.getState().undoStack;
    expect(history).toHaveLength(1);
    const [entry] = history;
    expect(isBoundary(entry)).toBe(false);
    if (isBoundary(entry)) return;
    expect(entry.forwardCommands).toEqual([
      {
        type: "updateStoryKeyframe",
        storyId: ids.story,
        chapterId: ids.chapterFirst,
        actId: ids.act,
        keyframeId: ids.frameFirst,
        patch: { durationMs: 6_000 },
      },
    ]);
    // The video made from the old length is still on the canvas, untouched.
    const video = after.canvas[0].nodes.find(
      (node) => node.id === canvasIds.actVideoNode,
    )!;
    expect(video.data).toEqual({ assetId: ids.actVideo });
  });

  it("offers nothing when every line already fits", () => {
    const moka = told(900);
    hydrate(moka);
    render(<FitShotSection canvasId={moka.canvas[0].id} fit={fitOf(moka)} />);

    expect(screen.getByTestId("voice-fit-kind-frame-1").textContent).toBe(
      "Every line fits the shot it is said in.",
    );
    expect(screen.queryByTestId("voice-fit-apply-frame-1")).toBeNull();
  });
});
