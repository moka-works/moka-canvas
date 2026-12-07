// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  createProject,
  createScriptNode,
  createStory,
} from "../../../shared/domain";
import { redo, undo } from "../commands/execute";
import { useHistoryStore } from "../stores/historyStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import { InspectorPanel } from "./InspectorPanel";

const fetchMock = vi.fn<typeof fetch>();
let storyId = "";
let nodeId = "";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({ revision: 2, updatedAt: "2026-01-02T00:00:00.000Z" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  const moka = createProject("Test");
  const story = createStory("Night Train", { idea: "A missing passenger" });
  const script = createScriptNode(story.id, { x: 0, y: 0 });
  storyId = story.id;
  nodeId = script.id;
  moka.stories = [story];
  moka.canvas = [{ ...moka.canvas[0], storyId: story.id, nodes: [script] }];
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-script-panel-test",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useEditorStore.getState().setSelection({ nodeIds: [nodeId], edgeIds: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useProjectStore.getState().close();
});

describe("script inspector", () => {
  it("shows the empty state and writes every brief edit without a save button", () => {
    render(<InspectorPanel />);
    const panel = screen.getByTestId("script-panel");
    expect(screen.getByTestId("script-empty")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /save/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Run this node/i })).toBeNull();

    fireEvent.change(screen.getByLabelText("Story name"), {
      target: { value: "Last Stop" },
    });
    fireEvent.blur(screen.getByLabelText("Story name"));
    fireEvent.change(screen.getByLabelText("Idea / premise"), {
      target: { value: "The train never arrives" },
    });
    fireEvent.blur(screen.getByLabelText("Idea / premise"));
    fireEvent.change(screen.getByLabelText("Total duration (minutes)"), {
      target: { value: "3" },
    });
    fireEvent.blur(screen.getByLabelText("Total duration (minutes)"));
    fireEvent.change(screen.getByLabelText("Episode duration (minutes)"), {
      target: { value: "1.5" },
    });
    fireEvent.blur(screen.getByLabelText("Episode duration (minutes)"));
    fireEvent.change(screen.getByLabelText("Aspect ratio"), {
      target: { value: "9:16" },
    });
    fireEvent.change(screen.getByLabelText("Genre"), {
      target: { value: "Mystery" },
    });
    fireEvent.blur(screen.getByLabelText("Genre"));
    fireEvent.change(screen.getByLabelText("Visual style"), {
      target: { value: "Watercolour" },
    });
    fireEvent.blur(screen.getByLabelText("Visual style"));

    const story = useProjectStore
      .getState()
      .moka?.stories?.find((held) => held.id === storyId);
    expect(story?.name).toBe("Last Stop");
    expect(story?.brief).toMatchObject({
      idea: "The train never arrives",
      totalDurationMs: 180_000,
      chapterMs: 90_000,
      aspect: "9:16",
      genre: "Mystery",
      style: "Watercolour",
    });

    // These are ordinary document edits, including their inverses.
    expect(undo()).toBe(true);
    expect(
      useProjectStore
        .getState()
        .moka?.stories?.find((held) => held.id === storyId)?.brief.style,
    ).toBe("");
    expect(redo()).toBe(true);
  });

  it("commits an in-progress premise when the panel unmounts", () => {
    const view = render(<InspectorPanel />);
    fireEvent.change(screen.getByLabelText("Idea / premise"), {
      target: { value: "Written before leaving" },
    });
    view.unmount();
    expect(
      useProjectStore
        .getState()
        .moka?.stories?.find((held) => held.id === storyId)?.brief.idea,
    ).toBe("Written before leaving");
  });
});
