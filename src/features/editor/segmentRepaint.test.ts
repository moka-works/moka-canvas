import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../../api";
import { agentApi, type ToolCallResponse } from "../../api/agent";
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
import { undo } from "./commands/execute";
import {
  clampWindow,
  preflightSegmentRepaint,
  runSegmentRepaint,
  setSegmentPrompt,
  windowInside,
} from "./interactions/segmentRepaint";
import { guardedAdopt } from "./interactions/storyAdoption";
import {
  segmentCapableModels,
  segmentRepaintAbility,
  videoNodeSegmentAbility,
} from "./modelCapabilities";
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
    provenance: {
      inputAssetIds: [storyIds().actVideo],
      parameterSnapshot: { inMs: 1_000, outMs: 3_000 },
      createdAt: T1,
    },
  };
}

/** What the route answers with: one new candidate beside what the card held. */
function filedFor(
  held: ResultSlot[],
  entry: ResourceEntry,
): SegmentRepaintReport {
  const candidate: ResultSlot = {
    id: `result-${held.length + 1}`,
    status: "succeeded",
    assetId: entry.id,
    isPrimary: false,
    runId: "segment-run",
    digest: "segment-digest",
    source: {
      kind: "local",
      tool: "segmentSplice",
      params: { inMs: 1_000, outMs: 3_000, keepOriginalAudio: true },
      fromAssetId: storyIds().actVideo,
    },
  };
  return {
    slots: [...held, candidate],
    entries: [entry],
    revision: 9,
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
}

/** The guard's own answer for an adoption that moved the story's take. */
function adopted(commands: unknown[]): ToolCallResponse {
  return {
    ok: true,
    tool: "canvas.adopt_story",
    version: 1,
    kind: "command",
    summary: "Adopted",
    data: {},
    commands,
    assetsAdded: [],
    assetsUpdated: [],
    assetsRemoved: [],
    baseRevision: 3,
    revision: 10,
    updatedAt: "2026-01-02T00:00:00.000Z",
    warnings: [],
    reload: false,
    changeSetId: "change-1",
  };
}

beforeEach(() => {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-segment",
    moka: buildCanvasStoryMokaFile(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({ revision: revision + 1, updatedAt: T1 }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("the window a repaint is asked for", () => {
  it("is held inside the film whatever was asked for", () => {
    expect(clampWindow({ inMs: 1_000, outMs: 3_000 }, 5_000)).toEqual({
      inMs: 1_000,
      outMs: 3_000,
    });
    // Past the end of the film, before its start, and backwards.
    expect(clampWindow({ inMs: 1_000, outMs: 99_000 }, 5_000)).toEqual({
      inMs: 1_000,
      outMs: 5_000,
    });
    expect(clampWindow({ inMs: -500, outMs: 2_000 }, 5_000)).toEqual({
      inMs: 0,
      outMs: 2_000,
    });
    expect(clampWindow({ inMs: 3_000, outMs: 1_000 }, 5_000)).toEqual({
      inMs: 3_000,
      outMs: 3_001,
    });
    // A start past the end leaves the last millisecond of the film.
    expect(clampWindow({ inMs: 9_000, outMs: 12_000 }, 5_000)).toEqual({
      inMs: 4_999,
      outMs: 5_000,
    });
    for (const [inMs, outMs] of [
      [1_000, 3_000],
      [1_000, 99_000],
      [-500, 2_000],
      [3_000, 1_000],
      [9_000, 12_000],
    ]) {
      expect(
        windowInside(clampWindow({ inMs, outMs }, 5_000), 5_000),
        `${inMs}–${outMs}`,
      ).toBe(true);
    }
    expect(windowInside({ inMs: 1_000, outMs: 9_000 }, 5_000)).toBe(false);
  });
});

describe("what a model declares about repainting a window", () => {
  const view = {
    models: [
      {
        id: "videographer",
        category: "video",
        protocol: "videographerProtocol",
        displayName: "Videographer",
        enabled: true,
      },
      {
        id: "silent",
        category: "video",
        protocol: "silentProtocol",
        displayName: "Silent",
        enabled: true,
      },
    ],
    defaults: { video: "videographer" },
  } as unknown as ModelsView;

  const protocols = {
    video: {
      videographerProtocol: {
        script: "videographer.lua",
        displayName: "Videographer",
        urlExample: "http://127.0.0.1:1/videos",
        features: { videoEdit: true, audioReference: true },
      },
      silentProtocol: {
        script: "silent.lua",
        displayName: "Silent",
        urlExample: "http://127.0.0.1:1/videos",
        features: { audioReference: true },
      },
    },
  } as ProtocolGroups;

  it("reads the two paths off the converter's own declarations", () => {
    const model = view.models[0];
    expect(segmentRepaintAbility(model, protocols)).toEqual({
      supported: true,
      native: false,
      cutAndRepaint: true,
      declares: ["videoEdit", "audioReference"],
    });
    // A model that edits video and takes a stretch of its own edits the film
    // itself, and nothing has to be cut out here.
    expect(
      segmentRepaintAbility(model, {
        ...protocols,
        video: {
          ...protocols.video,
          videographerProtocol: {
            ...protocols.video.videographerProtocol,
            features: { videoEdit: true, timeRange: true },
          },
        },
      }),
    ).toMatchObject({ supported: true, native: true, cutAndRepaint: false });
    expect(segmentRepaintAbility(view.models[1], protocols).supported).toBe(
      false,
    );
    // A model nobody can find promises nothing.
    expect(segmentRepaintAbility(undefined, protocols).supported).toBe(false);
    expect(segmentRepaintAbility(model, null).supported).toBe(false);
  });

  it("answers for the model the card would really be asked through", () => {
    const node = filmCard(useProjectStore.getState().moka!);
    // The card names none, so the deployment's default answers.
    expect(videoNodeSegmentAbility(node, view, protocols).supported).toBe(true);
    const named = {
      ...node,
      data: {
        ...node.data,
        generation: {
          capability: "video" as const,
          mode: "generate" as const,
          model: "silent",
          prompt: "",
          inputMode: "manual" as const,
          params: {},
          referenceNodeIds: [],
          updatedAt: T1,
        },
      },
    };
    expect(videoNodeSegmentAbility(named, view, protocols).supported).toBe(
      false,
    );
    expect(
      segmentCapableModels(view, protocols).map((model) => model.id),
    ).toEqual(["videographer"]);
  });
});

describe("asking what a repaint would do", () => {
  it("asks with the marked window and spends nothing", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const ask = vi.spyOn(segmentApi, "preflight").mockResolvedValue(
      answerFor({
        path: "native",
        warnings: ["the model's own sound will be dropped"],
      }),
    );
    const repaint = vi.spyOn(segmentApi, "repaint");

    const outcome = await preflightSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
      model: "videographer",
      keepOriginalAudio: true,
    });

    expect(ask).toHaveBeenCalledWith({
      canvasId: canvas.id,
      nodeId: node.id,
      inMs: 1_000,
      outMs: 3_000,
      model: "videographer",
      keepOriginalAudio: true,
    });
    expect(repaint).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.report.path).toBe("native");
    expect(outcome.report.expectedOutputMs).toBe(5_000);
    expect(outcome.report.warnings).toEqual([
      "the model's own sound will be dropped",
    ]);
  });

  it("says the server's whole reason and starts nothing when it refuses", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const before = JSON.stringify(held);
    vi.spyOn(segmentApi, "preflight").mockRejectedValue(
      new ApiError({
        code: "SEGMENT_MODEL_UNSUPPORTED",
        message:
          "model videographer declares no way to repaint a window: it declares audioReference",
        status: 400,
        details: { model: "videographer", declares: ["audioReference"] },
      }),
    );
    const repaint = vi.spyOn(segmentApi, "repaint");

    const outcome = await preflightSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("SEGMENT_MODEL_UNSUPPORTED");
    expect(outcome.reason).toContain("declares no way to repaint a window");
    expect(outcome.reason).toContain("audioReference");
    expect(repaint).not.toHaveBeenCalled();
    expect(JSON.stringify(useProjectStore.getState().moka)).toBe(before);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("asks nothing of a card that holds no film", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const picture = canvas.nodes.find((node) => node.kind === "image")!;
    const ask = vi.spyOn(segmentApi, "preflight");

    const outcome = await preflightSegmentRepaint(canvas.id, picture.id, {
      inMs: 0,
      outMs: 1_000,
    });

    expect(outcome.ok).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("repainting the window", () => {
  it("files the complete new film as a candidate on the same card", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const takeBefore = currentTakeOf(held);
    const entry = splicedFilm("asset-repainted");
    const run = vi
      .spyOn(segmentApi, "repaint")
      .mockResolvedValue(filedFor(slotsOf(node), entry));
    const guard = vi.spyOn(agentApi, "callTool");

    const outcome = await runSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
      keepOriginalAudio: true,
    });

    // The route is asked once, and with no retiming the reader never chose.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      canvasId: canvas.id,
      nodeId: node.id,
      inMs: 1_000,
      outMs: 3_000,
      keepOriginalAudio: true,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.slots.map((slot) => slot.assetId)).toEqual([
      "asset-repainted",
    ]);

    const after = useProjectStore.getState().moka!;
    // Never a new card: the question was asked of this one.
    expect(after.canvas[0].nodes).toHaveLength(held.canvas[0].nodes.length);
    const card = filmCard(after);
    expect(slotsOf(card)).toHaveLength(1);
    expect(slotsOf(card)[0].source).toEqual({
      kind: "local",
      tool: "segmentSplice",
      params: { inMs: 1_000, outMs: 3_000, keepOriginalAudio: true },
      fromAssetId: storyIds().actVideo,
    });
    // The film the card shows is still the film it was showing, and the file
    // behind the candidate is in the registry.
    expect((card.data as { assetId?: string }).assetId).toBe(
      storyIds().actVideo,
    );
    expect(after.resources.videos.map((held2) => held2.id)).toContain(
      "asset-repainted",
    );
    // The story still holds the take it was holding, and nothing was adopted.
    expect(currentTakeOf(after)).toEqual(takeBefore);
    expect(guard).not.toHaveBeenCalled();
    // One step of the reader's own history, and nothing queued to be sent again.
    expect(useProjectStore.getState().pending).toHaveLength(0);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("takes the candidate off the card again in one step", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    vi.spyOn(segmentApi, "repaint").mockResolvedValue(
      filedFor(slotsOf(node), splicedFilm("asset-repainted")),
    );

    await runSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
    });
    expect(slotsOf(filmCard(useProjectStore.getState().moka!))).toHaveLength(1);

    expect(undo()).toBe(true);

    const after = useProjectStore.getState().moka!;
    expect(slotsOf(filmCard(after))).toHaveLength(0);
    // The film was made and stays filed; undoing takes the candidate away.
    expect(after.resources.videos.map((entry) => entry.id)).toContain(
      "asset-repainted",
    );
  });

  it("shows both lengths when the repaint came back a different one, and splices nothing", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const before = JSON.stringify(held);
    const run = vi.spyOn(segmentApi, "repaint").mockRejectedValue(
      new ApiError({
        code: "SEGMENT_DURATION_MISMATCH",
        message:
          "the repainted window runs 2400 ms where 2000 ms was asked for",
        status: 409,
        details: {
          windowMs: 2_000,
          repaintedMs: 2_400,
          speed: 1.2,
          retime: null,
        },
      }),
    );

    const outcome = await runSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe("SEGMENT_DURATION_MISMATCH");
    expect(outcome.reason).toContain("2400 ms");
    // Both lengths, in the names the server gave them — and nothing that is
    // not a length, however numeric the refusal also was.
    expect(outcome.lengths).toEqual([
      { name: "windowMs", ms: 2_000 },
      { name: "repaintedMs", ms: 2_400 },
    ]);
    // Nothing was retimed on the reader's behalf.
    expect(run.mock.calls[0]?.[0]).not.toHaveProperty("retime");
    expect(JSON.stringify(useProjectStore.getState().moka)).toBe(before);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("sends the retiming only when the reader chose it", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const run = vi
      .spyOn(segmentApi, "repaint")
      .mockResolvedValue(
        filedFor(slotsOf(node), splicedFilm("asset-repainted")),
      );

    await runSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
      keepOriginalAudio: false,
      retime: "keepOriginal",
    });

    expect(run).toHaveBeenCalledWith({
      canvasId: canvas.id,
      nodeId: node.id,
      inMs: 1_000,
      outMs: 3_000,
      keepOriginalAudio: false,
      retime: "keepOriginal",
    });
  });

  it("leaves the words to the card's own ask, as one step of its own", () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    node.data = {
      ...node.data,
      generation: {
        capability: "video",
        mode: "generate",
        model: "videographer",
        prompt: "A lantern over a lake at dusk.",
        inputMode: "manual",
        params: {},
        referenceNodeIds: [],
        updatedAt: T1,
      },
    };
    useProjectStore.setState({ moka: { ...held } });

    expect(setSegmentPrompt(canvas.id, node.id, "A lantern in the rain.")).toBe(
      true,
    );

    const after = filmCard(useProjectStore.getState().moka!);
    const spec = (
      after.data as { generation?: { prompt?: string; model?: string } }
    ).generation;
    expect(spec?.prompt).toBe("A lantern in the rain.");
    // Nothing else about the ask moved, and the same words are not a new step.
    expect(spec?.model).toBe("videographer");
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(setSegmentPrompt(canvas.id, node.id, "A lantern in the rain.")).toBe(
      false,
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("makes the new film the story's take only through the guarded adoption", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const node = filmCard(held);
    const entry = splicedFilm("asset-repainted");
    vi.spyOn(segmentApi, "repaint").mockResolvedValue(
      filedFor(slotsOf(node), entry),
    );
    const guard = vi.spyOn(agentApi, "callTool").mockResolvedValue(
      adopted([
        {
          type: "setStorySlot",
          storyId: storyIds().story,
          target: {
            kind: "actVideo",
            chapterId: storyIds().chapterFirst,
            actId: storyIds().act,
          },
          slot: {
            takes: [
              ...held.stories![0].chapters[0].acts[0].video.takes,
              { assetIds: ["asset-repainted"], createdAt: T1 },
            ],
          },
        },
      ]),
    );

    const outcome = await runSegmentRepaint(canvas.id, node.id, {
      inMs: 1_000,
      outMs: 3_000,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const filed = outcome.slots[0];
    // Filing adopted nothing at all.
    expect(guard).not.toHaveBeenCalled();
    expect(currentTakeOf(useProjectStore.getState().moka!)).toEqual(
      currentTakeOf(held),
    );

    const adoptedOutcome = await guardedAdopt(canvas.id, node.id, filed.id);

    expect(adoptedOutcome.outcome).toBe("adopted");
    expect(guard).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: canvas.id,
          nodeIds: [node.id],
          resultSlotId: filed.id,
        },
      }),
    );
    expect(currentTakeOf(useProjectStore.getState().moka!)).toEqual([
      "asset-repainted",
    ]);
  });
});
