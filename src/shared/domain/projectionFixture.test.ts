import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ProjectionPatch, WorkflowEdge, WorkflowNode } from "./types";

interface SharedProjectionPlan {
  storyId: string;
  canvasId: string;
  createNodes: WorkflowNode[];
  createEdges: WorkflowEdge[];
  updateNodes: { id: string; patch: ProjectionPatch }[];
  markDraft: { id: string; reason: string }[];
  deleteEdges: string[];
  warnings: string[];
}

describe("the shared story projection fixture", () => {
  it("keeps the Rust plan directly consumable by the TypeScript display layer", () => {
    const plan = JSON.parse(
      readFileSync("fixtures/story-projection-plan.json", "utf8"),
    ) as SharedProjectionPlan;

    expect(plan.storyId).toBe("story-1");
    expect(plan.createNodes.length).toBeGreaterThan(0);
    expect(plan.updateNodes.length).toBeGreaterThan(0);
    expect(
      plan.createNodes.every(
        (node) => node.story?.storyId === plan.storyId && node.story.mode,
      ),
    ).toBe(true);
    expect(
      plan.createNodes.some((node) => node.story?.takeSet?.part === 1),
    ).toBe(true);
    for (const update of plan.updateNodes) {
      expect(update.id).not.toBe("");
      expect(update.patch).not.toHaveProperty("run");
      expect(update.patch).not.toHaveProperty("runDismissed");
      expect(update.patch).not.toHaveProperty("bounds");
    }
  });
});
