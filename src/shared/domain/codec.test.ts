import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deserialize, serialize } from "bson";
import {
  CANVAS_SCHEMA_VERSION,
  CANVAS_SCHEMA_VERSION_MIN,
  MOKA_MAGIC,
  REFERENCE_IMAGES_MAX,
} from "./constants";
import {
  buildCanvasStoryMokaFile,
  buildConversationMokaFile,
  buildCutMokaFile,
  buildGenerationMokaFile,
  buildGoldenMokaFile,
  buildShelfMokaFile,
  buildStoryMokaFile,
  buildTimelineMokaFile,
  buildTreeMokaFile,
  goldenNodeIds,
  storyIds,
} from "./fixtures";
import {
  decodeMokaFile,
  decodeMokaFileWithReport,
  encodeMokaFile,
  MokaCodecError,
} from "./codec";
import { createNode, derivePorts } from "./factories";
import type { MediaNodeData, MokaFile } from "./types";

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures",
);
const GOLDEN_JSON = join(FIXTURE_DIR, "minimal.moka.json");
const GOLDEN_BINARY = join(FIXTURE_DIR, "minimal.canvas.moka");
const CONVERSATION_JSON = join(FIXTURE_DIR, "conversation.moka.json");
const CONVERSATION_BINARY = join(FIXTURE_DIR, "conversation.canvas.moka");
const SHELF_JSON = join(FIXTURE_DIR, "shelf.moka.json");
const SHELF_BINARY = join(FIXTURE_DIR, "shelf.canvas.moka");
const TREE_JSON = join(FIXTURE_DIR, "tree.moka.json");
const TREE_BINARY = join(FIXTURE_DIR, "tree.canvas.moka");
const CUT_JSON = join(FIXTURE_DIR, "cut.moka.json");
const CUT_BINARY = join(FIXTURE_DIR, "cut.canvas.moka");
const CANVAS_STORY_JSON = join(FIXTURE_DIR, "canvas-story.moka.json");
const CANVAS_STORY_BINARY = join(FIXTURE_DIR, "canvas-story.canvas.moka");

function rewriteRaw(
  moka: MokaFile,
  change: (raw: Record<string, unknown>) => void,
): Uint8Array {
  const raw = deserialize(
    Buffer.from(encodeMokaFile(moka)).subarray(4),
  ) as Record<string, unknown>;
  change(raw);
  const body = serialize(raw);
  const bytes = new Uint8Array(4 + body.length);
  bytes.set(MOKA_MAGIC, 0);
  bytes.set(body, 4);
  return bytes;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, normalize(v)]),
    );
  }
  return value;
}

describe("moka codec", () => {
  it("round-trips the golden fixture semantically", () => {
    const golden = buildGoldenMokaFile();
    const encoded = encodeMokaFile(golden);
    const decoded = decodeMokaFile(encoded);
    expect(normalize(decoded)).toEqual(normalize(golden));
  });

  it("keeps a folded flag, and leaves an unset one off the file", () => {
    const moka = buildTimelineMokaFile();
    const [video, audio] = moka.timelines![0].tracks;
    video.collapsed = true;
    const back = decodeMokaFile(encodeMokaFile(moka));
    expect(back.timelines![0].tracks[0].collapsed).toBe(true);
    // Absence is not false: a file written before the flag existed stays so.
    expect(back.timelines![0].tracks[1].collapsed).toBeUndefined();
    expect(audio.collapsed).toBeUndefined();
  });

  it("carries what a telling was assembled from, and reads one that never said", () => {
    // A document written before the digest existed carries none, and is read
    // as the telling it is rather than refused.
    const old = buildStoryMokaFile();
    expect(old.stories![0]!.edit.assembledDigest).toBeUndefined();
    const read = decodeMokaFile(encodeMokaFile(old));
    expect(read.stories![0]!.edit.assembledDigest).toBeUndefined();

    const withDigest = buildStoryMokaFile();
    const story = withDigest.stories![0]!;
    story.edit = { ...story.edit, assembledDigest: "0f3a91cd" };
    const back = decodeMokaFile(encodeMokaFile(withDigest));
    expect(back.stories![0]!.edit.assembledDigest).toBe("0f3a91cd");
  });

  it("carries one cut per episode through the codec", () => {
    const moka = buildStoryMokaFile();
    const story = moka.stories![0]!;
    const cut = {
      chapterId: story.chapters[0]!.id,
      timelineId: "timeline-cut-1",
      clipByAct: [{ actId: "act-1", clipId: "clip-1" }],
      assembledDigest: "0f3a91cd",
    };
    story.edit = { ...story.edit, chapterCuts: [cut] };
    const back = decodeMokaFile(encodeMokaFile(moka));
    expect(back.stories![0]!.edit.chapterCuts).toEqual([cut]);
  });

  it("carries a set of drawings waiting to be chosen between", () => {
    const moka = buildStoryMokaFile();
    const frame = moka.stories![0]!.chapters[0]!.acts[0]!.keyframes[0]!;
    frame.art.pending = {
      jobId: "job-1",
      count: 2,
      takes: [
        { assetIds: ["asset-candidate-a"], createdAt: "2026-01-01T00:00:00Z" },
        { assetIds: ["asset-candidate-b"], createdAt: "2026-01-01T00:00:01Z" },
      ],
    };

    const back = decodeMokaFile(encodeMokaFile(moka)).stories![0]!.chapters[0]!
      .acts[0]!.keyframes[0]!;
    expect(back.art.pending).toEqual(frame.art.pending);
  });

  it("carries an outline revision and the board it is ahead of, and reads a telling written before them", () => {
    const old = buildStoryMokaFile();
    expect(old.stories![0]!.chapters[0]!.revision).toBeUndefined();
    const read = decodeMokaFile(encodeMokaFile(old)).stories![0]!.chapters[0]!;
    expect(read.revision).toBeUndefined();
    expect(read.boardRevision).toBeUndefined();
    expect(read.boardOutline).toBeUndefined();
    expect(read.outlineLocked).toBeUndefined();

    const moka = buildStoryMokaFile();
    const chapter = moka.stories![0]!.chapters[0]!;
    chapter.revision = 3;
    chapter.boardRevision = 1;
    chapter.boardOutline = { title: "Episode one", synopsis: "The old words" };
    chapter.outlineLocked = true;
    const back = decodeMokaFile(encodeMokaFile(moka)).stories![0]!.chapters[0]!;
    expect(back.revision).toBe(3);
    expect(back.boardRevision).toBe(1);
    expect(back.boardOutline).toEqual({
      title: "Episode one",
      synopsis: "The old words",
    });
    expect(back.outlineLocked).toBe(true);
  });

  it("carries how a film was asked for, and reads one written before it did", () => {
    const moka = buildTimelineMokaFile();
    const video = moka.resources.videos[0]!;
    video.provenance = {
      createdAt: "2026-01-01T00:00:00Z",
      generation: {
        prompt: "A station at night, its lights coming on.",
        system: "Describe only what the camera sees.",
        inputs: [
          { role: "firstFrame", assetId: "asset-frame-a" },
          { role: "lastFrame", assetId: "asset-clip-b", frame: "last" },
          {
            role: "reference",
            assetId: "asset-sketch",
            window: { startMs: 500, durationMs: 1_500 },
          },
        ],
        params: { seconds: 4, ratio: "16:9" },
      },
    };

    const back = decodeMokaFile(encodeMokaFile(moka));
    const provenance = back.resources.videos.find(
      (entry) => entry.id === video.id,
    )?.provenance;
    expect(provenance?.generation).toEqual(video.provenance.generation);

    // A film written before its ask was kept reads without one.
    const older = buildTimelineMokaFile();
    expect(
      decodeMokaFile(encodeMokaFile(older)).resources.videos[0]!.provenance,
    ).toBeUndefined();
  });

  it("carries a bridge between two acts, and reads one written before bridges", () => {
    const moka = buildStoryMokaFile();
    const act = moka.stories![0]!.chapters[0]!.acts[0]!;
    act.transition = {
      prompt: "Fade through the dark",
      durationMs: 4_000,
    };
    const back = decodeMokaFile(encodeMokaFile(moka));
    expect(back.stories![0]!.chapters[0]!.acts[0]!.transition).toEqual({
      prompt: "Fade through the dark",
      durationMs: 4_000,
    });

    // A bridge written while the ends could be chosen still reads: the words
    // and the length are the bridge, and the ends now come from the clips
    // beside it. What it said about its old cache is ignored.
    const encoded = encodeMokaFile(moka);
    const raw = deserialize(encoded.subarray(4)) as {
      stories: { chapters: { acts: { transition?: unknown }[] }[] }[];
    };
    raw.stories[0]!.chapters[0]!.acts[0]!.transition = {
      prompt: "Through the dark",
      durationMs: 2_500,
      frameSource: "video",
      cached: {
        from: { assetId: "frame-a", videoAssetId: "clip-a" },
        to: { assetId: "frame-b", videoAssetId: "clip-b" },
      },
    };
    const body = serialize(raw as never);
    const withLegacy = new Uint8Array(4 + body.length);
    withLegacy.set(MOKA_MAGIC, 0);
    withLegacy.set(body, 4);
    const read = decodeMokaFile(withLegacy);
    expect(read.stories![0]!.chapters[0]!.acts[0]!.transition).toEqual({
      prompt: "Through the dark",
      durationMs: 2_500,
    });

    // A document written before bridges existed holds ordinary acts only.
    const old = buildStoryMokaFile();
    const older = decodeMokaFile(encodeMokaFile(old));
    expect(older.stories![0]!.chapters[0]!.acts[0]!.transition).toBeUndefined();
  });

  it("carries the picture model and frame an element was given", () => {
    const moka = buildStoryMokaFile();
    const element = moka.stories![0]!.elements[0]!;
    element.imageModel = "paint-2";
    element.ratio = "9:16";

    const back = decodeMokaFile(encodeMokaFile(moka));
    const read = back.stories![0]!.elements[0]!;
    expect(read.imageModel).toBe("paint-2");
    expect(read.ratio).toBe("9:16");
  });

  it("is byte-canonical on re-save", () => {
    const golden = buildGoldenMokaFile();
    const first = encodeMokaFile(golden);
    const second = encodeMokaFile(decodeMokaFile(first));
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
  });

  it("round-trips every canvas v6 field without a decode report", () => {
    const produced = buildCanvasStoryMokaFile();
    const { moka, report } = decodeMokaFileWithReport(encodeMokaFile(produced));
    expect(normalize(moka)).toEqual(normalize(produced));
    expect(report).toEqual({
      droppedNodes: 0,
      droppedEdges: 0,
      droppedFields: 0,
      issues: [],
    });
    expect(moka.canvas[0].nodes.find((node) => node.kind === "script")).toEqual(
      produced.canvas[0].nodes.find((node) => node.kind === "script"),
    );
  });

  it("round-trips every existing StorySlotTarget shape on its matching media kind", () => {
    const cases = [
      {
        kind: "image",
        target: { kind: "element", elementId: "hero", view: "main" },
      },
      {
        kind: "image",
        target: {
          kind: "keyframe",
          chapterId: "chapter",
          actId: "act",
          keyframeId: "frame",
        },
      },
      {
        kind: "video",
        target: { kind: "actVideo", chapterId: "chapter", actId: "act" },
      },
      {
        kind: "video",
        target: {
          kind: "keyframeVideo",
          chapterId: "chapter",
          actId: "act",
          keyframeId: "frame",
        },
      },
      {
        kind: "audio",
        target: { kind: "actVoice", chapterId: "chapter", actId: "act" },
      },
      {
        kind: "audio",
        target: { kind: "actMusic", chapterId: "chapter", actId: "act" },
      },
      {
        kind: "audio",
        target: {
          kind: "lineVoice",
          chapterId: "chapter",
          actId: "act",
          keyframeId: "frame",
          lineId: "line",
        },
      },
    ] as const;
    for (const held of cases) {
      const moka = buildGoldenMokaFile();
      const canvas = moka.canvas[0];
      canvas.storyId = "story-1";
      const node = createNode(held.kind, { x: 0, y: 0 });
      node.story = {
        storyId: "story-1",
        target: held.target,
        mode: "production",
      };
      canvas.nodes = [node];
      canvas.edges = [];
      expect(
        decodeMokaFile(encodeMokaFile(moka)).canvas[0].nodes[0].story,
      ).toEqual(node.story);
    }
  });

  it("drops a script whose data does not name its canvas story", () => {
    const produced = buildCanvasStoryMokaFile();
    const scriptId = produced.canvas[0].nodes.find(
      (node) => node.kind === "script",
    )!.id;
    const bytes = rewriteRaw(produced, (raw) => {
      const nodes = (raw.canvas as Record<string, unknown>[])[0]
        .nodes as Record<string, unknown>[];
      delete (
        nodes.find((node) => node.id === scriptId)!.data as Record<
          string,
          unknown
        >
      ).storyId;
    });
    const { moka, report } = decodeMokaFileWithReport(bytes);
    expect(moka.canvas[0].nodes.some((node) => node.id === scriptId)).toBe(
      false,
    );
    expect(report).toMatchObject({ droppedNodes: 1, droppedEdges: 0 });
    expect(report.issues[0]).toMatchObject({
      kind: "node",
      nodeId: scriptId,
    });
  });

  it("matches the shared canvas v6 story fixtures", () => {
    const produced = buildCanvasStoryMokaFile();
    const encoded = encodeMokaFile(produced);
    const json = `${JSON.stringify(produced, null, 2)}\n`;
    if (
      process.env.UPDATE_FIXTURES === "1" ||
      !existsSync(CANVAS_STORY_BINARY)
    ) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(CANVAS_STORY_BINARY, encoded);
      writeFileSync(CANVAS_STORY_JSON, json);
    }
    expect(
      Buffer.from(readFileSync(CANVAS_STORY_BINARY)).equals(
        Buffer.from(encoded),
      ),
    ).toBe(true);
    expect(readFileSync(CANVAS_STORY_JSON, "utf8")).toBe(json);
  });

  it("drops invalid v6 fields while keeping their media cards, and reports why", () => {
    const produced = buildCanvasStoryMokaFile();
    const bytes = rewriteRaw(produced, (raw) => {
      const nodes = (raw.canvas as Record<string, unknown>[])[0]
        .nodes as Record<string, unknown>[];
      const image = nodes.find((node) => node.kind === "image")!;
      (image.story as Record<string, unknown>).mode = "automatic";
      image.run = { at: "2026-01-01T00:00:01.000Z" };
      image.runDismissed = 42;
      const slots = (image.data as Record<string, unknown>)
        .resultSlots as Record<string, unknown>[];
      slots[0].digest = 42;
      const video = nodes.find((node) => node.kind === "video")!;
      (video.story as Record<string, unknown>).takeSet = {
        id: "broken",
        expectedParts: 1,
        part: 0,
      };
    });

    const { moka, report } = decodeMokaFileWithReport(bytes);
    const nodes = moka.canvas[0].nodes;
    const image = nodes.find((node) => node.kind === "image")!;
    const video = nodes.find((node) => node.kind === "video")!;
    expect(image.story).toBeUndefined();
    expect(image.run).toBeUndefined();
    expect(image.runDismissed).toBeUndefined();
    expect((image.data as MediaNodeData).resultSlots).toEqual([
      expect.objectContaining({ runId: "run-canvas-story" }),
    ]);
    expect(
      (image.data as MediaNodeData).resultSlots![0].digest,
    ).toBeUndefined();
    expect(video.story).toBeUndefined();
    expect(report.droppedNodes).toBe(0);
    expect(report.droppedEdges).toBe(0);
    expect(report.droppedFields).toBe(5);
    expect(report.issues.map((issue) => issue.field)).toEqual([
      "data.resultSlots[0].digest",
      "story",
      "run",
      "runDismissed",
      "story",
    ]);
    expect(report.issues.every((issue) => issue.reason.length > 0)).toBe(true);
  });

  it("drops an unknown node and its newly dangling edge without losing the rest", () => {
    const produced = buildGoldenMokaFile();
    const bytes = rewriteRaw(produced, (raw) => {
      const canvas = (raw.canvas as Record<string, unknown>[])[0];
      const nodes = canvas.nodes as Record<string, unknown>[];
      nodes.push({ ...nodes[0], id: "node-from-the-future", kind: "hologram" });
      (canvas.edges as Record<string, unknown>[]).push({
        id: "edge-from-the-future",
        source: { nodeId: goldenNodeIds().text, portId: "out" },
        target: { nodeId: "node-from-the-future", portId: "prompt" },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    });
    const { moka, report } = decodeMokaFileWithReport(bytes);
    expect(moka.canvas[0].nodes.map((node) => node.id)).toEqual(
      produced.canvas[0].nodes.map((node) => node.id),
    );
    expect(moka.canvas[0].edges.map((edge) => edge.id)).toEqual(
      produced.canvas[0].edges.map((edge) => edge.id),
    );
    expect(report.droppedNodes).toBe(1);
    expect(report.droppedEdges).toBe(1);
    expect(report.issues).toEqual([
      expect.objectContaining({ kind: "node", nodeId: "node-from-the-future" }),
      expect.objectContaining({ kind: "edge", edgeId: "edge-from-the-future" }),
    ]);
  });

  it("discards undeclared script outputs and edges that would use them", () => {
    const produced = buildCanvasStoryMokaFile();
    const scriptId = produced.canvas[0].nodes.find(
      (node) => node.kind === "script",
    )!.id;
    const bytes = rewriteRaw(produced, (raw) => {
      const canvas = (raw.canvas as Record<string, unknown>[])[0];
      const nodes = canvas.nodes as Record<string, unknown>[];
      const script = nodes.find((node) => node.id === scriptId)!;
      (script.data as Record<string, unknown>).generation = {
        capability: "text",
      };
      (script.ports as Record<string, unknown>[]).push({
        id: "out",
        direction: "output",
        dataTypes: ["text"],
        required: false,
        cardinality: "one",
        label: "Text",
      });
      (canvas.edges as Record<string, unknown>[]).push({
        id: "illegal-script-output",
        source: { nodeId: scriptId, portId: "out" },
        target: { nodeId: goldenNodeIds().operation, portId: "text" },
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    });
    const { moka, report } = decodeMokaFileWithReport(bytes);
    const script = moka.canvas[0].nodes.find((node) => node.id === scriptId)!;
    expect(script.ports).toEqual(derivePorts("script"));
    expect(script.ports.every((port) => port.direction === "input")).toBe(true);
    expect(
      moka.canvas[0].edges.some((edge) => edge.id === "illegal-script-output"),
    ).toBe(false);
    expect(script.data).toEqual({ storyId: produced.canvas[0].storyId });
    expect(report.droppedFields).toBe(2);
    expect(report.droppedEdges).toBe(1);
  });

  it("matches the shared golden fixtures", () => {
    const golden = buildGoldenMokaFile();
    const encoded = encodeMokaFile(golden);
    const json = `${JSON.stringify(golden, null, 2)}\n`;

    if (process.env.UPDATE_FIXTURES === "1" || !existsSync(GOLDEN_BINARY)) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(GOLDEN_BINARY, encoded);
      writeFileSync(GOLDEN_JSON, json);
    }

    expect(
      Buffer.from(readFileSync(GOLDEN_BINARY)).equals(Buffer.from(encoded)),
    ).toBe(true);
    expect(readFileSync(GOLDEN_JSON, "utf8")).toBe(json);
  });

  it("decodes the shared golden binary to the same model", () => {
    const decoded = decodeMokaFile(new Uint8Array(readFileSync(GOLDEN_BINARY)));
    expect(normalize(decoded)).toEqual(normalize(buildGoldenMokaFile()));
  });

  it("rejects a bad magic prefix", () => {
    const encoded = encodeMokaFile(buildGoldenMokaFile());
    encoded[0] = 0x00;
    expect(() => decodeMokaFile(encoded)).toThrowError(MokaCodecError);
    try {
      decodeMokaFile(encoded);
    } catch (error) {
      expect((error as MokaCodecError).code).toBe("MOKA_MAGIC_INVALID");
    }
  });

  it("rejects truncated BSON", () => {
    const encoded = encodeMokaFile(buildGoldenMokaFile());
    const truncated = encoded.slice(0, encoded.length - 8);
    try {
      decodeMokaFile(truncated);
      expect.unreachable();
    } catch (error) {
      expect((error as MokaCodecError).code).toBe("MOKA_BSON_INVALID");
    }
  });

  it("rejects an unknown version", () => {
    const golden = buildGoldenMokaFile();
    const tampered = { ...golden, version: "v9" as never };
    const encoded = encodeMokaFile(tampered);
    try {
      decodeMokaFile(encoded);
      expect.unreachable();
    } catch (error) {
      expect((error as MokaCodecError).code).toBe("MOKA_VERSION_UNSUPPORTED");
    }
  });

  it("refuses a canvas schema that is not the current one or the one before", () => {
    for (const version of [
      CANVAS_SCHEMA_VERSION_MIN - 1,
      CANVAS_SCHEMA_VERSION + 1,
    ]) {
      const golden = buildGoldenMokaFile();
      golden.canvas[0].schemaVersion = version;
      try {
        decodeMokaFile(encodeMokaFile(golden));
        expect.unreachable();
      } catch (error) {
        expect((error as MokaCodecError).code).toBe("MOKA_VERSION_UNSUPPORTED");
      }
    }
  });

  it("reads the previous schema and writes it as the current one", () => {
    const golden = buildGoldenMokaFile();
    golden.canvas[0].schemaVersion = CANVAS_SCHEMA_VERSION_MIN;
    const decoded = decodeMokaFile(encodeMokaFile(golden));
    expect(decoded.canvas[0].schemaVersion).toBe(CANVAS_SCHEMA_VERSION);
  });

  it("writes an extension node's state in the order the other language reads", () => {
    const golden = buildGoldenMokaFile();
    const node = golden.canvas[0].nodes[0];
    node.kind = "extension";
    node.ports = [
      {
        id: "text",
        direction: "input",
        dataTypes: ["text"],
        required: true,
        cardinality: "one",
        label: "Text",
      },
      {
        id: "out",
        direction: "output",
        dataTypes: ["text"],
        required: true,
        cardinality: "one",
        label: "Text",
      },
    ];
    node.data = {
      extension: {
        extensionId: "expander",
        definitionVersion: 1,
        apiVersion: 1,
        contractHash: "sha256:abc",
        bindings: { writer: "model-1" },
      },
      parameters: { style: "ink" },
      resultSlots: [],
      resultNodeIds: [],
    } as never;
    const decoded = decodeMokaFile(encodeMokaFile(golden));
    const read = decoded.canvas[0].nodes[0].data as {
      extension: { extensionId: string; bindings: Record<string, string> };
      parameters: Record<string, unknown>;
    };
    expect(read.extension.extensionId).toBe("expander");
    expect(read.extension.bindings.writer).toBe("model-1");
    expect(read.parameters.style).toBe("ink");
  });

  it("round-trips generation specs", () => {
    const golden = buildGenerationMokaFile();
    const decoded = decodeMokaFile(encodeMokaFile(golden));
    expect(normalize(decoded)).toEqual(normalize(golden));
  });

  it("keeps an act filmed in pieces whole, and writes every take as the same list", () => {
    const story = buildStoryMokaFile();
    const clip = story.stories![0].chapters[0].acts[0].video.takes[0];
    const one = clip.assetIds[0];
    clip.assetIds = ["asset-piece-1", "asset-piece-2"];
    const pieces = decodeMokaFile(encodeMokaFile(story));
    expect(
      pieces.stories![0].chapters[0].acts[0].video.takes[0].assetIds,
    ).toEqual(["asset-piece-1", "asset-piece-2"]);

    // One file and several are the one shape: the list is what a take is, on
    // the wire and in the file, so neither half has to guess what the other
    // meant. A lone assetId an older document carries is still read.
    const single = buildStoryMokaFile();
    expect(Buffer.from(encodeMokaFile(single)).includes("assetIds")).toBe(true);
    expect(
      decodeMokaFile(encodeMokaFile(single)).stories![0].chapters[0].acts[0]
        .video.takes[0].assetIds,
    ).toEqual([one]);
  });

  it("keeps a telling's overview, and writes none when there is none", () => {
    const story = buildStoryMokaFile();
    story.stories![0].overview = "整部剧的概要。";
    const read = decodeMokaFile(encodeMokaFile(story));
    expect(read.stories![0].overview).toBe("整部剧的概要。");
    // A telling without an overview keeps the shape it came in with.
    const plain = decodeMokaFile(encodeMokaFile(buildStoryMokaFile()));
    expect("overview" in plain.stories![0]!).toBe(false);
  });

  it("reads a frame's shoot role, and reads the plain use as no word at all", () => {
    const story = buildStoryMokaFile();
    story.stories![0].chapters[0].acts[0].keyframes[0].filmRole =
      "firstLastFrame";
    const read = decodeMokaFile(encodeMokaFile(story));
    expect(read.stories![0].chapters[0].acts[0].keyframes[0].filmRole).toBe(
      "firstLastFrame",
    );
    // The frame beside it was never given a role: the plain use is the
    // absence, and a board that has never heard of roles keeps the shape it
    // came in with.
    expect(
      "filmRole" in read.stories![0].chapters[0].acts[0].keyframes[1],
    ).toBe(false);

    // A word this build does not read falls back to the plain use, the way
    // every other word of a board does.
    const raw = deserialize(
      Buffer.from(encodeMokaFile(buildStoryMokaFile())).subarray(4),
    ) as Record<string, unknown>;
    const storyDoc = (raw.stories as Record<string, unknown>[])[0];
    const chapters = storyDoc.chapters as Record<string, unknown>[];
    const acts = chapters[0].acts as Record<string, unknown>[];
    const frames = acts[0].keyframes as Record<string, unknown>[];
    frames[0].filmRole = "solo";
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);
    expect(
      decodeMokaFile(bytes).stories![0].chapters[0].acts[0].keyframes[0]
        .filmRole,
    ).toBe("reference");
  });

  it("keeps what moves apart from the still frame, and writes nothing when still", () => {
    const story = buildStoryMokaFile();
    const frames = story.stories![0].chapters[0].acts[0].keyframes;
    frames[0]!.motion = "灯一盏一盏亮起来。";
    delete frames[1]!.motion;
    const read = decodeMokaFile(encodeMokaFile(story));
    const held = read.stories![0].chapters[0].acts[0].keyframes;
    expect(held[0]?.motion).toBe("灯一盏一盏亮起来。");
    // A frame held still carries no motion field at all: the absence is what
    // the video prompt reads as nothing moving.
    expect("motion" in held[1]!).toBe(false);
  });

  it("keeps a shot's references, element and file alike", () => {
    const story = buildStoryMokaFile();
    const ids = storyIds();
    story.stories![0].chapters[0].acts[0].keyframes[0].references = [
      { elementId: ids.hero, name: "林" },
      { assetId: "asset-extra-1", name: "傍晚的暖光" },
    ];
    const read = decodeMokaFile(encodeMokaFile(story));
    expect(
      read.stories![0].chapters[0].acts[0].keyframes[0].references,
    ).toEqual([
      { elementId: ids.hero, name: "林" },
      { assetId: "asset-extra-1", name: "傍晚的暖光" },
    ]);
  });

  it("keeps an element's several references, and reads the one older documents kept", () => {
    const story = buildStoryMokaFile();
    const ids = storyIds();
    const hero = story.stories![0].elements.find(
      (element) => element.id === ids.hero,
    )!;
    hero.references = [
      { kind: "asset", assetId: "asset-ref-one" },
      { kind: "element", elementId: ids.scene },
    ];
    const read = decodeMokaFile(encodeMokaFile(story));
    const held = read.stories![0].elements.find(
      (element) => element.id === ids.hero,
    );
    expect(held?.references).toEqual(hero.references);

    const raw = deserialize(
      Buffer.from(encodeMokaFile(story)).subarray(4),
    ) as Record<string, unknown>;
    const storyDoc = (raw.stories as Record<string, unknown>[])[0];
    const elements = storyDoc.elements as Record<string, unknown>[];
    const older = elements.find((element) => element.id === ids.hero)!;
    const references = older.references as Record<string, unknown>[];
    delete older.references;
    older.reference = references[0];
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);
    expect(
      decodeMokaFile(bytes).stories![0].elements.find(
        (element) => element.id === ids.hero,
      )?.references,
    ).toEqual([hero.references[0]]);
  });

  it("keeps a shot the reader emptied with no references", () => {
    const story = buildStoryMokaFile();
    const frame = story.stories![0].chapters[0].acts[0].keyframes[0];
    frame.content = "雨下个不停。";
    frame.references = [];
    const bytes = encodeMokaFile(story);
    const raw = deserialize(Buffer.from(bytes).subarray(4)) as Record<
      string,
      unknown
    >;
    const chapters = (raw.stories as Record<string, unknown>[])[0]
      .chapters as Record<string, unknown>[];
    const frames = (chapters[0].acts as Record<string, unknown>[])[0]
      .keyframes as Record<string, unknown>[];
    // The emptied list is spelled out rather than left off: a document that
    // wrote nothing here would hand the shot back to the act's cast.
    expect(frames[0]).toMatchObject({ references: [] });
    expect(
      decodeMokaFile(bytes).stories![0].chapters[0].acts[0].keyframes[0]
        .references,
    ).toEqual([]);
  });

  it("reads the pictures older documents kept apart as the shot's references", () => {
    const story = buildStoryMokaFile();
    const raw = deserialize(
      Buffer.from(encodeMokaFile(story)).subarray(4),
    ) as Record<string, unknown>;
    const storyDoc = (raw.stories as Record<string, unknown>[])[0];
    const chapters = storyDoc.chapters as Record<string, unknown>[];
    const acts = chapters[0].acts as Record<string, unknown>[];
    const frames = acts[0].keyframes as Record<string, unknown>[];
    delete frames[0].references;
    frames[0].extraReferences = [
      { assetId: "asset-extra-1", note: "傍晚的暖光" },
    ];
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);
    const ids = storyIds();
    expect(
      decodeMokaFile(bytes).stories![0].chapters[0].acts[0].keyframes[0]
        .references,
    ).toEqual([
      { assetId: "asset-extra-1", name: "" },
      { elementId: ids.hero, name: "林" },
    ]);
  });

  it("recognizes the names a shot's words use into its references", () => {
    const story = buildStoryMokaFile();
    story.stories![0].chapters[0].acts[0].keyframes[0].content =
      "雨中的站台，`林`立在灯下。";
    delete story.stories![0].chapters[0].acts[0].keyframes[0].references;
    const read = decodeMokaFile(encodeMokaFile(story));
    const ids = storyIds();
    expect(
      read.stories![0].chapters[0].acts[0].keyframes[0].references,
    ).toEqual([{ elementId: ids.hero, name: "林" }]);
  });

  it("keeps the words a reader wrote for a clip's prompt", () => {
    const story = buildStoryMokaFile();
    story.stories![0].videoPromptOverrides = {
      "actVideo:chapter:act": {
        prompt: "A slow push through the rain.",
        auto: "0badcafe",
      },
    };
    expect(
      decodeMokaFile(encodeMokaFile(story)).stories![0].videoPromptOverrides,
    ).toEqual({
      "actVideo:chapter:act": {
        prompt: "A slow push through the rain.",
        auto: "0badcafe",
      },
    });
    // A telling nobody wrote for keeps the absence, not an empty map.
    expect(
      "videoPromptOverrides" in
        decodeMokaFile(encodeMokaFile(buildStoryMokaFile())).stories![0]!,
    ).toBe(false);
  });

  it("keeps the words a reader wrote for a picture's prompt", () => {
    const story = buildStoryMokaFile();
    story.stories![0].imagePromptOverrides = {
      "keyframe:chapter:act:frame": {
        prompt: "A still frame of the lantern.",
        auto: "0badcafe",
      },
    };
    expect(
      decodeMokaFile(encodeMokaFile(story)).stories![0].imagePromptOverrides,
    ).toEqual({
      "keyframe:chapter:act:frame": {
        prompt: "A still frame of the lantern.",
        auto: "0badcafe",
      },
    });
    // A telling nobody wrote for keeps the absence, not an empty map.
    expect(
      "imagePromptOverrides" in
        decodeMokaFile(encodeMokaFile(buildStoryMokaFile())).stories![0]!,
    ).toBe(false);
  });

  it("reads a story's reference limit whole, and one beyond the bound as the bound", () => {
    const story = buildStoryMokaFile();
    story.stories![0].maxReferenceImages = 7;
    expect(
      decodeMokaFile(encodeMokaFile(story)).stories![0].maxReferenceImages,
    ).toBe(7);

    // A number no command would accept is read as the nearest bound rather
    // than refusing the whole story.
    const beyond = buildStoryMokaFile();
    beyond.stories![0].maxReferenceImages = 99;
    expect(
      decodeMokaFile(encodeMokaFile(beyond)).stories![0].maxReferenceImages,
    ).toBe(REFERENCE_IMAGES_MAX);
  });

  it("gives a line of a telling written before lines had names one as it is read", () => {
    const moka = buildStoryMokaFile();
    const raw = deserialize(
      Buffer.from(encodeMokaFile(moka)).subarray(4),
    ) as Record<string, unknown>;
    const storyDoc = (raw.stories as Record<string, unknown>[])[0];
    const chapters = storyDoc.chapters as Record<string, unknown>[];
    const acts = chapters[0].acts as Record<string, unknown>[];
    const frames = acts[0].keyframes as Record<string, unknown>[];
    const dialogue = frames[0].dialogue as Record<string, unknown>[];
    for (const line of dialogue) delete line.id;
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);

    const read = decodeMokaFile(bytes);
    const lines = read.stories![0].chapters[0].acts[0].keyframes[0].dialogue;
    expect(lines[0]?.id).toBeTruthy();
    // The name is written out with the document, so the read after it — and
    // every ask made against it — knows the same line by the same name.
    const again = decodeMokaFile(encodeMokaFile(read));
    expect(
      again.stories![0].chapters[0].acts[0].keyframes[0].dialogue[0]?.id,
    ).toBe(lines[0]?.id);
  });

  it("round-trips the voice of the cast and of the narrator", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements[0].voice = {
      model: "voice-model",
      voice: "longxiaochun",
      rate: 1.2,
      instructions: "低沉、慢",
      referenceAssetId: "asset-hero-voice",
    };
    moka.stories![0].narrator = { model: "", voice: "旁白的音色", pitch: 0.9 };

    const read = decodeMokaFile(encodeMokaFile(moka));
    expect(read.stories![0].elements[0].voice).toEqual({
      model: "voice-model",
      voice: "longxiaochun",
      rate: 1.2,
      instructions: "低沉、慢",
      referenceAssetId: "asset-hero-voice",
    });
    expect(read.stories![0].narrator).toEqual({
      model: "",
      voice: "旁白的音色",
      pitch: 0.9,
    });
    // A voice that names no recording carries none, and none is written for
    // it: the second way of saying a voice is left off rather than emptied.
    expect("referenceAssetId" in read.stories![0].narrator!).toBe(false);
    // The other characters never said anything about a voice, and none is
    // written for them: a voice holding nothing is not a voice.
    expect("voice" in read.stories![0].elements[1]).toBe(false);
  });

  it("reads a telling stored before voices existed as having none", () => {
    const moka = buildStoryMokaFile();
    const raw = deserialize(
      Buffer.from(encodeMokaFile(moka)).subarray(4),
    ) as Record<string, unknown>;
    const story = (raw.stories as Record<string, unknown>[])[0];
    delete story.narrator;
    for (const element of story.elements as Record<string, unknown>[]) {
      delete element.voice;
    }
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);

    const read = decodeMokaFile(bytes);
    expect(read.stories![0].narrator).toBeUndefined();
    expect(read.stories![0].elements[0].voice).toBeUndefined();
    // And nothing is written about a voice that was never given one.
    const again = deserialize(
      Buffer.from(encodeMokaFile(read)).subarray(4),
    ) as Record<string, unknown>;
    const rewritten = (again.stories as Record<string, unknown>[])[0];
    expect("narrator" in rewritten).toBe(false);
    for (const element of rewritten.elements as Record<string, unknown>[]) {
      expect("voice" in element).toBe(false);
    }
  });

  it("reads the steps a document settled one place at a time as settled steps", () => {
    // A story written before the room confirmed whole steps said the same
    // thing a piece at a time: this is that document, put back on the wire.
    const moka = buildStoryMokaFile();
    const raw = deserialize(
      Buffer.from(encodeMokaFile(moka)).subarray(4),
    ) as Record<string, unknown>;
    const story = (raw.stories as Record<string, unknown>[])[0];
    delete story.confirmedSteps;
    for (const chapter of story.chapters as Record<string, unknown>[]) {
      chapter.synopsisConfirmed = true;
      for (const act of chapter.acts as Record<string, unknown>[]) {
        (act.video as Record<string, unknown>).confirmed = true;
        act.videoConfirmed = true;
        for (const frame of act.keyframes as Record<string, unknown>[]) {
          (frame.art as Record<string, unknown>).confirmed = true;
          (frame.video as Record<string, unknown>).confirmed = true;
        }
      }
    }
    for (const element of story.elements as Record<string, unknown>[]) {
      element.descriptionConfirmed = true;
      (element.main as Record<string, unknown>).confirmed = true;
      const turnaround = element.turnaround as
        Record<string, unknown> | undefined;
      if (turnaround !== undefined) turnaround.confirmed = true;
    }
    const bson = serialize(raw);
    const bytes = new Uint8Array(4 + bson.length);
    bytes.set(MOKA_MAGIC, 0);
    bytes.set(bson, 4);

    const read = decodeMokaFile(bytes);
    expect(read.stories![0].confirmedSteps).toEqual([
      "idea",
      "outline",
      "elements",
      "storyboard",
    ]);
    // And the answers themselves are not carried on: what a step keeps is
    // whether it was settled, not how many pieces it was settled in.
    expect("confirmed" in read.stories![0].elements[0].main).toBe(false);
    expect("synopsisConfirmed" in read.stories![0].chapters[0]).toBe(false);
  });

  it("reads a story's steps as settled only when it says so", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].confirmedSteps = [];
    expect(
      decodeMokaFile(encodeMokaFile(moka)).stories![0].confirmedSteps,
    ).toEqual([]);
  });

  /**
   * A media kind has no whitelist entry of its own for the child nodes holding
   * results past the first, so this is what keeps the encoder's shared tail
   * from losing them.
   */
  it("round-trips the extra results a generation leaves on child nodes", () => {
    const golden = buildGenerationMokaFile();
    const canvas = golden.canvas[0];
    const asked = canvas.nodes[1];
    const childId = "00000000-0000-7000-8000-0000000000f1";
    const firstAsset = "00000000-0000-7000-8000-0000000000e1";
    const secondAsset = "00000000-0000-7000-8000-0000000000e2";

    const askedData = asked.data as MediaNodeData;
    askedData.assetId = firstAsset;
    askedData.resultSlots = [
      {
        id: "slot-first",
        status: "succeeded",
        assetId: firstAsset,
        isPrimary: true,
      },
      {
        id: "slot-second",
        status: "succeeded",
        assetId: secondAsset,
        isPrimary: false,
      },
    ];
    askedData.resultNodeIds = [childId];

    canvas.nodes.push({
      id: childId,
      kind: "image",
      title: "Poster (2)",
      bounds: { x: 320, y: 240, width: 280, height: 220 },
      zIndex: 2,
      ports: derivePorts("image"),
      data: { assetId: secondAsset },
      createdAt: asked.createdAt,
      updatedAt: asked.updatedAt,
    });

    const decoded = decodeMokaFile(encodeMokaFile(golden));
    const decodedAsked = decoded.canvas[0].nodes[1].data as MediaNodeData;
    expect(decodedAsked.resultNodeIds).toEqual([childId]);
    expect(decodedAsked.resultSlots?.map((slot) => slot.assetId)).toEqual([
      firstAsset,
      secondAsset,
    ]);
    expect(decoded.canvas[0].nodes[2].id).toBe(childId);
    expect(normalize(decoded)).toEqual(normalize(golden));
  });

  it("round-trips what a local tool made of a card's own picture", () => {
    const golden = buildGenerationMokaFile();
    const asked = golden.canvas[0].nodes[1];
    const data = asked.data as MediaNodeData;
    data.assetId = "asset-source";
    data.resultSlots = [
      {
        id: "result",
        status: "succeeded",
        assetId: "asset-source",
        isPrimary: true,
      },
      {
        id: "result-2",
        status: "succeeded",
        assetId: "asset-cell-1",
        isPrimary: false,
        source: {
          kind: "local",
          tool: "split",
          params: { rows: 2, cols: 2 },
          fromAssetId: "asset-source",
        },
      },
    ];

    const decoded = decodeMokaFile(encodeMokaFile(golden));

    expect(
      (decoded.canvas[0].nodes[1].data as MediaNodeData).resultSlots?.[1]
        .source,
    ).toEqual({
      kind: "local",
      tool: "split",
      params: { rows: 2, cols: 2 },
      fromAssetId: "asset-source",
    });
  });

  it("drops a candidate's source that does not say what made it", () => {
    const produced = buildCanvasStoryMokaFile();
    const bytes = rewriteRaw(produced, (raw) => {
      const nodes = (raw.canvas as Record<string, unknown>[])[0]
        .nodes as Record<string, unknown>[];
      const image = nodes.find((node) => node.kind === "image")!;
      const slots = (image.data as Record<string, unknown>)
        .resultSlots as Record<string, unknown>[];
      slots[0].source = { kind: "local", tool: "split", params: {} };
    });

    const { moka, report } = decodeMokaFileWithReport(bytes);

    const image = moka.canvas[0].nodes.find((node) => node.kind === "image")!;
    const slot = (image.data as MediaNodeData).resultSlots![0];
    expect(slot.source).toBeUndefined();
    expect(report.issues.map((issue) => issue.field)).toContain(
      "data.resultSlots[0].source",
    );
  });

  it("rejects a resource path that escapes the project root", () => {
    const golden = buildGoldenMokaFile();
    golden.resources.images[0].path = "../outside.png";
    const encoded = encodeMokaFile(golden);
    try {
      decodeMokaFile(encoded);
      expect.unreachable();
    } catch (error) {
      expect((error as MokaCodecError).code).toBe("PATH_ESCAPE");
    }
  });

  it("enforces the encoded size cap", () => {
    const golden = buildGoldenMokaFile();
    expect(() => encodeMokaFile(golden, 16)).toThrowError(MokaCodecError);
    try {
      encodeMokaFile(golden, 16);
    } catch (error) {
      expect((error as MokaCodecError).code).toBe("MOKA_TOO_LARGE");
    }
  });

  it("round-trips the conversations a canvas carries", () => {
    const carried = buildConversationMokaFile();
    const decoded = decodeMokaFile(encodeMokaFile(carried));
    expect(normalize(decoded)).toEqual(normalize(carried));
  });

  /**
   * The shared pair the other language reads: it decodes the binary to this
   * model and writes the binary back byte for byte, so what a conversation
   * looks like on the disk is one contract rather than two opinions about it.
   */
  it("matches the shared conversation fixtures", () => {
    const carried = buildConversationMokaFile();
    const encoded = encodeMokaFile(carried);
    const json = `${JSON.stringify(carried, null, 2)}\n`;

    if (
      process.env.UPDATE_FIXTURES === "1" ||
      !existsSync(CONVERSATION_BINARY)
    ) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(CONVERSATION_BINARY, encoded);
      writeFileSync(CONVERSATION_JSON, json);
    }

    expect(
      Buffer.from(readFileSync(CONVERSATION_BINARY)).equals(
        Buffer.from(encoded),
      ),
    ).toBe(true);
    expect(readFileSync(CONVERSATION_JSON, "utf8")).toBe(json);
  });

  /**
   * The field came in without a schema version of its own, so a document stored
   * before it existed has to read as carrying no conversations and write back
   * unchanged — otherwise opening an old project would quietly rewrite it.
   */
  it("reads a document stored before conversations existed as carrying none", () => {
    const stored = new Uint8Array(readFileSync(GOLDEN_BINARY));
    const decoded = decodeMokaFile(stored);
    expect(decoded.canvas.map((canvas) => canvas.sessions)).toEqual([
      undefined,
      undefined,
    ]);
    expect(
      Buffer.from(encodeMokaFile(decoded)).equals(Buffer.from(stored)),
    ).toBe(true);
  });

  it("round-trips what the shelf says about an asset", () => {
    const shelf = buildShelfMokaFile();
    const decoded = decodeMokaFile(encodeMokaFile(shelf));
    expect(normalize(decoded)).toEqual(normalize(shelf));
  });

  /**
   * The shared pair the other language reads: it decodes the binary to this
   * model and writes the binary back byte for byte, so what the shelf looks
   * like on the disk is one contract rather than two opinions about it.
   */
  it("matches the shared shelf fixtures", () => {
    const shelf = buildShelfMokaFile();
    const encoded = encodeMokaFile(shelf);
    const json = `${JSON.stringify(shelf, null, 2)}\n`;

    if (process.env.UPDATE_FIXTURES === "1" || !existsSync(SHELF_BINARY)) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(SHELF_BINARY, encoded);
      writeFileSync(SHELF_JSON, json);
    }

    expect(
      Buffer.from(readFileSync(SHELF_BINARY)).equals(Buffer.from(encoded)),
    ).toBe(true);
    expect(readFileSync(SHELF_JSON, "utf8")).toBe(json);
  });

  it("round-trips the canvas tree", () => {
    const tree = buildTreeMokaFile();
    const decoded = decodeMokaFile(encodeMokaFile(tree));
    expect(normalize(decoded)).toEqual(normalize(tree));
  });

  /**
   * The shared pair the other language reads: it decodes the binary to this
   * model and writes the binary back byte for byte, so where a board sits in
   * the tree is one contract rather than two opinions about it.
   */
  it("matches the shared tree fixtures", () => {
    const tree = buildTreeMokaFile();
    const encoded = encodeMokaFile(tree);
    const json = `${JSON.stringify(tree, null, 2)}\n`;

    if (process.env.UPDATE_FIXTURES === "1" || !existsSync(TREE_BINARY)) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(TREE_BINARY, encoded);
      writeFileSync(TREE_JSON, json);
    }

    expect(
      Buffer.from(readFileSync(TREE_BINARY)).equals(Buffer.from(encoded)),
    ).toBe(true);
    expect(readFileSync(TREE_JSON, "utf8")).toBe(json);
  });

  it("reads an asset stored before the shelf existed as saying nothing", () => {
    const stored = new Uint8Array(readFileSync(GOLDEN_BINARY));
    const decoded = decodeMokaFile(stored);
    const said = decoded.resources.images[0];
    expect([
      said.tags,
      said.note,
      said.favorite,
      said.origin,
      said.keyword,
    ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(
      Buffer.from(encodeMokaFile(decoded)).equals(Buffer.from(stored)),
    ).toBe(true);
  });

  /**
   * A word the shelf does not know is written back as it was read rather than
   * dropped: validation is the one that says it is wrong, and quietly rewriting
   * a document to agree with a newer vocabulary would lose what it had in it.
   */
  it("carries an origin outside the vocabulary through unchanged", () => {
    const shelf = buildShelfMokaFile();
    const entry: { origin?: string } = shelf.resources.images[0];
    entry.origin = "inherited";
    const decoded = decodeMokaFile(encodeMokaFile(shelf));
    expect(decoded.resources.images[0].origin).toBe("inherited");
  });

  it("round-trips the cut timeline semantically", () => {
    const cut = buildCutMokaFile();
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    expect(normalize(decoded)).toEqual(normalize(cut));
    const style = decoded.timelines![0].clips[3].text!.style;
    expect([style.strokeWidth, style.strokeColor, style.background]).toEqual([
      4,
      "#101010",
      null,
    ]);
  });

  it("carries a text block's placement, turn, spacing and fade", () => {
    const cut = buildCutMokaFile();
    const caption = cut.timelines![0].clips.find((clip) => clip.text)!;
    caption.text!.style = {
      ...caption.text!.style,
      x: 0.25,
      y: 0.8,
      rotation: 15,
      letterSpacing: 2,
      fadeMs: 300,
      shadow: { color: "#112233", offsetX: 2, offsetY: 3, blur: 4 },
      enter: "zoom",
      enterMs: 450,
      lineHeight: 1.6,
    };
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    const style = decoded.timelines![0].clips.find(
      (clip) => clip.id === caption.id,
    )!.text!.style;
    expect([
      style.x,
      style.y,
      style.rotation,
      style.letterSpacing,
      style.fadeMs,
      style.shadow,
      style.enter,
      style.enterMs,
      style.lineHeight,
    ]).toEqual([
      0.25,
      0.8,
      15,
      2,
      300,
      { color: "#112233", offsetX: 2, offsetY: 3, blur: 4 },
      "zoom",
      450,
      1.6,
    ]);
  });

  it("carries a blend mode", () => {
    const cut = buildCutMokaFile();
    const clip = cut.timelines![0].clips[0];
    clip.blend = "screen";
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    expect(
      decoded.timelines![0].clips.find((each) => each.id === clip.id)!.blend,
    ).toBe("screen");
  });

  it("carries motion keys", () => {
    const cut = buildCutMokaFile();
    const clip = cut.timelines![0].clips[0];
    clip.keyframes = [
      { atMs: 0, scale: 1, x: 0 },
      { atMs: 1_000, scale: 1.4, x: 0.2, y: -0.1 },
    ];
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    expect(
      decoded.timelines![0].clips.find((each) => each.id === clip.id)!
        .keyframes,
    ).toEqual(clip.keyframes);
  });

  it("carries a shaped mask", () => {
    const cut = buildCutMokaFile();
    const clip = cut.timelines![0].clips[0];
    clip.mask = {
      shape: "ellipse",
      x: 0.4,
      y: 0.6,
      width: 0.5,
      height: 0.3,
      feather: 0.08,
    };
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    expect(
      decoded.timelines![0].clips.find((each) => each.id === clip.id)!.mask,
    ).toEqual(clip.mask);
  });

  it("carries a LUT look and its mix", () => {
    const cut = buildCutMokaFile();
    const clip = cut.timelines![0].clips[0];
    clip.look = "asset-lut";
    clip.lookIntensity = 0.4;
    clip.gradeEnabled = false;
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    const held = decoded.timelines![0].clips.find(
      (each) => each.id === clip.id,
    )!;
    expect([held.look, held.lookIntensity, held.gradeEnabled]).toEqual([
      "asset-lut",
      0.4,
      false,
    ]);
  });

  it("keeps the cut timeline byte-canonical on re-save", () => {
    const cut = buildCutMokaFile();
    const first = encodeMokaFile(cut);
    const second = encodeMokaFile(decodeMokaFile(first));
    expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true);
  });

  it("carries white balance with the grade and leaves neutral off", () => {
    const cut = buildCutMokaFile();
    const graded = cut.timelines![0].clips.find((clip) => clip.adjust)!;
    graded.adjust = {
      ...graded.adjust!,
      temperature: 0.4,
      tint: -0.25,
    };
    const decoded = decodeMokaFile(encodeMokaFile(cut));
    expect(
      decoded.timelines![0].clips.find((clip) => clip.id === graded.id)!.adjust,
    ).toEqual(graded.adjust);
  });

  /**
   * The shared pair the other language reads: it decodes the binary to this
   * model and writes the binary back byte for byte, so what a cut timeline
   * looks like on the disk is one contract rather than two opinions about it.
   */
  it("matches the shared cut fixtures", () => {
    const cut = buildCutMokaFile();
    const encoded = encodeMokaFile(cut);
    const json = `${JSON.stringify(cut, null, 2)}\n`;

    if (process.env.UPDATE_FIXTURES === "1" || !existsSync(CUT_BINARY)) {
      mkdirSync(FIXTURE_DIR, { recursive: true });
      writeFileSync(CUT_BINARY, encoded);
      writeFileSync(CUT_JSON, json);
    }

    expect(
      Buffer.from(readFileSync(CUT_BINARY)).equals(Buffer.from(encoded)),
    ).toBe(true);
    expect(readFileSync(CUT_JSON, "utf8")).toBe(json);
  });

  /**
   * The other language refuses an enum word it does not know when it
   * deserializes, so the reader here has to refuse the same bytes: a word
   * two builds read differently must not pass through either of them.
   */
  it("refuses an enum word this build does not read", () => {
    const breakages: ((cut: MokaFile) => void)[] = [
      (cut) => {
        cut.timelines![0].tracks[0].kind = "subtitle" as never;
      },
      (cut) => {
        cut.timelines![0].clips[0].kind = "sticker" as never;
      },
      (cut) => {
        cut.timelines![0].clips[3].text!.style.align = "justify" as never;
      },
      (cut) => {
        cut.timelines![0].clips[3].text!.style.position = "middle" as never;
      },
    ];
    for (const breakIt of breakages) {
      const cut = buildCutMokaFile();
      breakIt(cut);
      try {
        decodeMokaFile(encodeMokaFile(cut));
        expect.unreachable();
      } catch (error) {
        expect((error as MokaCodecError).code).toBe("MOKA_BSON_INVALID");
      }
    }
  });
});
