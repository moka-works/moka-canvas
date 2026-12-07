// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { CanvasBatchPlan } from "../../../api";
import type { NodeId, RunId } from "../../../shared/domain";
import { useBatchStore } from "../stores/batchStore";
import { BatchPanel } from "./BatchPanel";

const PLAN: CanvasBatchPlan = {
  planId: "plan-1",
  canvasId: "canvas-1" as CanvasBatchPlan["canvasId"],
  documentRevision: 3,
  modelsRevision: 7,
  planDigest: "fnv1a64:plan",
  scope: { kind: "nodes", nodeIds: ["a", "b"] as NodeId[] },
  mode: "all",
  items: [
    {
      nodeId: "a" as NodeId,
      title: "Card a",
      kind: "image",
      reason: "requested",
      dependencies: [],
      digest: "digest-a",
      model: null,
      capability: null,
      extensionId: null,
    },
    {
      nodeId: "b" as NodeId,
      title: "Card b",
      kind: "image",
      reason: "requested",
      dependencies: ["a" as NodeId],
      digest: "digest-b",
      model: null,
      capability: null,
      extensionId: null,
    },
  ],
  skipped: [],
  blocked: [],
  nativeCallsByModel: [],
  extensionNodes: [],
  addedUpstream: 0,
  maxConcurrentRuns: 2,
};

beforeEach(() => {
  useBatchStore.getState().clear();
});

afterEach(() => {
  cleanup();
  useBatchStore.getState().clear();
});

describe("the batch panel", () => {
  it("says so when no batch was started", () => {
    render(<BatchPanel />);

    expect(screen.getByTestId("batch-panel").textContent).toContain(
      "No batch is running.",
    );
  });

  it("lists every node with its state, the whole reason, and what can be done", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
      useBatchStore.getState().setItem("a" as NodeId, {
        status: "failed",
        runId: "run-1" as RunId,
        error: "the provider refused: quota exhausted\nrunId=run-1",
      });
    });

    render(<BatchPanel />);

    expect(screen.getByTestId("batch-summary").textContent).toContain(
      "0 done · 1 failed · 0 blocked · 0 cancelled",
    );
    expect(screen.getByTestId("batch-item-a").textContent).toContain("Card a");
    expect(screen.getByTestId("batch-item-a").textContent).toContain("Failed");
    // The whole of what the server said, not a headline.
    expect(screen.getByTestId("batch-item-error-a").textContent).toContain(
      "the provider refused: quota exhausted",
    );
    expect(screen.getByTestId("batch-view-a")).toBeTruthy();
    expect(screen.getByTestId("batch-retry-a")).toBeTruthy();
    expect(screen.getByTestId("batch-cancel-b")).toBeTruthy();
    expect(screen.getByTestId("batch-cancel-rest")).toBeTruthy();
    // A node is still waiting to be submitted, so the record stays.
    expect(screen.getByTestId("batch-close").hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("cancels a queued node from the panel", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
    });
    render(<BatchPanel />);

    fireEvent.click(screen.getByTestId("batch-cancel-b"));

    expect(useBatchStore.getState().items.b.status).toBe("cancelled");
    expect(screen.getByTestId("batch-summary").textContent).toContain(
      "0 done · 0 failed · 0 blocked · 1 cancelled",
    );
  });

  it("keeps the record while something is still going", () => {
    act(() => {
      useBatchStore.getState().begin(PLAN);
      useBatchStore.getState().setItem("a" as NodeId, {
        status: "running",
        runId: "run-1" as RunId,
      });
    });

    render(<BatchPanel />);

    expect(screen.getByTestId("batch-item-a").textContent).toContain(
      "Generating",
    );
    expect(screen.getByTestId("batch-close").hasAttribute("disabled")).toBe(
      true,
    );
  });
});
