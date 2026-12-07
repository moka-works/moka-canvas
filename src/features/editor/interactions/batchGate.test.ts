import { describe, expect, it } from "vitest";
import type { NodeId } from "../../../shared/domain";
import type { BatchItemStatus } from "../stores/batchStore";
import { gateBatchItems } from "./batchGate";

function item(nodeId: string, dependencies: string[] = []) {
  return { nodeId: nodeId as NodeId, dependencies: dependencies as NodeId[] };
}

function statuses(
  held: Partial<Record<string, BatchItemStatus>>,
): Record<NodeId, BatchItemStatus> {
  return held as Record<NodeId, BatchItemStatus>;
}

describe("what a batch may submit next", () => {
  it("hands out a node only once every node it reads is done", () => {
    const items = [item("a"), item("b", ["a"]), item("c", ["b"])];

    expect(
      gateBatchItems(
        items,
        statuses({ a: "queued", b: "queued", c: "queued" }),
        4,
      ),
    ).toEqual({
      ready: ["a"],
      blocked: [],
    });
    expect(
      gateBatchItems(
        items,
        statuses({ a: "running", b: "queued", c: "queued" }),
        4,
      ),
    ).toEqual({
      ready: [],
      blocked: [],
    });
    expect(
      gateBatchItems(
        items,
        statuses({ a: "done", b: "queued", c: "queued" }),
        4,
      ),
    ).toEqual({
      ready: ["b"],
      blocked: [],
    });
    expect(
      gateBatchItems(items, statuses({ a: "done", b: "done", c: "queued" }), 4),
    ).toEqual({
      ready: ["c"],
      blocked: [],
    });
  });

  it("keeps a wave in plan order and never hands out more than it is given room for", () => {
    const items = [item("a"), item("b"), item("c"), item("d")];
    const all = statuses({
      a: "queued",
      b: "queued",
      c: "queued",
      d: "queued",
    });

    expect(gateBatchItems(items, all, 2).ready).toEqual(["a", "b"]);
    expect(gateBatchItems(items, all, 1).ready).toEqual(["a"]);
    expect(gateBatchItems(items, all, 0).ready).toEqual([]);
    expect(gateBatchItems(items, all, 9).ready).toEqual(["a", "b", "c", "d"]);
  });

  it("blocks only what reads a dependency that ended badly", () => {
    const items = [item("a"), item("b", ["a"]), item("c"), item("d", ["b"])];

    for (const ended of [
      "failed",
      "cancelled",
      "blocked",
      "interrupted",
    ] as const) {
      const gate = gateBatchItems(
        items,
        statuses({ a: ended, b: "queued", c: "queued", d: "queued" }),
        4,
      );
      expect(gate.blocked).toEqual([{ nodeId: "b", because: "a" }]);
      // The branch beside it is untouched, and so is what reads the blocked node
      // until the block is applied.
      expect(gate.ready).toEqual(["c"]);
    }
  });

  it("blocks what reads a node it can never wait for", () => {
    const gate = gateBatchItems(
      [item("a", ["elsewhere"])],
      statuses({ a: "queued" }),
      1,
    );

    expect(gate).toEqual({
      ready: [],
      blocked: [{ nodeId: "a", because: "elsewhere" }],
    });
  });

  it("says nothing about a node that is not waiting to be submitted", () => {
    const items = [item("a"), item("b", ["a"])];
    const gate = gateBatchItems(
      items,
      statuses({ a: "running", b: "done" }),
      4,
    );

    expect(gate).toEqual({ ready: [], blocked: [] });
  });

  it("prefers a bad dependency over a waiting one, so a branch is never left hanging", () => {
    const gate = gateBatchItems(
      [item("a", ["slow", "broken"])],
      statuses({ a: "queued", slow: "running", broken: "failed" }),
      4,
    );

    expect(gate).toEqual({
      ready: [],
      blocked: [{ nodeId: "a", because: "broken" }],
    });
  });
});
