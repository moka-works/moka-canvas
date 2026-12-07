// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { projectsApi } from "../../../api";
import { ApiError } from "../../../api/client";
import { storyApi, type StoryJobRecord } from "../../../api/story";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import type { MokaFile } from "../../../shared/domain";
import { useModelStore } from "../../settings/modelStore";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { actVoiceScope, useVoiceBatchStore } from "../interactions/voiceBatch";
import { VoiceBatchDialog } from "./VoiceBatchDialog";

const ids = storyIds();

function project(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const story = moka.stories![0];
  const act = story.chapters[0].acts[0];
  act.keyframes[1].dialogue = [
    {
      id: "line-2",
      characterId: ids.partner,
      speaker: "周",
      text: "那就走回去吧。",
    },
  ];
  // One line already read, so the modes have something to leave alone.
  act.keyframes[0].voices = [
    {
      lineId: ids.lineFirst,
      text: "车已经停运了。",
      voice: "reader-voice",
      slot: {
        takes: [
          { assetIds: ["asset-old"], createdAt: "2026-01-01T00:00:00.000Z" },
        ],
      },
    },
  ];
  return moka;
}

function hydrate(moka: MokaFile): void {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-voice-dialog",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

/** A record that settled at once, so nothing is left waiting. */
function settledRecord(): StoryJobRecord {
  return {
    id: "job-1",
    projectId: "project-1",
    storyId: ids.story,
    kind: "voice",
    status: "succeeded",
    model: "reader-a",
    items: [],
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
  };
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
  useVoiceBatchStore.setState({
    ask: null,
    starting: false,
    refusal: null,
    jobs: {},
  });
  useModelStore.setState({ view: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("the dubbing dialog", () => {
  it("shows the plan grouped by model and starts one job on confirm", async () => {
    const moka = project();
    hydrate(moka);
    const canvasId = moka.canvas[0].id;
    useVoiceBatchStore.getState().open({
      canvasId,
      storyId: ids.story,
      scope: actVoiceScope(ids.chapterFirst, ids.act),
      mode: "missing",
    });

    const start = vi
      .spyOn(storyApi, "start")
      .mockResolvedValue(settledRecord());
    vi.spyOn(storyApi, "get").mockResolvedValue(settledRecord());
    vi.spyOn(storyApi, "readIn").mockResolvedValue(settledRecord());
    vi.spyOn(projectsApi, "applyCommands").mockResolvedValue({
      revision: 2,
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
    vi.spyOn(projectsApi, "current").mockImplementation(async () => ({
      root: "/tmp/moka-voice-dialog",
      moka: useProjectStore.getState().moka!,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    }));

    render(<VoiceBatchDialog />);

    // Only what is missing: the line already read is counted and left alone.
    expect(screen.getByTestId("voice-batch-lines")).toHaveTextContent("1 line");
    expect(screen.getByTestId("voice-batch-skipped-current")).toHaveTextContent(
      "1 line already has a current recording",
    );
    const groups = within(screen.getByTestId("voice-batch-groups"));
    expect(groups.getAllByRole("listitem")).toHaveLength(1);
    expect(groups.getByText("the deployment's default")).toBeTruthy();

    // The mode can be changed without anything being asked of a model.
    fireEvent.click(screen.getByTestId("voice-batch-mode-all"));
    expect(screen.getByTestId("voice-batch-lines")).toHaveTextContent(
      "2 lines",
    );
    expect(screen.getByTestId("voice-batch-all-note")).toHaveTextContent(
      "Everything again reads 2 lines",
    );
    expect(start).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("voice-batch-confirm"));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][0]).toBe(ids.story);
    expect(start.mock.calls[0][1]).toBe("voice");
    expect(start.mock.calls[0][2]).toHaveLength(2);
  });

  it("says the server's whole reason and starts nothing when it refuses", async () => {
    const moka = project();
    hydrate(moka);
    useVoiceBatchStore.getState().open({
      canvasId: moka.canvas[0].id,
      storyId: ids.story,
      scope: actVoiceScope(ids.chapterFirst, ids.act),
      mode: "all",
    });
    const start = vi.spyOn(storyApi, "start").mockRejectedValue(
      new ApiError({
        status: 422,
        code: "PROVIDER_NOT_CONFIGURED",
        message: "No speech model is configured",
        details: { capability: "speech" },
      }),
    );

    render(<VoiceBatchDialog />);
    fireEvent.click(screen.getByTestId("voice-batch-confirm"));

    await waitFor(() =>
      expect(screen.getByTestId("voice-batch-refused")).toBeTruthy(),
    );
    const refused = screen.getByTestId("voice-batch-refused");
    expect(refused).toHaveTextContent("No speech model is configured");
    expect(refused).toHaveTextContent("PROVIDER_NOT_CONFIGURED");
    expect(start).toHaveBeenCalledTimes(1);
    expect(Object.keys(useVoiceBatchStore.getState().jobs)).toEqual([]);
  });

  it("offers nothing to confirm when the mode leaves every line alone", () => {
    const moka = project();
    hydrate(moka);
    useVoiceBatchStore.getState().open({
      canvasId: moka.canvas[0].id,
      storyId: ids.story,
      scope: actVoiceScope(ids.chapterFirst, ids.act),
      mode: "changed",
    });

    render(<VoiceBatchDialog />);
    // One line was read with the words it has now and one was never read, so
    // "only what changed" has nothing to ask.
    expect(screen.getByTestId("voice-batch-empty")).toBeTruthy();
    expect(
      (screen.getByTestId("voice-batch-confirm") as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
