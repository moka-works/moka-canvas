// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { projectsApi } from "../../../api";
import type { MokaFile } from "../../../shared/domain/types";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  measureOf,
  useVoiceFoldStore,
  voiceShotKey,
  voiceShotRow,
  type VoiceShotRef,
} from "../interactions/voiceProjection";
import { VoiceStatusRow } from "./VoiceStatusRow";

// Expanding asks the projection to adopt the cards it made; nothing here is
// about the server, so the tool call is answered in the test.
vi.mock("../interactions/storyProjection", () => ({
  requestStoryProjection: vi.fn(() => Promise.resolve(true)),
}));

const ids = storyIds();
const T0 = "2026-01-01T00:00:00.000Z";

const SHOT: VoiceShotRef = {
  chapterId: ids.chapterFirst,
  actId: ids.act,
  keyframeId: ids.frameFirst,
};

/** The fixture's telling, its first shot read once and rewritten once. */
function told(): MokaFile {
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
  frame.voices = [
    {
      lineId: "line-a",
      text: "车已经停运了。",
      voice: "",
      slot: { takes: [{ assetIds: ["said-a"], createdAt: T0 }] },
    },
    {
      lineId: "line-b",
      text: "门早关了。",
      voice: "",
      slot: { takes: [{ assetIds: ["said-b"], createdAt: T0 }] },
    },
  ];
  moka.resources.voice.push(
    {
      id: "said-a",
      name: "said-a.mp3",
      path: "assets/voice/said-a.mp3",
      mime: "audio/mpeg",
      createdAt: T0,
      updatedAt: T0,
      probe: {
        mime: "audio/mpeg",
        bytes: 2048,
        sha256: "1".repeat(64),
        durationMs: 2_400,
      },
    },
    {
      id: "said-b",
      name: "said-b.mp3",
      path: "assets/voice/said-b.mp3",
      mime: "audio/mpeg",
      createdAt: T0,
      updatedAt: T0,
      probe: {
        mime: "audio/mpeg",
        bytes: 2048,
        sha256: "2".repeat(64),
        durationMs: 900,
      },
    },
  );
  return moka;
}

function lineCards() {
  return useProjectStore
    .getState()
    .moka!.canvas[0].nodes.filter(
      (node) => node.story?.target.kind === "lineVoice",
    );
}

beforeEach(() => {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-voice-row",
    moka: told(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  useVoiceFoldStore.getState().reset();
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
  useVoiceFoldStore.getState().reset();
});

describe("a shot's voice row", () => {
  it("says how many lines were read, the longest reading and what moved", () => {
    const moka = useProjectStore.getState().moka!;
    const row = voiceShotRow(moka.stories![0], SHOT, measureOf(moka))!;
    render(<VoiceStatusRow canvasId={moka.canvas[0].id} row={row} />);

    expect(screen.getByTestId("voice-row-frame-1")).toBeTruthy();
    expect(screen.getByTestId("voice-row-recorded-frame-1").textContent).toBe(
      "2 of 2 lines recorded",
    );
    expect(screen.getByTestId("voice-row-longest-frame-1").textContent).toBe(
      "longest 2.4s",
    );
    expect(screen.getByTestId("voice-row-stale-frame-1").textContent).toBe(
      "1 line's words moved since it was read",
    );
    expect(screen.queryByTestId("voice-row-missing-frame-1")).toBeNull();
    // A folded shot is one row: no card was made for either line.
    expect(lineCards()).toEqual([]);
    expect(
      screen
        .getByTestId("voice-row-toggle-frame-1")
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("makes the line cards once, and takes none away when it folds again", () => {
    const moka = useProjectStore.getState().moka!;
    const row = voiceShotRow(moka.stories![0], SHOT, measureOf(moka))!;
    render(<VoiceStatusRow canvasId={moka.canvas[0].id} row={row} />);
    const toggle = screen.getByTestId("voice-row-toggle-frame-1");

    fireEvent.click(toggle);
    expect(lineCards()).toHaveLength(2);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Hide line cards");

    // Asking again shows the cards that exist rather than making a second set.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(lineCards()).toHaveLength(2);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(lineCards()).toHaveLength(2);
    expect(useProjectStore.getState().moka!.canvas[0].nodes.length).toBe(
      moka.canvas[0].nodes.length + 2,
    );
    expect(
      useVoiceFoldStore
        .getState()
        .isExpanded(moka.canvas[0].id, voiceShotKey(SHOT)),
    ).toBe(false);
  });
});
