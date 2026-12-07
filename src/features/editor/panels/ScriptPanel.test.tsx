// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { StoryJobRecord } from "../../../api/story";
import { assetsApi } from "../../../api";
import {
  createAct,
  createChapter,
  createProject,
  createScriptNode,
  createStory,
} from "../../../shared/domain";
import { useStoryStore } from "../../story/stores/storyStore";
import { useStoryJobStore } from "../../story/stores/storyJobStore";
import { useAppStore } from "../stores/appStore";
import { redo, undo } from "../commands/execute";
import { useHistoryStore } from "../stores/historyStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import { InspectorPanel } from "./InspectorPanel";
import {
  acceptCanvasOutlineProposal,
  outlineProposalFromManuscript,
} from "./scriptOutline";

const fetchMock = vi.fn<typeof fetch>();
let storyId = "";
let nodeId = "";

function currentStory() {
  const story = useProjectStore
    .getState()
    .moka?.stories?.find((held) => held.id === storyId);
  if (story === undefined) throw new Error("the test story is open");
  return story;
}

function outlineJob(id = "job-canvas-outline"): StoryJobRecord {
  return {
    id,
    projectId: "project-1",
    storyId,
    kind: "outline",
    status: "succeeded",
    model: "writer",
    items: [
      {
        id: "outline",
        target: { kind: "outline" },
        capability: "text",
        prompt: "write two chapters",
        inputs: [],
        params: {},
        status: "succeeded",
        text: JSON.stringify({
          chapters: [
            { title: "Chapter 1", synopsis: "The train stops." },
            { title: "Chapter 2", synopsis: "Nobody gets off." },
          ],
        }),
      },
    ],
    cancelRequested: false,
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  };
}

function showJob(record: StoryJobRecord): void {
  useStoryJobStore.setState({
    storyId,
    jobs: [record],
    outlineMode: "preview",
  });
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    const payload = url.endsWith(`/story/jobs/${record.id}/read`)
      ? { ...record, readAt: "2026-01-02T00:00:01Z" }
      : { revision: 2, updatedAt: "2026-01-02T00:00:00.000Z" };
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
}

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
  useStoryJobStore.getState().reset();
  useStoryStore.getState().forget();
  useAppStore.setState({ toasts: [] });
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
  useStoryJobStore.getState().reset();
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
    expect(currentStory().brief.idea).toBe("Written before leaving");
  });

  it("imports a manuscript through the shared upload path without a save button", async () => {
    vi.spyOn(assetsApi, "upload").mockResolvedValue({
      entry: {
        id: "asset-novel",
        name: "novel.txt",
        path: "assets/texts/novel.txt",
        mime: "text/plain",
        bytes: 18,
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      revision: 2,
      updatedAt: "2026-01-02T00:00:00Z",
    });
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/assets/")) {
        return Promise.resolve(new Response("Original manuscript prose"));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            revision: 2,
            updatedAt: "2026-01-02T00:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    render(<InspectorPanel />);

    fireEvent.change(screen.getByTestId("story-file"), {
      target: {
        files: [new File(["Original manuscript prose"], "novel.txt")],
      },
    });
    await waitFor(() =>
      expect(currentStory().brief.sourceAssetId).toBe("asset-novel"),
    );
    expect(currentStory().brief.idea).toBe("A missing passenger");
    expect(screen.getByTestId("script-source").textContent).toContain(
      "novel.txt",
    );
    expect(screen.getByTestId("script-source").textContent).toContain(
      "25 characters",
    );
    expect(
      within(screen.getByTestId("script-panel")).queryByRole("button", {
        name: /save/i,
      }),
    ).toBeNull();
  });

  it("previews additions and cancellation without writing the story", async () => {
    const record = outlineJob();
    showJob(record);
    render(<InspectorPanel />);

    expect(await screen.findByTestId("script-outline-preview")).toBeTruthy();
    expect(screen.getByTestId("script-outline-diff-summary").textContent).toBe(
      "2 added · 0 modified · 0 deleted",
    );
    expect(currentStory().chapters).toEqual([]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);

    fireEvent.click(screen.getByTestId("script-outline-cancel"));
    await waitFor(() =>
      expect(useStoryJobStore.getState().jobs[0]?.readAt).toBeDefined(),
    );
    expect(currentStory().chapters).toEqual([]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).endsWith("/projects/current/commands"),
      ),
    ).toHaveLength(0);
  });

  it("accepts a diff once and undoes the whole outline in one step", async () => {
    const record = outlineJob();
    showJob(record);
    render(<InspectorPanel />);
    fireEvent.click(await screen.findByTestId("script-outline-accept"));

    await waitFor(() => expect(currentStory().chapters).toHaveLength(2));
    await waitFor(() =>
      expect(useStoryJobStore.getState().jobs[0]?.readAt).toBeDefined(),
    );
    expect(currentStory().chapters.map((chapter) => chapter.title)).toEqual([
      "Chapter 1",
      "Chapter 2",
    ]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);

    expect(undo()).toBe(true);
    expect(currentStory().chapters).toEqual([]);
    expect(undo()).toBe(false);
    expect(redo()).toBe(true);
    expect(currentStory().chapters).toHaveLength(2);
  });

  it("edits, reorders, inserts and deletes chapters as document commands", () => {
    currentStory().chapters = [
      createChapter("One", "First synopsis"),
      createChapter("Two", "Second synopsis"),
    ];
    render(<InspectorPanel />);

    fireEvent.change(screen.getByTestId("script-chapter-title-1"), {
      target: { value: "Two revised" },
    });
    fireEvent.blur(screen.getByTestId("script-chapter-title-1"));
    fireEvent.change(screen.getByTestId("script-chapter-synopsis-1"), {
      target: { value: "A changed second synopsis" },
    });
    fireEvent.blur(screen.getByTestId("script-chapter-synopsis-1"));
    fireEvent.change(screen.getByTestId("script-chapter-duration-1"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("script-chapter-earlier-1"));
    expect(currentStory().chapters.map((chapter) => chapter.title)).toEqual([
      "Two revised",
      "One",
    ]);
    expect(currentStory().chapters[0]).toMatchObject({
      synopsis: "A changed second synopsis",
      targetDurationMs: 120_000,
    });

    fireEvent.click(screen.getByTestId("script-chapter-insert-0"));
    expect(currentStory().chapters).toHaveLength(3);
    fireEvent.click(screen.getByTestId("script-chapter-delete-2"));
    fireEvent.click(screen.getByTestId("delete-chapter-confirm"));
    expect(currentStory().chapters.map((chapter) => chapter.title)).toEqual([
      "Two revised",
      "",
    ]);
  });

  it("keeps boarded revisions and confirmations on the canvas", () => {
    const chapter = createChapter("Boarded", "Original outline");
    chapter.acts = [createAct("Existing act")];
    currentStory().chapters = [chapter];
    const goStep = vi.spyOn(useStoryStore.getState(), "goStep");
    render(<InspectorPanel />);

    expect(
      (screen.getByTestId("script-chapter-title-0") as HTMLInputElement)
        .readOnly,
    ).toBe(true);
    fireEvent.click(screen.getByTestId("script-chapter-edit-0"));
    fireEvent.change(screen.getByTestId("script-chapter-title-0"), {
      target: { value: "Revised boarded chapter" },
    });
    fireEvent.change(screen.getByTestId("script-chapter-synopsis-0"), {
      target: { value: "The board now stands on older words." },
    });
    fireEvent.click(screen.getByTestId("script-chapter-confirm-0"));

    const revised = currentStory().chapters[0]!;
    expect(revised.title).toBe("Revised boarded chapter");
    expect(revised.revision).toBe(2);
    expect(revised.boardRevision).toBe(1);
    expect(revised.boardOutline).toEqual({
      title: "Boarded",
      synopsis: "Original outline",
    });
    expect(revised.acts).toHaveLength(1);
    expect(revised.outlineLocked).toBe(true);

    fireEvent.click(screen.getByTestId("story-confirm-idea"));
    fireEvent.click(screen.getByTestId("story-confirm-outline"));
    expect(currentStory().confirmedSteps).toEqual(
      expect.arrayContaining(["idea", "outline"]),
    );
    expect(goStep).not.toHaveBeenCalled();
  });

  it("refuses an outline proposal after the brief changes", async () => {
    const before = structuredClone(currentStory());
    before.brief.sourceAssetId = "asset-manuscript";
    before.brief.sourceName = "novel.txt";
    const proposal = outlineProposalFromManuscript(before, {
      chapters: [{ title: "Old idea chapter", synopsis: "From the old idea." }],
    });
    currentStory().brief.sourceAssetId = "asset-manuscript";
    currentStory().brief.sourceName = "novel.txt";
    currentStory().brief.idea = "A different premise";
    const chapters = currentStory().chapters;

    expect(await acceptCanvasOutlineProposal(proposal)).toBe(false);
    expect(currentStory().chapters).toEqual(chapters);
    expect(currentStory().brief.sourceAssetId).toBe("asset-manuscript");
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("does not delete a manuscript when accepting its diff cannot save", async () => {
    const story = currentStory();
    story.brief.sourceAssetId = "asset-manuscript";
    story.brief.sourceName = "novel.txt";
    useProjectStore.getState().moka!.resources.texts = [
      {
        id: "asset-manuscript",
        name: "novel.txt",
        path: "assets/texts/novel.txt",
        mime: "text/plain",
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
    ];
    const proposal = outlineProposalFromManuscript(story, {
      chapters: [{ title: "Cut chapter", synopsis: "The original prose." }],
    });
    expect(currentStory().brief.sourceAssetId).toBe("asset-manuscript");
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);

    fetchMock.mockImplementation((_input, init) => {
      if ((init?.method ?? "GET") === "DELETE") {
        throw new Error("the source must not be deleted");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: "WRITE_FAILED",
            message: "disk full: /tmp/project/canvas.moka",
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    expect(await acceptCanvasOutlineProposal(proposal)).toBe(false);
    expect(useProjectStore.getState().moka?.resources.texts[0]?.id).toBe(
      "asset-manuscript",
    );
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init?.method ?? "GET") === "DELETE",
      ),
    ).toBe(false);
    expect(
      useAppStore
        .getState()
        .toasts.some((toast) => toast.message.includes("disk full")),
    ).toBe(true);
  });
});
