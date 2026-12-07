import { describe, expect, it } from "vitest";
import { buildCanvasStoryMokaFile } from "../../../shared/domain/fixtures";
import { sameStory, storyLinkVisual } from "./storyVisual";

describe("story link render state", () => {
  it("changes when only the story changes, and changes back on undo", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = moka.canvas[0].nodes.find(
      (held) => held.story?.target.kind === "element",
    )!;
    const originalNode = node;
    const target = node.story!.target;
    if (target.kind !== "element") throw new Error("expected an element link");
    const healthy = storyLinkVisual(moka, node.story);
    expect(healthy).toBeNull();

    // A project push can leave the WorkflowNode object untouched. The separate
    // visual signature is therefore what must make the controller redraw it.
    moka.stories = moka.stories!.map((story) => ({
      ...story,
      elements: story.elements.filter(
        (element) => element.id !== target.elementId,
      ),
    }));
    const invalid = storyLinkVisual(moka, originalNode.story)!;
    expect(invalid.signature).toBe("draft:elementMissing");
    expect(invalid.invalid).toBe(true);
    expect(invalid.label).toContain("element was deleted");
    expect(sameStory(healthy, invalid)).toBe(false);
    expect(sameStory(invalid, { ...invalid })).toBe(true);

    const restored = buildCanvasStoryMokaFile();
    const recovered = storyLinkVisual(restored, originalNode.story);
    expect(recovered).toBeNull();
    expect(sameStory(invalid, recovered)).toBe(false);
  });

  it("gives a healthy explicit draft a stable visual signature", () => {
    const moka = buildCanvasStoryMokaFile();
    const node = moka.canvas[0].nodes.find(
      (held) => held.story?.target.kind === "element",
    )!;
    node.story = { ...node.story!, mode: "draft" };

    const visual = storyLinkVisual(moka, node.story)!;
    expect(visual).toEqual({
      signature: "draft:ok",
      label: "Draft",
      invalid: false,
    });
  });
});
