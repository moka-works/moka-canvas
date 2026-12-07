// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { projectsApi } from "../../api";
import { agentApi } from "../../api/agent";
import { ApiError } from "../../api/client";
import type { ModelsView, ProtocolGroups } from "../../api/models";
import {
  segmentApi,
  type SegmentPreflight,
  type SegmentRepaintReport,
} from "../../api/segment";
import type {
  MokaFile,
  ResourceEntry,
  ResultSlot,
  WorkflowNode,
} from "../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../shared/domain/fixtures";
import { SegmentRepaintButton } from "./components/FrameActions";
import { SegmentRepaintDialog } from "./components/SegmentRepaintDialog";
import { useVideoPlayheads } from "./canvas/videoPlayhead";
import { useModelStore } from "../settings/modelStore";
import { useEditorStore } from "./stores/editorStore";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";

const T1 = "2026-01-01T00:00:01.000Z";

/** The video card the fixture links to the story as the act's own film. */
function filmCard(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.kind === "video" && node.story !== undefined,
  )!;
}

function slotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/** The files the act's place is showing now. */
function currentTakeOf(moka: MokaFile): string[] {
  const takes = moka.stories![0].chapters[0].acts[0].video.takes;
  return takes[takes.length - 1]?.assetIds ?? [];
}

/** One video model, whose declarations live in the protocol beside it. */
function viewWith(): ModelsView {
  return {
    version: 1,
    revision: 1,
    models: [
      {
        id: "videographer",
        category: "video",
        protocol: "videographerProtocol",
        url: "http://127.0.0.1:1/videos",
        model: "videographer",
        displayName: "Videographer",
        enabled: true,
        apiKey: { set: true, masked: "••••" },
      },
    ],
    defaults: {
      text: null,
      image: null,
      speech: null,
      music: null,
      video: "videographer",
      asr: null,
    },
    preferences: {} as ModelsView["preferences"],
    secretStorage: "unset",
  } as ModelsView;
}

function protocolsWith(features: Record<string, boolean | number>) {
  return {
    video: {
      videographerProtocol: {
        script: "videographer.lua",
        displayName: "Videographer",
        urlExample: "http://127.0.0.1:1/videos",
        features,
      },
    },
  } as ProtocolGroups;
}

/** What the preflight answers with before anything is spent. */
function answerFor(over: Partial<SegmentPreflight> = {}): SegmentPreflight {
  return {
    path: "cutAndRepaint",
    sourceAssetId: storyIds().actVideo,
    durationMs: 5_000,
    inMs: 1_000,
    outMs: 3_000,
    model: "videographer",
    keepsOriginalAudio: true,
    expectedOutputMs: 5_000,
    warnings: [],
    ...over,
  };
}

/** The complete new film the server files. */
function splicedFilm(id: string): ResourceEntry {
  return {
    id,
    name: "act-video-repainted.mp4",
    path: `assets/videos/${id}-00000000.mp4`,
    mime: "video/mp4",
    bytes: 260_000,
    createdAt: T1,
    updatedAt: T1,
    probe: {
      mime: "video/mp4",
      bytes: 260_000,
      sha256: "a".repeat(64),
      width: 1920,
      height: 1080,
      durationMs: 5_000,
    },
  };
}

/** What the route answers with: one new candidate beside what the card held. */
function filedFor(
  held: ResultSlot[],
  entry: ResourceEntry,
): SegmentRepaintReport {
  return {
    slots: [
      ...held,
      {
        id: `result-${held.length + 1}`,
        status: "succeeded",
        assetId: entry.id,
        isPrimary: false,
        runId: "segment-run",
        digest: "segment-digest",
        source: {
          kind: "local",
          tool: "segmentSplice",
          params: { inMs: 1_000, outMs: 3_000 },
          fromAssetId: storyIds().actVideo,
        },
      },
    ],
    entries: [entry],
    revision: 9,
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
}

/** Marks the window by typing, which is one of the three ways it can be set. */
function mark(inMs: string, outMs: string) {
  fireEvent.change(screen.getByTestId("segment-in-value"), {
    target: { value: inMs },
  });
  fireEvent.change(screen.getByTestId("segment-out-value"), {
    target: { value: outMs },
  });
}

beforeEach(() => {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-segment-dialog",
    moka: buildCanvasStoryMokaFile(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  useVideoPlayheads.setState({ positions: {} });
  useEditorStore.setState({ segmentRepaint: null });
  useModelStore.setState({
    view: viewWith(),
    protocols: protocolsWith({ videoEdit: true }),
  });
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({ revision: revision + 1, updatedAt: T1 }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useEditorStore.setState({ segmentRepaint: null });
  useVideoPlayheads.setState({ positions: {} });
});

/** Opens the dialog on the act's own film. */
function open() {
  const moka = useProjectStore.getState().moka!;
  const node = filmCard(moka);
  act(() => {
    useEditorStore.getState().openSegmentRepaint({
      nodeId: node.id,
      assetId: (node.data as { assetId: string }).assetId,
    });
  });
  render(<SegmentRepaintDialog />);
  return screen.getByTestId("segment-dialog");
}

describe("the entry offered on a video card", () => {
  it("is offered where the model declares a way, and opens the dialog", async () => {
    const moka = useProjectStore.getState().moka!;
    const node = filmCard(moka);
    render(
      <SegmentRepaintButton canvasId={moka.canvas[0].id} nodeId={node.id} />,
    );

    const entry = screen.getByTestId("segment-open");
    expect(entry).toHaveProperty("disabled", false);
    fireEvent.click(entry);
    expect(useEditorStore.getState().segmentRepaint).toEqual({
      nodeId: node.id,
      assetId: storyIds().actVideo,
    });
  });

  it("is not offered to a model that declares no way, and says what it declares", () => {
    useModelStore.setState({
      view: viewWith(),
      protocols: protocolsWith({ audioReference: true }),
    });
    const moka = useProjectStore.getState().moka!;
    const node = filmCard(moka);
    render(
      <SegmentRepaintButton canvasId={moka.canvas[0].id} nodeId={node.id} />,
    );

    const entry = screen.getByTestId("segment-open");
    expect(entry).toHaveProperty("disabled", true);
    expect(entry.getAttribute("title")).toContain("videoEdit");
    expect(entry.getAttribute("title")).toContain("audioReference");
  });
});

describe("marking the window", () => {
  it("asks the preflight with the marked window and shows its whole answer", async () => {
    const ask = vi.spyOn(segmentApi, "preflight").mockResolvedValue(
      answerFor({
        path: "native",
        warnings: [
          "the repainted window keeps the film's own sound",
          "the model answers with its own length",
        ],
      }),
    );
    const dialog = open();

    mark("1000", "3000");

    await waitFor(() =>
      expect(ask).toHaveBeenCalledWith({
        canvasId: useProjectStore.getState().moka!.canvas[0].id,
        nodeId: filmCard(useProjectStore.getState().moka!).id,
        inMs: 1_000,
        outMs: 3_000,
        keepOriginalAudio: true,
      }),
    );
    await waitFor(() =>
      expect(within(dialog).getByTestId("segment-preflight")).toBeTruthy(),
    );
    // Which path will run, the film, the window, the model, the length that
    // comes back, and every warning the server gave.
    expect(within(dialog).getByTestId("segment-path").textContent).toContain(
      "edits this window of the film itself",
    );
    expect(within(dialog).getByTestId("segment-source").textContent).toContain(
      "act-video",
    );
    expect(within(dialog).getByTestId("segment-window").textContent).toContain(
      "1000 ms",
    );
    expect(within(dialog).getByTestId("segment-model").textContent).toBe(
      "videographer",
    );
    expect(
      within(dialog).getByTestId("segment-expected").textContent,
    ).toContain("5000 ms");
    const warnings = within(dialog).getByTestId("segment-warnings");
    expect(warnings.textContent).toContain("2 warnings");
    expect(warnings.textContent).toContain("answers with its own length");
    // Nothing is spent by asking.
    expect(vi.spyOn(segmentApi, "repaint")).not.toHaveBeenCalled();
    expect(within(dialog).getByTestId("segment-confirm")).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("marks the ends where the card's own preview stands", async () => {
    const ask = vi
      .spyOn(segmentApi, "preflight")
      .mockResolvedValue(answerFor());
    const dialog = open();
    const node = filmCard(useProjectStore.getState().moka!);

    act(() => {
      useVideoPlayheads.getState().report(node.id, 1_500);
    });
    fireEvent.click(within(dialog).getByTestId("segment-mark-in"));
    act(() => {
      useVideoPlayheads.getState().report(node.id, 3_200);
    });
    fireEvent.click(within(dialog).getByTestId("segment-mark-out"));

    await waitFor(() =>
      expect(ask).toHaveBeenCalledWith(
        expect.objectContaining({ inMs: 1_500, outMs: 3_200 }),
      ),
    );
  });

  it("can never leave the film", async () => {
    const ask = vi
      .spyOn(segmentApi, "preflight")
      .mockResolvedValue(answerFor());
    const dialog = open();

    mark("-400", "99999");

    await waitFor(() =>
      expect(ask).toHaveBeenCalledWith(
        expect.objectContaining({ inMs: 0, outMs: 5_000 }),
      ),
    );
    expect(within(dialog).getByTestId("segment-held").textContent).toContain(
      "0–5000 ms",
    );
  });
});

describe("what a confirm does", () => {
  it("offers no words where the card carries no ask of its own", () => {
    const dialog = open();

    expect(within(dialog).getByTestId("segment-no-ask").textContent).toContain(
      "no ask of its own",
    );
    expect(within(dialog).queryByTestId("segment-prompt")).toBeNull();
  });

  it("shows the whole reason when the preflight refuses, and starts nothing", async () => {
    vi.spyOn(segmentApi, "preflight").mockRejectedValue(
      new ApiError({
        code: "FFMPEG_UNAVAILABLE",
        message: "ffmpeg is not available on this machine",
        status: 503,
        details: { path: "/nonexistent/ffmpeg" },
      }),
    );
    const repaint = vi.spyOn(segmentApi, "repaint");
    const dialog = open();

    mark("1000", "3000");

    await waitFor(() =>
      expect(
        within(dialog).getByTestId("segment-preflight-refused"),
      ).toBeTruthy(),
    );
    const said = within(dialog).getByTestId("segment-preflight-refused");
    expect(said.textContent).toContain("ffmpeg is not available");
    expect(said.textContent).toContain("/nonexistent/ffmpeg");
    // Nothing can be confirmed, and asking again spends nothing.
    expect(within(dialog).getByTestId("segment-confirm")).toHaveProperty(
      "disabled",
      true,
    );
    await act(async () => {
      fireEvent.submit(dialog);
    });
    expect(repaint).not.toHaveBeenCalled();
  });

  it("runs the route once and shows the candidate, leaving the film and the story's take alone", async () => {
    const held = useProjectStore.getState().moka!;
    const node = filmCard(held);
    const takeBefore = currentTakeOf(held);
    vi.spyOn(segmentApi, "preflight").mockResolvedValue(answerFor());
    const repaint = vi
      .spyOn(segmentApi, "repaint")
      .mockResolvedValue(
        filedFor(slotsOf(node), splicedFilm("asset-repainted")),
      );
    const guard = vi.spyOn(agentApi, "callTool");
    const dialog = open();

    mark("1000", "3000");
    await waitFor(() =>
      expect(within(dialog).getByTestId("segment-preflight")).toBeTruthy(),
    );
    await act(async () => {
      fireEvent.submit(dialog);
    });

    expect(repaint).toHaveBeenCalledTimes(1);
    expect(repaint).toHaveBeenCalledWith({
      canvasId: held.canvas[0].id,
      nodeId: node.id,
      inMs: 1_000,
      outMs: 3_000,
      keepOriginalAudio: true,
    });
    const candidates = await within(dialog).findByTestId("local-candidates");
    expect(candidates.textContent).toContain("act-video-repainted.mp4");
    expect(candidates.textContent).toContain("Segment repaint");
    expect(candidates.textContent).toContain("0:01 – 0:03");

    const after = useProjectStore.getState().moka!;
    expect(after.canvas[0].nodes).toHaveLength(held.canvas[0].nodes.length);
    const card = filmCard(after);
    expect((card.data as { assetId?: string }).assetId).toBe(
      storyIds().actVideo,
    );
    expect(currentTakeOf(after)).toEqual(takeBefore);
    // Filing adopted nothing: the guarded choice is a step of its own.
    expect(guard).not.toHaveBeenCalled();
    const adopt = within(candidates).getByTestId("local-candidate-adopt");
    await act(async () => {
      fireEvent.click(adopt);
    });
    expect(guard).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: held.canvas[0].id,
          nodeIds: [node.id],
          resultSlotId: "result-1",
        },
      }),
    );
  });

  it("shows both lengths when the repaint came back a different one, and splices nothing until the reader chooses", async () => {
    const held = useProjectStore.getState().moka!;
    const node = filmCard(held);
    const before = JSON.stringify(held);
    vi.spyOn(segmentApi, "preflight").mockResolvedValue(answerFor());
    const repaint = vi.spyOn(segmentApi, "repaint").mockRejectedValueOnce(
      new ApiError({
        code: "SEGMENT_DURATION_MISMATCH",
        message:
          "the repainted window runs 2400 ms where 2000 ms was asked for",
        status: 409,
        details: { windowMs: 2_000, repaintedMs: 2_400 },
      }),
    );
    const dialog = open();

    mark("1000", "3000");
    await waitFor(() =>
      expect(within(dialog).getByTestId("segment-preflight")).toBeTruthy(),
    );
    await act(async () => {
      fireEvent.submit(dialog);
    });

    const said = await within(dialog).findByTestId("segment-mismatch");
    expect(said.textContent).toContain("windowMs");
    expect(said.textContent).toContain("2000 ms");
    expect(said.textContent).toContain("repaintedMs");
    expect(said.textContent).toContain("2400 ms");
    // Nothing was spliced, and the reader cannot confirm again by accident.
    expect(JSON.stringify(useProjectStore.getState().moka)).toBe(before);
    expect(within(dialog).getByTestId("segment-confirm")).toHaveProperty(
      "disabled",
      true,
    );
    expect(repaint).toHaveBeenCalledTimes(1);

    // Choosing the timing explicitly is what sends the retime.
    repaint.mockResolvedValue(
      filedFor(slotsOf(node), splicedFilm("asset-repainted")),
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId("segment-retime"));
    });
    expect(repaint).toHaveBeenCalledTimes(2);
    expect(repaint.mock.calls[1]?.[0]).toMatchObject({
      retime: "keepOriginal",
    });
    expect(await within(dialog).findByTestId("local-candidates")).toBeTruthy();
  });
});
