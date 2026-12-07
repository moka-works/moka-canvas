// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import type { MokaFile } from "../../../shared/domain";
import { useEditorStore } from "../stores/editorStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import { ContextMenu } from "./ContextMenu";
import { InspectorPanel } from "./InspectorPanel";

let moka: MokaFile;

function openMenu(nodeIds: string[], targetId = nodeIds[0]) {
  act(() => {
    useEditorStore.getState().setSelection({ nodeIds, edgeIds: [] });
    useEditorStore.getState().openContextMenu({
      x: 40,
      y: 40,
      target: { kind: "node", nodeId: targetId },
    });
  });
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  moka = buildCanvasStoryMokaFile();
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-context-menu-test",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
});

afterEach(() => {
  cleanup();
  act(() => useEditorStore.getState().closeContextMenu());
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("linked media context menu", () => {
  it("shows current and historical states for production and draft cards", () => {
    const ids = storyIds();
    const image = moka.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    openMenu([image.id]);
    render(<ContextMenu />);
    expect(
      screen.getByRole("menuitem", { name: "Current in story" }),
    ).toHaveProperty("disabled", true);

    act(() => {
      useEditorStore.getState().closeContextMenu();
      const latest = useProjectStore.getState().moka!;
      latest.stories![0].elements[0].main.takes.push({
        assetIds: [ids.heroSheet],
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      image.story!.mode = "draft";
    });
    openMenu([image.id]);
    expect(
      screen.getByRole("menuitem", {
        name: "Set current in story (historical take)",
      }),
    ).toHaveProperty("disabled", false);
  });

  it("keeps a deleted target visible as a draft and hides adoption", () => {
    const image = moka.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    const link = structuredClone(image.story);
    const target = image.story!.target;
    if (target.kind !== "element") throw new Error("expected element target");
    moka.stories![0].elements = moka.stories![0].elements.filter(
      (element) => element.id !== target.elementId,
    );
    openMenu([image.id]);
    render(
      <>
        <ContextMenu />
        <InspectorPanel />
      </>,
    );

    expect(image.story).toEqual(link);
    expect(
      screen.getByRole("menuitem", {
        name: `Draft · ${image.title} — the element was deleted`,
      }),
    ).toHaveProperty("disabled", true);
    expect(
      screen.queryByRole("menuitem", { name: "Adopt into story" }),
    ).toBeNull();
    const section = screen.getByTestId("story-link-section");
    expect(within(section).getByText(image.title)).toBeTruthy();
    expect(within(section).getByText("Draft")).toBeTruthy();
    expect(within(section).getByRole("alert").textContent).toContain(
      "the element was deleted",
    );
  });

  it("offers whole-take and linked multi-selection adoption", () => {
    const actVideo = canvasStoryIds().actVideoNode;
    openMenu([actVideo]);
    render(<ContextMenu />);
    expect(
      screen.getByRole("menuitem", { name: "Adopt whole take (2 parts)" }),
    ).toBeTruthy();

    const image = moka.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    act(() => useEditorStore.getState().closeContextMenu());
    openMenu([image.id, actVideo], actVideo);
    expect(
      screen.getByRole("menuitem", {
        name: "Adopt 2 selected cards into story",
      }),
    ).toBeTruthy();
  });
});
