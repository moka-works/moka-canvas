// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsView, StoryPreferences } from "../../../api";
import {
  createProject,
  createStoryBrief,
  executorKeyForNode,
} from "../../../shared/domain";
import { resetUiPrefs } from "../../../shared/prefs/prefsData";
import { redo, undo } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useEditorStore } from "../stores/editorStore";
import { useHistoryStore } from "../stores/historyStore";
import { useOpenCanvases } from "../stores/openCanvases";
import { useProjectStore } from "../stores/projectStore";
import { useModelStore } from "../../settings/modelStore";
import { createShortDrama } from "./script";

const fetchMock = vi.fn<typeof fetch>();

function settings(story: StoryPreferences): ModelsView {
  return {
    version: 1,
    revision: 1,
    models: [],
    defaults: {
      text: null,
      image: null,
      speech: null,
      music: null,
      video: null,
      asr: null,
    },
    preferences: {
      systemPrompt: "",
      reasoningEffort: "auto",
      image: { size: "1:1", quality: "auto", background: "", count: 1 },
      video: {
        seconds: 6,
        resolution: "720",
        generateAudio: true,
        watermark: false,
        mode: "auto",
        ratio: "16:9",
      },
      speech: {
        voice: "",
        format: "mp3",
        speed: 1,
        instructions: "",
        sampleRate: 22050,
        volume: 50,
        rate: 1,
        pitch: 1,
      },
      music: { format: "mp3", watermark: false },
      story,
    },
    secretStorage: "file",
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({ revision: 2, updatedAt: "2026-01-02T00:00:00.000Z" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  resetUiPrefs();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useModelStore.getState().reset();
  useAppStore.setState({ toasts: [], config: null });
  useEditorStore.getState().clearSelection();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-short-drama-test",
    moka: createProject("Test"),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
});

describe("new short drama", () => {
  it("creates linked documents with preference defaults and one real undo/redo", () => {
    useModelStore.setState({
      view: settings({
        splitChars: 12_000,
        totalDurationMs: 240_000,
        chapterMs: 90_000,
        aspect: "9:16",
        genre: "Mystery",
        style: "Watercolour",
      }),
    });

    const made = createShortDrama(null, "Night Train", "A missing passenger");
    expect(made).not.toBeNull();
    const project = useProjectStore.getState();
    const story = project.moka?.stories?.find(
      (held) => held.id === made?.storyId,
    );
    const canvas = project.moka?.canvas.find(
      (held) => held.id === made?.canvasId,
    );
    expect(story?.brief).toEqual({
      idea: "A missing passenger",
      totalDurationMs: 240_000,
      chapterMs: 90_000,
      aspect: "9:16",
      genre: "Mystery",
      style: "Watercolour",
    });
    expect(story?.chapters).toEqual([]);
    expect(canvas?.storyId).toBe(story?.id);
    expect(canvas?.nodes).toHaveLength(1);
    expect(canvas?.nodes[0]).toMatchObject({
      id: made?.nodeId,
      kind: "script",
      data: { storyId: story?.id },
    });
    expect(executorKeyForNode(canvas!.nodes[0])).toBeNull();
    expect(project.activeCanvasId).toBe(made?.canvasId);
    expect(useOpenCanvases.getState().ids).toContain(made?.canvasId);
    expect(useEditorStore.getState().selection).toEqual({
      nodeIds: [made?.nodeId],
      edgeIds: [],
    });
    expect(useEditorStore.getState().sidePanelTab).toBe("inspector");
    // Creation itself performs no read, model request, run, or story job.
    expect(fetchMock).not.toHaveBeenCalled();

    // openCanvas must not put a boundary above the creation entry.
    expect(undo()).toBe(true);
    expect(useProjectStore.getState().moka?.stories ?? []).toEqual([]);
    expect(
      useProjectStore
        .getState()
        .moka?.canvas.some((held) => held.id === made?.canvasId),
    ).toBe(false);
    expect(redo()).toBe(true);
    expect(
      useProjectStore
        .getState()
        .moka?.stories?.some((held) => held.id === made?.storyId),
    ).toBe(true);
    expect(
      useProjectStore
        .getState()
        .moka?.canvas.find((held) => held.id === made?.canvasId)
        ?.nodes.map((node) => node.id),
    ).toEqual([made?.nodeId]);
  });

  it("uses createStoryBrief's defaults when the configuration predates them", () => {
    useModelStore.setState({ view: settings({ splitChars: 12_000 }) });
    const made = createShortDrama(null, "Defaults", "An idea");
    const story = useProjectStore
      .getState()
      .moka?.stories?.find((held) => held.id === made?.storyId);
    expect(story?.brief).toEqual(createStoryBrief({ idea: "An idea" }));
  });

  it("publishes neither half when the combined command is rejected", () => {
    const before = useProjectStore.getState().moka;
    const historyBefore = useHistoryStore.getState().undoStack;
    const made = createShortDrama("missing-folder", "Rejected", "No writes");
    expect(made).toBeNull();
    expect(useProjectStore.getState().moka).toBe(before);
    expect(useProjectStore.getState().moka?.stories ?? []).toEqual([]);
    expect(useHistoryStore.getState().undoStack).toBe(historyBefore);
    expect(useProjectStore.getState().pending).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
