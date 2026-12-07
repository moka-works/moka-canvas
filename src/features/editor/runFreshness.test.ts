import { describe, expect, it } from "vitest";
import {
  applyCommands,
  defaultGenerationSpec,
  type GenerationSpec,
  type MokaFile,
  type NodeData,
  type NodeKind,
  type WorkflowNode,
} from "../../shared/domain";
import { buildCanvasStoryMokaFile } from "../../shared/domain/fixtures";
import {
  batchNeedsRun,
  nodeFreshness,
  nodeHasResult,
  projectionDriftIds,
} from "./runFreshness";

const CURRENT = "fnv1a64:1111111111111111";
const NEXT = "fnv1a64:2222222222222222";
const THIRD = "fnv1a64:3333333333333333";

function setup(): { moka: MokaFile; node: WorkflowNode } {
  const moka = buildCanvasStoryMokaFile();
  const node = moka.canvas[0].nodes.find((held) => held.kind === "image")!;
  node.data = {
    ...node.data,
    generation: {
      ...defaultGenerationSpec("image")!,
      model: "painter",
      prompt: "Hero at the station",
    },
  };
  node.run = { digest: CURRENT, at: "2026-01-01T00:00:00.000Z" };
  const slots = (node.data as { resultSlots?: { digest?: string }[] })
    .resultSlots;
  if (slots?.[0]) slots[0].digest = CURRENT;
  return { moka, node };
}

function read(
  moka: MokaFile,
  node: WorkflowNode,
  currentDigest = CURRENT,
  storyDrift = false,
) {
  return nodeFreshness({
    moka,
    canvas: moka.canvas[0],
    node,
    currentDigest,
    storyDrift,
  });
}

/** A standalone card, for the rules that do not need a story behind them. */
function card(
  kind: NodeKind,
  data: NodeData,
  run?: WorkflowNode["run"],
): WorkflowNode {
  return {
    id: `card-${kind}`,
    kind,
    title: kind,
    bounds: { x: 0, y: 0, width: 240, height: 160 },
    zIndex: 0,
    ports: [],
    data,
    ...(run === undefined ? {} : { run }),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("node freshness", () => {
  it.each([
    ["a parameter", NEXT],
    ["a resolved model", THIRD],
    ["an upstream result", "fnv1a64:4444444444444444"],
  ])("marks %s changing the current input as stale", (_what, digest) => {
    const { moka, node } = setup();
    expect(read(moka, node)).toMatchObject({
      resultStale: false,
      resultStaleVisible: false,
    });
    expect(read(moka, node, digest)).toMatchObject({
      resultStale: true,
      resultStaleVisible: true,
    });
  });

  it("does not move the digest reading for layout or presentation edits", () => {
    const { moka, node } = setup();
    node.bounds = { ...node.bounds, x: 900, y: -400, width: 500 };
    node.title = "A new title";
    node.zIndex += 10;
    expect(read(moka, node).resultStale).toBe(false);
  });

  it("keeps story, result, and archive drift independent and simultaneous", () => {
    const { moka, node } = setup();
    const story = moka.stories![0];
    const hero = story.elements.find((element) =>
      node.story?.target.kind === "element"
        ? element.id === node.story.target.elementId
        : false,
    )!;
    hero.main.takes.push({
      assetIds: ["another-take"],
      createdAt: "2026-01-02T00:00:00.000Z",
    });

    const all = read(moka, node, NEXT, true);
    expect(all).toMatchObject({
      storyDrift: true,
      resultStale: true,
      archiveDrift: true,
    });
    expect(read(moka, node, NEXT, false).storyDrift).toBe(false);
    expect(read(moka, node, CURRENT, true).resultStale).toBe(false);
    hero.main.takes.pop();
    expect(read(moka, node, NEXT, true).archiveDrift).toBe(false);
  });

  it("dismisses only the badge for one digest, never the planner's stale fact", () => {
    const { moka, node } = setup();
    node.runDismissed = NEXT;
    const dismissed = read(moka, node, NEXT);
    expect(dismissed.resultStaleVisible).toBe(false);
    expect(batchNeedsRun(dismissed)).toBe(true);

    const changedAgain = read(moka, node, THIRD);
    expect(changedAgain.resultStaleVisible).toBe(true);
    expect(batchNeedsRun(changedAgain)).toBe(true);
  });

  it("requires a new stamp for a legacy result but excuses pure material", () => {
    const { moka, node } = setup();
    node.run = undefined;
    expect(read(moka, node).resultStale).toBe(true);

    delete (node.data as { generation?: unknown }).generation;
    expect(read(moka, node).resultStale).toBe(false);
  });

  it("asks an extension that answered before stamps existed to run again", () => {
    const { moka } = setup();
    const answered = card("extension", {
      extension: {
        extensionId: "nodes/example",
        definitionVersion: 1,
        apiVersion: 1,
        contractHash: "contract",
        bindings: {},
        outputs: { out: [{ type: "text", text: "an old answer" }] },
      },
      parameters: {},
    });
    expect(nodeHasResult(answered)).toBe(true);
    expect(read(moka, answered).resultStale).toBe(true);

    // An extension that never answered has nothing to be stale about.
    const empty = card("extension", {
      extension: {
        extensionId: "nodes/example",
        definitionVersion: 1,
        apiVersion: 1,
        contractHash: "contract",
        bindings: {},
      },
      parameters: {},
    });
    expect(nodeHasResult(empty)).toBe(false);
    expect(read(moka, empty).resultStale).toBe(false);
  });

  it("never reads hand-written text as a result", () => {
    const { moka } = setup();
    const written = card("text", { content: "Source material I typed" });
    expect(nodeHasResult(written)).toBe(false);
    expect(read(moka, written).resultStale).toBe(false);

    // The same card is an answer once a run stamped it, and stale as soon as
    // its input moves.
    const answered = card(
      "text",
      { content: "An answer", generation: defaultGenerationSpec("text")! },
      { digest: CURRENT, at: "2026-01-01T00:00:00.000Z" },
    );
    expect(nodeHasResult(answered)).toBe(true);
    expect(read(moka, answered).resultStale).toBe(false);
    expect(read(moka, answered, NEXT).resultStale).toBe(true);
  });

  it("does not call a node with no result stale, or guess before digest arrives", () => {
    const { moka, node } = setup();
    node.data = {
      generation: (node.data as { generation?: GenerationSpec }).generation,
    };
    node.run = undefined;
    expect(read(moka, node).resultStale).toBe(false);
    expect(
      nodeFreshness({
        moka,
        canvas: moka.canvas[0],
        node,
      }).digestReady,
    ).toBe(false);
  });

  it("follows the primary ResultSlot and rejects a mismatched node.run", () => {
    const { moka, node } = setup();
    const data = node.data as {
      resultSlots: {
        id: string;
        status: "succeeded";
        assetId: string;
        isPrimary: boolean;
        runId?: string;
        digest?: string;
      }[];
    };
    data.resultSlots.push({
      id: "other",
      status: "succeeded",
      assetId: "other-asset",
      isPrimary: false,
      runId: "run-other",
      digest: NEXT,
    });
    expect(read(moka, node).resultStale).toBe(false);

    data.resultSlots[0].isPrimary = false;
    data.resultSlots[1].isPrimary = true;
    expect(read(moka, node, NEXT).resultStale).toBe(true);
    node.run!.digest = NEXT;
    expect(read(moka, node, NEXT).resultStale).toBe(false);

    // A run id without that run's digest cannot prove which input made it.
    delete data.resultSlots[1].digest;
    expect(read(moka, node, NEXT).resultStale).toBe(true);
  });

  it("derives story drift from projection updates, not result or archive state", () => {
    const ids = projectionDriftIds({
      updateNodes: [{ id: "one" }],
      markDraft: [{ id: "two" }],
    });
    expect([...ids].sort()).toEqual(["one", "two"]);
  });
});

describe("dismissNodeStale document command", () => {
  it("writes only runDismissed and restores its previous value on undo", () => {
    const { moka, node } = setup();
    node.runDismissed = "before";
    const run = node.run;
    const command = {
      type: "dismissNodeStale" as const,
      canvasId: moka.canvas[0].id,
      nodeId: node.id,
      currentDigest: NEXT,
    };
    const applied = applyCommands(moka, [command]);
    const changed = applied.next.canvas[0].nodes.find(
      (held) => held.id === node.id,
    )!;
    expect(changed.runDismissed).toBe(NEXT);
    expect(changed.run).toEqual(run);
    expect(changed.data).toEqual(node.data);

    // The undo is the same command carrying what was there, so a card that had
    // no dismissal at all can be put back without a second dismissal standing
    // in for "none".
    expect(applied.inverse).toEqual([
      {
        type: "dismissNodeStale",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        currentDigest: "before",
      },
    ]);
    const undone = applyCommands(applied.next, applied.inverse).next;
    const restored = undone.canvas[0].nodes.find(
      (held) => held.id === node.id,
    )!;
    expect(restored.runDismissed).toBe("before");
    expect(restored.run).toEqual(run);
  });

  it("clears a dismissal through the command's null", () => {
    const { moka, node } = setup();
    node.runDismissed = NEXT;
    const cleared = applyCommands(moka, [
      {
        type: "dismissNodeStale",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        currentDigest: null,
      },
    ]);
    const held = cleared.next.canvas[0].nodes.find(
      (candidate) => candidate.id === node.id,
    )!;
    expect(held.runDismissed).toBeUndefined();
    expect(cleared.inverse).toEqual([
      {
        type: "dismissNodeStale",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        currentDigest: NEXT,
      },
    ]);
  });

  it("refuses a dismissal for a node that is not there", () => {
    const { moka } = setup();
    expect(() =>
      applyCommands(moka, [
        {
          type: "dismissNodeStale",
          canvasId: moka.canvas[0].id,
          nodeId: "missing",
          currentDigest: NEXT,
        },
      ]),
    ).toThrow();
  });

  it("cannot be reached through a node patch or a projection patch", () => {
    const { moka, node } = setup();
    const run = node.run;
    const dismissed = node.runDismissed;
    // What an untrusted payload would send if the two dedicated fields were
    // reachable through the general writers.
    const forged = {
      ...node.data,
      run: { digest: NEXT, at: "2026-02-02T00:00:00.000Z" },
      runDismissed: NEXT,
    };
    const patched = applyCommands(moka, [
      {
        type: "updateNode",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        patch: { title: "Renamed", data: forged as never },
      },
      {
        type: "projectionPatch",
        canvasId: moka.canvas[0].id,
        nodeId: node.id,
        patch: {
          assetId: (node.data as { assetId?: string }).assetId ?? null,
        },
      },
    ]);
    const held = patched.next.canvas[0].nodes.find(
      (candidate) => candidate.id === node.id,
    )!;
    expect(held.title).toBe("Renamed");
    expect(held.run).toEqual(run);
    expect(held.runDismissed).toBe(dismissed);
  });
});
