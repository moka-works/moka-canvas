import { describe, expect, it } from "vitest";
import {
  buildCanvasStoryMokaFile,
  buildGenerationMokaFile,
  buildGoldenMokaFile,
  canvasStoryIds,
  generationNodeIds,
  goldenNodeIds,
} from "../../../shared/domain/fixtures";
import {
  createDirectorNode,
  createDirectorScene,
  findNode,
  mentionNodeIds,
  type GenerationSpec,
  type MokaFile,
  type WorkflowNode,
} from "../../../shared/domain";
import { mentionToken } from "../canvas/mentions";
import { buildFragment, instantiateFragment } from "./clipboard";

const ids = generationNodeIds();

/** The ask a node carries, which every node in these fixtures has but one. */
function asked(node: WorkflowNode): GenerationSpec {
  const spec = (node.data as { generation?: GenerationSpec }).generation;
  if (!spec) throw new Error("the node carries an ask");
  return spec;
}

function copyOf(nodes: WorkflowNode[], title: string): WorkflowNode {
  const found = nodes.find((node) => node.title === title);
  if (!found) throw new Error(`the copies include ${title}`);
  return found;
}

function instantiate(moka: MokaFile, nodeIds: string[]) {
  const canvas = moka.canvas[0];
  const fragment = buildFragment(canvas, nodeIds);
  if (!fragment) throw new Error("the nodes are on the canvas");
  return instantiateFragment(fragment, moka, { x: 0, y: 400 });
}

describe("what a copy is pointed at", () => {
  it("points a copied ask at the copies beside it", () => {
    const moka = buildGenerationMokaFile();

    const { nodes } = instantiate(moka, [ids.text, ids.image]);
    const words = copyOf(nodes, "Brief");
    const poster = copyOf(nodes, "Poster");
    expect(words.id).not.toBe(ids.text);

    // Both the words in the ask and the list written beside them follow the
    // copy, so what arrives asks about the node that arrived with it rather
    // than the one that was left on the other canvas.
    expect(asked(poster).prompt).toBe(
      `Paint ${mentionToken(words.id)} as a poster.`,
    );
    expect(asked(poster).referenceNodeIds).toEqual([words.id]);
  });

  it("leaves a mention of a node that was not copied alone", () => {
    const moka = buildGenerationMokaFile();

    const { nodes } = instantiate(moka, [ids.image]);
    const poster = copyOf(nodes, "Poster");

    // The ask still names the node it was written about. It is not this
    // canvas's business to guess at a replacement, and the panel says so when
    // the name cannot be reached from here.
    expect(mentionNodeIds(asked(poster).prompt)).toEqual([ids.text]);
    expect(asked(poster).referenceNodeIds).toEqual([ids.text]);
  });

  it("moves the mentions it carries and keeps the words around them", () => {
    const moka = buildGenerationMokaFile();
    const canvas = moka.canvas[0];
    const words = findNode(canvas, ids.text);
    if (!words) throw new Error("the fixture carries the brief");

    // A short id, so the token that replaces it is a different length: what
    // follows in the sentence has to survive being written around.
    words.id = "brief";
    for (const edge of canvas.edges) {
      if (edge.source.nodeId === ids.text) edge.source.nodeId = "brief";
    }
    asked(copyOf(canvas.nodes, "Poster")).prompt =
      "Paint @[node:brief] beside @[node:elsewhere] in ink.";

    const { nodes } = instantiate(moka, ["brief", ids.image]);
    const poster = copyOf(nodes, "Poster");
    const carried = copyOf(nodes, "Brief");

    expect(asked(poster).prompt).toBe(
      `Paint ${mentionToken(carried.id)} beside @[node:elsewhere] in ink.`,
    );
  });

  it("copies a node that was never asked anything", () => {
    const golden = goldenNodeIds();
    const moka = buildGoldenMokaFile();

    const { nodes } = instantiate(moka, [golden.text]);

    expect(copyOf(nodes, "Brief").data).toEqual(
      findNode(moka.canvas[0], golden.text)?.data,
    );
  });
});

describe("detached story fragments", () => {
  it("copies ordinary cards from a mixed selection but never a script", () => {
    const moka = buildCanvasStoryMokaFile();
    const canvas = moka.canvas[0];
    const image = canvas.nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    image.data = {
      ...image.data,
      resultNodeIds: ["old-result-card"],
    };
    const original = structuredClone(image);

    const fragment = buildFragment(canvas, [
      canvasStoryIds().script,
      image.id,
    ])!;

    expect(fragment.nodes).toHaveLength(1);
    const copy = fragment.nodes[0];
    expect(copy.id).toBe(image.id);
    expect(copy.story).toBeUndefined();
    expect(copy.run).toBeUndefined();
    expect(copy.runDismissed).toBeUndefined();
    expect(copy.data).toEqual({
      assetId: (original.data as { assetId?: string }).assetId,
      resultSlots: [],
      resultNodeIds: [],
    });
    // Building a clipboard fragment must not detach the card left on canvas.
    expect(image).toEqual(original);
  });

  it("defensively strips scripts, links, runs and result snapshots on paste", () => {
    const source = buildCanvasStoryMokaFile();
    const canvas = source.canvas[0];
    const image = canvas.nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    const script = canvas.nodes.find((node) => node.kind === "script")!;
    const fragment = buildFragment(canvas, [image.id])!;
    // Simulate an old or hand-authored clipboard payload. Instantiation is a
    // security boundary too, not only a consumer of this session's buildFragment.
    fragment.nodes[0].story = structuredClone(image.story);
    fragment.nodes[0].run = structuredClone(image.run);
    fragment.nodes[0].runDismissed = image.runDismissed;
    fragment.nodes[0].data = {
      ...fragment.nodes[0].data,
      resultSlots: [
        {
          id: "result",
          status: "succeeded" as const,
          assetId: "asset-hero-main",
          isPrimary: true,
        },
      ],
      resultNodeIds: ["old-result-card"],
    };
    fragment.nodes.push(structuredClone(script));

    const target = buildCanvasStoryMokaFile();
    const made = instantiateFragment(fragment, target, { x: 0, y: 0 });

    expect(made.nodes).toHaveLength(1);
    expect(made.nodes[0].kind).toBe("image");
    expect(made.nodes[0].story).toBeUndefined();
    expect(made.nodes[0].run).toBeUndefined();
    expect(made.nodes[0].runDismissed).toBeUndefined();
    // The primary file is portable; the result-picker history is not.
    expect(made.nodes[0].data).toEqual({
      assetId: "asset-hero-main",
      resultSlots: [],
      resultNodeIds: [],
    });
  });

  it("keeps the extension bindings but none of its delivered snapshots", () => {
    const moka = buildGoldenMokaFile();
    const node = structuredClone(moka.canvas[0].nodes[0]);
    node.id = "extension-copy";
    node.kind = "extension";
    node.data = {
      extension: {
        extensionId: "example",
        definitionVersion: 1,
        apiVersion: 1,
        contractHash: "contract",
        bindings: { model: "local-model" },
        outputs: { out: [{ type: "text", text: "old answer" }] },
        runId: "old-run",
        outputsUpdatedAt: "2026-01-01T00:00:00.000Z",
      },
      parameters: {},
      resultSlots: [],
      resultNodeIds: ["old-result-card"],
    };
    moka.canvas[0].nodes.push(node);

    const made = instantiate(moka, [node.id]);

    expect(made.nodes[0].data).toEqual({
      extension: {
        extensionId: "example",
        definitionVersion: 1,
        apiVersion: 1,
        contractHash: "contract",
        bindings: { model: "local-model" },
      },
      parameters: {},
      resultSlots: [],
      resultNodeIds: [],
    });
  });
});

describe("a copied director desk", () => {
  it("takes a stage of its own that the original cannot edit", () => {
    const moka = buildGoldenMokaFile();
    const scene = createDirectorScene("Desk");
    const desk = createDirectorNode(scene, { x: 0, y: 0 });
    moka.directorScenes = [scene];
    moka.canvas[0].nodes.push(desk);

    const fragment = buildFragment(moka.canvas[0], [desk.id], moka);
    if (!fragment) throw new Error("the desk is on the canvas");
    expect(fragment.directorScenes).toHaveLength(1);

    const made = instantiateFragment(fragment, moka, { x: 0, y: 400 });
    expect(made.scenes).toHaveLength(1);
    expect(made.scenes[0].id).not.toBe(scene.id);
    const copy = made.nodes[0];
    expect(
      (copy.data as { director: { sceneId: string } }).director.sceneId,
    ).toBe(made.scenes[0].id);
  });

  it("carries its stage into a project that has never held it", () => {
    const source = buildGoldenMokaFile();
    const scene = createDirectorScene("Desk");
    const desk = createDirectorNode(scene, { x: 0, y: 0 });
    source.directorScenes = [scene];
    source.canvas[0].nodes.push(desk);
    const fragment = buildFragment(source.canvas[0], [desk.id], source);
    if (!fragment) throw new Error("the desk is on the canvas");

    // A second project has its own document and no scene of that id.
    const target = buildGoldenMokaFile();
    const made = instantiateFragment(fragment, target, { x: 0, y: 0 });
    expect(made.scenes).toHaveLength(1);
    expect(made.scenes[0].title).toBe("Desk");
    expect(
      (made.nodes[0].data as { director: { sceneId: string } }).director
        .sceneId,
    ).toBe(made.scenes[0].id);
  });

  it("starts the copied desk without the original's delivered files", () => {
    const moka = buildGoldenMokaFile();
    const scene = createDirectorScene("Desk");
    const desk = createDirectorNode(scene, { x: 0, y: 0 });
    (desk.data as { director: Record<string, unknown> }).director = {
      sceneId: scene.id,
      frameAssetId: "frame-asset",
      blockingAssetId: "blocking-asset",
      frameShotId: scene.shots[0].id,
      directionText: "a delivered shot",
      deliveredAt: new Date().toISOString(),
    };
    moka.directorScenes = [scene];
    moka.canvas[0].nodes.push(desk);
    const fragment = buildFragment(moka.canvas[0], [desk.id], moka);
    if (!fragment) throw new Error("the desk is on the canvas");

    const made = instantiateFragment(fragment, moka, { x: 0, y: 0 });
    expect(made.nodes[0].data).toEqual({
      director: { sceneId: made.scenes[0].id },
    });
  });
});
