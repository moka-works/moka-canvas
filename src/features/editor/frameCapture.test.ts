import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../../api";
import { ApiError } from "../../api/client";
import { framesApi, type FrameCaptureReport } from "../../api/frames";
import {
  defaultGenerationSpec,
  derivePorts,
  type MokaFile,
  type ResourceEntry,
  type WorkflowNode,
} from "../../shared/domain";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../shared/domain/fixtures";
import { useVideoPlayheads } from "./canvas/videoPlayhead";
import { undo } from "./commands/execute";
import {
  captureCurrentFrame,
  captureFrame,
  connectAsNextFirstFrame,
  continuationTargets,
  isCapturedFrame,
} from "./interactions/frameCapture";
import { useEditorStore } from "./stores/editorStore";
import { useHistoryStore } from "./stores/historyStore";
import { useProjectStore } from "./stores/projectStore";
import { useRunStore } from "./stores/runStore";

const T1 = "2026-01-01T00:00:01.000Z";

/** The card the fixture links to the story as the act's own video. */
function linkedVideo(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.kind === "video" && node.story !== undefined,
  )!;
}

/** A video card this canvas holds and the story knows nothing about. */
function looseVideo(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find(
    (node) => node.kind === "video" && node.story === undefined,
  )!;
}

/** The picture card every fixture board starts with. */
function heroCard(moka: MokaFile): WorkflowNode {
  return moka.canvas[0].nodes.find((node) => node.kind === "image")!;
}

/** The picture the server files when it takes a frame out of a film. */
function frameEntry(id: string, fromAssetId: string): ResourceEntry {
  return {
    id,
    name: `${id}.png`,
    path: `assets/images/${id}-00000000.png`,
    mime: "image/png",
    bytes: 512,
    createdAt: T1,
    updatedAt: T1,
    probe: {
      mime: "image/png",
      bytes: 512,
      sha256: "e".repeat(64),
      width: 1920,
      height: 1080,
    },
    provenance: {
      inputAssetIds: [fromAssetId],
      parameterSnapshot: { at: "last" },
      createdAt: T1,
    },
  };
}

/** What the capture route answers with: the picture, and where the document is. */
function answerFor(entry: ResourceEntry): FrameCaptureReport {
  return { entry, revision: 9, updatedAt: "2026-01-02T00:00:00.000Z" };
}

/**
 * The fixture board, with one video card the story links and one it does not,
 * the linked one already fed by a picture and holding an ask of its own.
 */
function board(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const canvas = moka.canvas[0];
  const target = linkedVideo(moka);
  const hero = heroCard(moka);
  const spec = defaultGenerationSpec("video")!;
  target.data = {
    ...target.data,
    generation: {
      ...spec,
      model: "videographer",
      prompt: "A lantern over a lake at dusk.",
      params: { durationMs: 5_000 },
      inputMode: "manual",
      referenceNodeIds: [hero.id],
    },
  };
  canvas.edges.push({
    id: "edge-reference",
    source: { nodeId: hero.id, portId: "out" },
    target: { nodeId: target.id, portId: "images" },
    createdAt: T1,
  });
  canvas.nodes.push({
    id: "node-loose-video",
    kind: "video",
    title: "Loose shot",
    bounds: { x: 760, y: 460, width: 280, height: 220 },
    zIndex: 6,
    ports: derivePorts("video"),
    data: { assetId: "asset-loose-video" },
    createdAt: T1,
    updatedAt: T1,
  });
  moka.resources.videos.push({
    id: "asset-loose-video",
    name: "loose-shot.mp4",
    path: "assets/videos/loose-shot-00000000.mp4",
    mime: "video/mp4",
    bytes: 240_000,
    createdAt: T1,
    updatedAt: T1,
    probe: {
      mime: "video/mp4",
      bytes: 240_000,
      sha256: "f".repeat(64),
      width: 1920,
      height: 1080,
      durationMs: 3_000,
    },
  });
  return moka;
}

beforeEach(() => {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-frames",
    moka: board(),
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useHistoryStore.getState().clear();
  useVideoPlayheads.setState({ positions: {} });
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(
    async (revision) => ({ revision: revision + 1, updatedAt: T1 }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useEditorStore.getState().clearSelection();
});

describe("a frame taken out of a video card", () => {
  it("asks for the frame named and puts one picture card beside the film", async () => {
    const held = useProjectStore.getState().moka!;
    const source = linkedVideo(held);
    const entry = frameEntry("asset-frame-last", storyIds().actVideo);
    const ask = vi
      .spyOn(framesApi, "capture")
      .mockResolvedValue(answerFor(entry));

    const outcome = await captureFrame(held.canvas[0].id, source.id, "last");

    expect(ask).toHaveBeenCalledWith(storyIds().actVideo, "last");
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.entry.id).toBe("asset-frame-last");

    const after = useProjectStore.getState().moka!;
    const canvas = after.canvas[0];
    // Exactly one card was added, and it is an ordinary picture card holding
    // the picture the server filed.
    expect(canvas.nodes).toHaveLength(held.canvas[0].nodes.length + 1);
    const made = canvas.nodes.find((node) => node.id === outcome.nodeId)!;
    expect(made.kind).toBe("image");
    expect((made.data as { assetId?: string }).assetId).toBe(
      "asset-frame-last",
    );
    expect(after.resources.images.map((held2) => held2.id)).toContain(
      "asset-frame-last",
    );
    // Beside the film it came out of, and no wire was made to anything.
    expect(made.bounds.x).toBeGreaterThanOrEqual(
      source.bounds.x + source.bounds.width,
    );
    expect(made.bounds.y).toBeGreaterThanOrEqual(source.bounds.y);
    expect(canvas.edges).toHaveLength(held.canvas[0].edges.length);
    // The new card is the one chosen, and the step is the reader's own.
    expect(useEditorStore.getState().selection.nodeIds).toEqual([made.id]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("takes the frame the card's own preview is standing on", async () => {
    const held = useProjectStore.getState().moka!;
    const source = linkedVideo(held);
    const ask = vi
      .spyOn(framesApi, "capture")
      .mockResolvedValue(
        answerFor(frameEntry("asset-frame-now", storyIds().actVideo)),
      );

    // Nothing has shown the film yet, so there is no current frame to take.
    const refused = await captureCurrentFrame(held.canvas[0].id, source.id);
    expect(refused.ok).toBe(false);
    expect(ask).not.toHaveBeenCalled();

    useVideoPlayheads.getState().report(source.id, 1_250);
    const outcome = await captureCurrentFrame(held.canvas[0].id, source.id);

    expect(ask).toHaveBeenCalledWith(storyIds().actVideo, { ms: 1_250 });
    expect(outcome.ok).toBe(true);
  });

  it("says the server's whole reason and writes nothing when it refuses", async () => {
    const held = useProjectStore.getState().moka!;
    const source = linkedVideo(held);
    const before = JSON.stringify(held);
    vi.spyOn(framesApi, "capture").mockRejectedValue(
      new ApiError({
        code: "FRAME_OUT_OF_RANGE",
        message: "the film has no frame at 9000 ms: it runs for 2000 ms",
        status: 400,
        details: { ms: 9_000, durationMs: 2_000 },
      }),
    );

    const outcome = await captureFrame(held.canvas[0].id, source.id, {
      ms: 9_000,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("no frame at 9000 ms");
    expect(outcome.reason).toContain("durationMs");
    expect(JSON.stringify(useProjectStore.getState().moka)).toBe(before);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("offers nothing on a card that holds no film", async () => {
    const held = useProjectStore.getState().moka!;
    const ask = vi.spyOn(framesApi, "capture");

    const outcome = await captureFrame(
      held.canvas[0].id,
      heroCard(held).id,
      "first",
    );

    expect(outcome.ok).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it("takes the card off the canvas again and leaves the picture filed", async () => {
    const held = useProjectStore.getState().moka!;
    const source = linkedVideo(held);
    vi.spyOn(framesApi, "capture").mockResolvedValue(
      answerFor(frameEntry("asset-frame-first", storyIds().actVideo)),
    );

    await captureFrame(held.canvas[0].id, source.id, "first");
    expect(undo()).toBe(true);

    const after = useProjectStore.getState().moka!;
    expect(after.canvas[0].nodes).toHaveLength(held.canvas[0].nodes.length);
    expect(after.resources.images.map((entry) => entry.id)).toContain(
      "asset-frame-first",
    );
  });
});

describe("a frame offered as the next first frame", () => {
  it("lists the video cards the story links before the ones it does not", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const entry = frameEntry("asset-frame-last", storyIds().actVideo);
    vi.spyOn(framesApi, "capture").mockResolvedValue(answerFor(entry));

    const outcome = await captureFrame(canvas.id, linkedVideo(held).id, "last");
    expect(outcome.ok).toBe(true);

    const targets = continuationTargets(
      useProjectStore.getState().moka!,
      useProjectStore.getState().moka!.canvas[0],
    );

    expect(targets.map((target) => target.node.id)).toEqual([
      linkedVideo(held).id,
      looseVideo(held).id,
    ]);
    expect(targets[0].linked).toBe(true);
    expect(targets[1].linked).toBe(false);
    // Nothing has been wired yet: choosing is the reader's.
    expect(
      useProjectStore
        .getState()
        .moka!.canvas[0].edges.some(
          (edge) => edge.target.portId === "firstFrame",
        ),
    ).toBe(false);
  });

  it("says when no video card on the canvas is linked to the story", () => {
    const moka = useProjectStore.getState().moka!;
    const canvas = moka.canvas[0];
    // The linked card taken off the board leaves only the loose one.
    const loose = looseVideo(moka);
    const targets = continuationTargets(moka, {
      ...canvas,
      nodes: canvas.nodes.filter((node) => node.id !== linkedVideo(moka).id),
    });

    expect(targets.map((target) => target.node.id)).toEqual([loose.id]);
    expect(targets.some((target) => target.linked)).toBe(false);
  });

  it("connects one edge to firstFrame, keeps the references and the ask, and runs nothing", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const target = linkedVideo(held);
    const specBefore = JSON.stringify(target.data);
    const start = vi.spyOn(useRunStore.getState(), "start");
    vi.spyOn(framesApi, "capture").mockResolvedValue(
      answerFor(frameEntry("asset-frame-last", storyIds().actVideo)),
    );
    const captured = await captureFrame(canvas.id, target.id, "last");
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const outcome = connectAsNextFirstFrame(
      canvas.id,
      captured.nodeId,
      target.id,
    );

    expect(outcome.ok).toBe(true);
    const after = useProjectStore.getState().moka!;
    const edges = after.canvas[0].edges;
    // One edge arrived, and it arrived on the first frame of the card chosen.
    expect(
      edges.filter((edge) => edge.target.portId === "firstFrame"),
    ).toHaveLength(1);
    const arrival = edges.find((edge) => edge.target.portId === "firstFrame")!;
    expect(arrival.source).toEqual({ nodeId: captured.nodeId, portId: "out" });
    expect(arrival.target).toEqual({ nodeId: target.id, portId: "firstFrame" });
    // Every reference already feeding the card is still feeding it.
    expect(
      edges.filter(
        (edge) =>
          edge.target.nodeId === target.id && edge.target.portId === "images",
      ),
    ).toHaveLength(1);
    // The card's own prompt, model and parameters were not touched.
    expect(
      JSON.stringify(
        (linkedVideo(after).data as { generation?: unknown }).generation,
      ),
    ).toBe(
      JSON.stringify((target.data as { generation?: unknown }).generation),
    );
    expect(JSON.stringify(linkedVideo(after).data)).toBe(specBefore);
    // And nothing was run: the reader presses Run.
    expect(start).not.toHaveBeenCalled();
  });

  it("replaces a picture already standing on the first frame, in one step", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];
    const target = linkedVideo(held);
    vi.spyOn(framesApi, "capture").mockResolvedValue(
      answerFor(frameEntry("asset-frame-last", storyIds().actVideo)),
    );
    const captured = await captureFrame(canvas.id, target.id, "last");
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    const first = connectAsNextFirstFrame(
      canvas.id,
      captured.nodeId,
      target.id,
    );
    expect(first.ok).toBe(true);
    const before = useHistoryStore.getState().undoStack.length;

    const second = connectAsNextFirstFrame(
      canvas.id,
      heroCard(held).id,
      target.id,
    );

    expect(second.ok).toBe(true);
    const edges = useProjectStore.getState().moka!.canvas[0].edges;
    const arriving = edges.filter(
      (edge) =>
        edge.target.nodeId === target.id && edge.target.portId === "firstFrame",
    );
    expect(arriving).toHaveLength(1);
    expect(arriving[0].source.nodeId).toBe(heroCard(held).id);
    // The replacement and the arrival are one step of history.
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);
  });

  it("refuses a card that is not a picture, and one that is not a film", async () => {
    const held = useProjectStore.getState().moka!;
    const canvas = held.canvas[0];

    const notAFrame = connectAsNextFirstFrame(
      canvas.id,
      linkedVideo(held).id,
      looseVideo(held).id,
    );
    expect(notAFrame.ok).toBe(false);

    const notAFilm = connectAsNextFirstFrame(
      canvas.id,
      heroCard(held).id,
      heroCard(held).id,
    );
    expect(notAFilm.ok).toBe(false);
  });

  it("knows a captured picture from the provenance it was filed with", () => {
    const moka = useProjectStore.getState().moka!;
    const resources = new Map(
      Object.values(moka.resources)
        .flat()
        .map((entry) => [entry.id, entry]),
    );
    const frame = frameEntry("asset-frame-last", storyIds().actVideo);

    expect(isCapturedFrame(frame, resources)).toBe(true);
    // A picture a model made always carries a run, and is never a frame.
    expect(
      isCapturedFrame(
        {
          ...frame,
          provenance: { ...frame.provenance!, runId: "run-1" },
        },
        resources,
      ),
    ).toBe(false);
    // Nor is one whose source is a picture rather than a film.
    expect(
      isCapturedFrame(
        frameEntry("asset-frame-odd", storyIds().heroMain),
        resources,
      ),
    ).toBe(false);
    expect(canvasStoryIds().actVideoNode).toBe(linkedVideo(moka).id);
  });
});
