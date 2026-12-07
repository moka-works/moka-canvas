// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  act,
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
  createElement,
  createElementVariant,
  createKeyframe,
  createProject,
  createScriptNode,
  createStory,
} from "../../../shared/domain";
import type { ModelsView } from "../../../api/models";
import { applyJobResults } from "../../story/jobs/apply";
import { runBoards } from "../../story/jobs/boardRun";
import { useModelStore } from "../../settings/modelStore";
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
import {
  acceptCanvasBoardProposal,
  boardProposalFromFallback,
  boardProposalFromJob,
  diffActs,
} from "./scriptBoard";

const fetchMock = vi.fn<typeof fetch>();
let storyId = "";
let nodeId = "";

const originalStart = useStoryJobStore.getState().start;
const originalAdopt = useStoryJobStore.getState().adopt;

function studioModels(splitChars = 20_000): ModelsView {
  const model = (
    id: string,
    category: "text" | "image" | "speech" | "video",
    displayName: string,
  ) => ({
    id,
    category,
    protocol:
      category === "image"
        ? ("openaiImage" as const)
        : category === "speech"
          ? ("openaiSpeech" as const)
          : category === "video"
            ? ("openai-videos" as const)
            : ("openaiChat" as const),
    url: `https://models.example/${id}`,
    model: id,
    displayName,
    enabled: true,
    apiKey: { set: true, masked: "sk-…test" },
  });
  return {
    version: 1,
    revision: 1,
    models: [
      model("writer", "text", "Writer"),
      model("painter", "image", "Painter"),
      model("painter-alt", "image", "Alternate Painter"),
      model("speaker", "speech", "Speaker"),
      model("filmer", "video", "Filmer"),
    ],
    defaults: {
      text: "writer",
      image: "painter",
      speech: "speaker",
      music: null,
      video: "filmer",
      asr: null,
    },
    preferences: {
      systemPrompt: "",
      reasoningEffort: "auto",
      image: { size: "1:1", quality: "auto", background: "", count: 1 },
      video: {
        seconds: 6,
        resolution: "720",
        generateAudio: true,
        watermark: false,
        mode: "auto",
        ratio: "",
      },
      speech: {
        voice: "",
        format: "mp3",
        speed: 1,
        instructions: "",
        sampleRate: 22050,
        volume: 50,
        rate: 1,
        pitch: 1,
      },
      music: { format: "mp3", watermark: false },
      story: { splitChars },
    },
    secretStorage: "unset",
  };
}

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

function textJob(
  kind: "actPlan" | "storyboard",
  target: StoryJobRecord["items"][number]["target"],
  text: string,
  id = `job-canvas-${kind}`,
): StoryJobRecord {
  return {
    id,
    projectId: "project-1",
    storyId,
    kind,
    status: "succeeded",
    model: "writer",
    items: [
      {
        id: kind === "actPlan" ? "actPlan:test" : "storyboard:test",
        target,
        capability: "text",
        prompt: `write ${kind}`,
        inputs: [],
        params: {},
        status: "succeeded",
        text,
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
    boardMode: "preview",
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
  useStoryJobStore.setState({ start: originalStart, adopt: originalAdopt });
  useStoryStore.getState().forget();
  useModelStore.setState({ view: null, protocols: {} });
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

  it("writes default forms, variants, chapters, references and models without redrawing", async () => {
    useModelStore.setState({ view: studioModels() });
    const story = currentStory();
    story.chapters = [
      createChapter("One", "Keeper waits at the station."),
      createChapter("Two", "Keeper boards the train."),
    ];
    story.elements = [
      createElement("character", "Keeper", "A grey coat.", [
        story.chapters[0]!.id,
      ]),
      createElement("scene", "Platform", "An empty platform."),
      createElement("prop", "Ticket", "A worn ticket."),
    ];
    useProjectStore.getState().moka!.resources.images = [
      {
        id: "asset-reference",
        name: "Wardrobe reference.png",
        path: "assets/images/reference.png",
        mime: "image/png",
        bytes: 12,
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
    ];
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-elements"));

    fireEvent.change(screen.getByTestId("story-element-description-Keeper"), {
      target: { value: "A long grey coat and black shoes." },
    });
    fireEvent.blur(screen.getByTestId("story-element-description-Keeper"));
    expect(currentStory().elements[0]?.description).toBe(
      "A long grey coat and black shoes.",
    );
    // Editing words is a document write only, never an implicit art job.
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).includes("/story/jobs"),
      ),
    ).toHaveLength(0);

    fireEvent.click(screen.getByTestId("story-element-chapters-Keeper"));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "2. Two" }));
    expect(currentStory().elements[0]?.chapterIds).toEqual(
      story.chapters.map((chapter) => chapter.id),
    );
    fireEvent.change(
      within(screen.getByTestId("story-element-model-Keeper")).getByRole(
        "combobox",
      ),
      { target: { value: "painter" } },
    );
    expect(currentStory().elements[0]?.imageModel).toBe("painter");

    fireEvent.click(screen.getByTestId("story-element-reference-pick-Keeper"));
    fireEvent.click(
      screen.getByTestId("story-reference-asset-asset-reference"),
    );
    fireEvent.click(
      within(screen.getByTestId("story-reference-picker")).getByRole("button", {
        name: "Close",
      }),
    );
    expect(currentStory().elements[0]?.references).toEqual([
      { kind: "asset", assetId: "asset-reference" },
    ]);

    fireEvent.change(screen.getByTestId("story-element-form-Keeper"), {
      target: { value: "__manage__" },
    });
    fireEvent.change(screen.getByTestId("story-element-form-name"), {
      target: { value: "Blue coat" },
    });
    fireEvent.click(screen.getByTestId("story-element-form-add"));
    fireEvent.click(screen.getByTestId("story-element-forms-close"));
    const variant = currentStory().elements[0]?.variants?.[0];
    expect(variant?.name).toBe("Blue coat");
    fireEvent.change(screen.getByTestId("story-element-description-Keeper"), {
      target: { value: "The same face, now in a blue coat." },
    });
    fireEvent.blur(screen.getByTestId("story-element-description-Keeper"));
    fireEvent.change(
      within(screen.getByTestId("story-element-model-Keeper")).getByRole(
        "combobox",
      ),
      { target: { value: "painter-alt" } },
    );
    expect(currentStory().elements[0]?.variants?.[0]).toMatchObject({
      description: "The same face, now in a blue coat.",
      imageModel: "painter-alt",
    });
    expect(currentStory().elements[0]?.description).toBe(
      "A long grey coat and black shoes.",
    );

    fireEvent.change(
      within(screen.getByTestId("story-element-ratio-Ticket")).getByRole(
        "combobox",
      ),
      { target: { value: "9:16" } },
    );
    expect(currentStory().elements[2]?.ratio).toBe("9:16");
    fireEvent.change(screen.getByTestId("story-element-name-Platform"), {
      target: { value: "Night platform" },
    });
    fireEvent.blur(screen.getByTestId("story-element-name-Platform"));
    expect(currentStory().elements[1]?.name).toBe("Night platform");
    expect(
      within(screen.getByTestId("script-panel")).queryByRole("button", {
        name: /save/i,
      }),
    ).toBeNull();
  });

  it("writes character and narrator voices, including a reference recording, to the same story", async () => {
    useModelStore.setState({ view: studioModels() });
    currentStory().elements = [
      createElement("character", "Keeper", "A grey coat."),
    ];
    vi.spyOn(assetsApi, "upload").mockResolvedValue({
      entry: {
        id: "asset-voice",
        name: "keeper.wav",
        path: "assets/voice/keeper.wav",
        mime: "audio/wav",
        bytes: 8,
        createdAt: "2026-01-02T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      },
      revision: 2,
      updatedAt: "2026-01-02T00:00:00Z",
    });
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-elements"));
    fireEvent.click(screen.getByTestId("story-element-advanced-Keeper"));

    fireEvent.change(
      within(screen.getByTestId("story-voice-Keeper-model")).getByRole(
        "combobox",
      ),
      { target: { value: "speaker" } },
    );
    fireEvent.change(screen.getByTestId("story-voice-Keeper-tone"), {
      target: { value: "keeper-low" },
    });
    fireEvent.blur(screen.getByTestId("story-voice-Keeper-tone"));
    fireEvent.change(screen.getByTestId("story-voice-Keeper-rate"), {
      target: { value: "1.2" },
    });
    fireEvent.blur(screen.getByTestId("story-voice-Keeper-rate"));
    fireEvent.change(screen.getByTestId("story-voice-Keeper-pitch"), {
      target: { value: "0.9" },
    });
    fireEvent.blur(screen.getByTestId("story-voice-Keeper-pitch"));
    fireEvent.change(screen.getByTestId("story-voice-Keeper-manner"), {
      target: { value: "Measured and quiet" },
    });
    fireEvent.blur(screen.getByTestId("story-voice-Keeper-manner"));
    fireEvent.change(screen.getByTestId("story-voice-Keeper-reference-file"), {
      target: { files: [new File(["recording"], "keeper.wav")] },
    });
    await waitFor(() =>
      expect(currentStory().elements[0]?.voice).toMatchObject({
        model: "speaker",
        voice: "keeper-low",
        rate: 1.2,
        pitch: 0.9,
        instructions: "Measured and quiet",
        referenceAssetId: "asset-voice",
      }),
    );

    fireEvent.change(
      within(screen.getByTestId("script-voice-narrator-model")).getByRole(
        "combobox",
      ),
      { target: { value: "speaker" } },
    );
    fireEvent.change(screen.getByTestId("script-voice-narrator-tone"), {
      target: { value: "narrator-neutral" },
    });
    fireEvent.blur(screen.getByTestId("script-voice-narrator-tone"));
    expect(currentStory().narrator).toEqual({
      model: "speaker",
      voice: "narrator-neutral",
    });
    expect(currentStory().elements[0]?.voice?.referenceAssetId).toBe(
      "asset-voice",
    );
  });

  it("continues a multi-wave extraction after leaving the area and merges only once", async () => {
    useModelStore.setState({ view: studioModels(25) });
    currentStory().chapters = [
      createChapter("One", "Keeper waits."),
      createChapter("Two", "Keeper boards."),
    ];
    const starts: string[] = [];
    let sequence = 0;
    let releaseFirst: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let holdFirst = true;
    const answerFor = (id: string) => {
      if (id.startsWith("elements:merge")) {
        return JSON.stringify({
          characters: [{ name: "Keeper", description: "Merged grey coat." }],
          scenes: [],
          props: [],
        });
      }
      return JSON.stringify({
        characters: [
          {
            name: "Keeper",
            description: id === "elements:1" ? "Grey coat." : "Black shoes.",
            chapters: [id === "elements:1" ? 1 : 2],
          },
        ],
        scenes: [],
        props: [],
      });
    };
    const start = vi.fn<typeof originalStart>(
      async (heldStoryId, kind, items, model) => {
        sequence += 1;
        const id = `job-read-${sequence}`;
        starts.push(items[0]?.id ?? "");
        const record: StoryJobRecord = {
          id,
          projectId: "project-1",
          storyId: heldStoryId,
          kind,
          status: "running",
          model: model ?? "writer",
          items: items.map((item) => ({
            ...item,
            inputs: item.inputs ?? [],
            params: item.params ?? {},
            status: "running",
          })),
          cancelRequested: false,
          createdAt: `2026-01-02T00:00:0${sequence}Z`,
          updatedAt: `2026-01-02T00:00:0${sequence}Z`,
        };
        useStoryJobStore.setState((state) => ({
          storyId: heldStoryId,
          jobs: [record, ...state.jobs],
        }));
        return record;
      },
    );
    const adopt = vi.fn<typeof originalAdopt>(async (id) => {
      if (id === "job-read-1" && holdFirst) {
        holdFirst = false;
        await firstHeld;
      }
      const record = useStoryJobStore
        .getState()
        .jobs.find((held) => held.id === id);
      if (record === undefined) throw new Error(`missing ${id}`);
      const answered: StoryJobRecord = {
        ...record,
        status: "succeeded",
        items: record.items.map((item) => ({
          ...item,
          status: "succeeded",
          text: answerFor(item.id),
        })),
      };
      useStoryJobStore.setState((state) => ({
        jobs: state.jobs.map((held) => (held.id === id ? answered : held)),
      }));
      applyJobResults(answered);
    });
    useStoryJobStore.setState({ start, adopt });

    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-elements"));
    fireEvent.click(screen.getByTestId("script-elements-extract"));
    await waitFor(() => expect(starts).toEqual(["elements:1"]));
    // A second programmatic start shares the same guard as the disabled button.
    await useStoryJobStore.getState().extractElements(currentStory());
    expect(starts).toEqual(["elements:1"]);

    fireEvent.click(screen.getByTestId("script-area-script"));
    expect(
      (screen.getByTestId("script-elements-area-body") as HTMLDivElement)
        .hidden,
    ).toBe(true);
    fireEvent.click(screen.getByTestId("script-area-elements"));
    expect(screen.getByTestId("script-elements-running").textContent).toContain(
      "Wave 1 of 2",
    );

    await act(async () => {
      releaseFirst();
      await firstHeld;
    });
    await waitFor(() =>
      expect(starts).toEqual(["elements:1", "elements:2", "elements:merge:1"]),
    );
    await waitFor(() =>
      expect(useStoryJobStore.getState().elementRun).toBeNull(),
    );
    expect(starts.filter((id) => id.startsWith("elements:merge"))).toHaveLength(
      1,
    );
    expect(currentStory().elements).toHaveLength(1);
    expect(currentStory().elements[0]?.description).toBe("Merged grey coat.");
  });

  it("confirms one preflight for every scope and keeps multi-image results in pending slots", async () => {
    useModelStore.setState({ view: studioModels() });
    const story = currentStory();
    story.chapters = [createChapter("One", "Two people meet.")];
    const keeper = createElement("character", "Keeper", "A grey coat.");
    const traveller = createElement(
      "character",
      "Traveller",
      "A worn satchel.",
    );
    traveller.main.takes = [
      {
        assetIds: ["asset-traveller-main"],
        createdAt: "2026-01-02T00:00:00Z",
      },
    ];
    story.elements = [
      keeper,
      traveller,
      createElement("scene", "Carriage", "Empty seats."),
      createElement("prop", "Ticket", "Rounded corners."),
    ];
    const imageEntry = (id: string, name: string) => ({
      id,
      name,
      path: `assets/images/${id}.png`,
      mime: "image/png",
      bytes: 12,
      createdAt: "2026-01-02T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    useProjectStore.getState().moka!.resources.images = [
      imageEntry("asset-traveller-main", "Traveller main"),
      imageEntry("asset-candidate-1", "Candidate one"),
      imageEntry("asset-candidate-2", "Candidate two"),
    ];
    const artRecords: StoryJobRecord[] = [];
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST" && url.endsWith("/story/jobs")) {
        const body = JSON.parse(String(init?.body)) as {
          items: StoryJobRecord["items"];
          model: string | null;
        };
        const record: StoryJobRecord = {
          id: `job-art-${artRecords.length + 1}`,
          projectId: "project-1",
          storyId,
          kind: "elementArt",
          status: "running",
          model: body.model ?? "painter",
          items: body.items.map((item) => ({ ...item, status: "running" })),
          cancelRequested: false,
          createdAt: "2026-01-02T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        };
        artRecords.push(record);
        return Promise.resolve(
          new Response(JSON.stringify(record), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ revision: 2, updatedAt: "2026-01-02T00:00:00Z" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-elements"));
    fireEvent.change(screen.getByTestId("script-art-generate-count"), {
      target: { value: "2" },
    });
    expect(screen.getByTestId("script-art-count").textContent).toContain(
      "4 views · 8 pictures",
    );
    fireEvent.change(screen.getByTestId("script-art-scope"), {
      target: { value: "main" },
    });
    expect(screen.getByTestId("script-art-count").textContent).toContain(
      "3 views · 6 pictures",
    );
    fireEvent.change(screen.getByTestId("script-art-scope"), {
      target: { value: "turnaround" },
    });
    expect(screen.getByTestId("script-art-count").textContent).toContain(
      "1 views · 2 pictures",
    );
    fireEvent.change(screen.getByTestId("script-art-scope"), {
      target: { value: "selected" },
    });
    expect(
      (screen.getByTestId("script-art-generate") as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByTestId("story-element-select-Traveller"));
    expect(screen.getByTestId("script-art-count").textContent).toContain(
      "1 views · 2 pictures",
    );
    fireEvent.change(screen.getByTestId("script-art-scope"), {
      target: { value: "all" },
    });
    expect(screen.getByTestId("script-art-generate-rewrite")).toBeTruthy();

    fireEvent.click(screen.getByTestId("script-art-generate"));
    const preflight = screen.getByTestId("script-art-preflight");
    expect(preflight.querySelectorAll("tbody tr")).toHaveLength(4);
    expect(preflight.textContent).toContain(
      "4 views · 8 pictures · 1 model waves",
    );
    const travellerRow = within(preflight).getByText("Traveller").closest("tr");
    expect(travellerRow?.textContent).toContain("Four views");
    expect(travellerRow?.textContent).toContain("Painter");
    expect(travellerRow?.textContent).toContain("Traveller main");
    expect(artRecords).toHaveLength(0);

    fireEvent.click(screen.getByTestId("script-art-preflight-confirm"));
    await waitFor(() => expect(artRecords).toHaveLength(1));
    expect(screen.queryByTestId("script-art-preflight")).toBeNull();
    expect(artRecords[0]?.items).toHaveLength(8);
    expect(new Set(artRecords[0]?.items.map((item) => item.copies))).toEqual(
      new Set([2]),
    );
    expect(new Set(artRecords[0]?.items.map((item) => item.setId)).size).toBe(
      1,
    );

    const keeperAnswers = artRecords[0]!.items.filter(
      (item) =>
        item.target.kind === "elementArt" &&
        item.target.elementId === keeper.id,
    );
    const answered: StoryJobRecord = {
      ...artRecords[0]!,
      status: "succeeded",
      items: keeperAnswers.map((item, index) => ({
        ...item,
        status: "succeeded",
        assetIds: [`asset-candidate-${index + 1}`],
      })),
    };
    act(() => {
      applyJobResults(answered);
    });
    const pending = currentStory().elements[0]?.main.pending;
    expect(pending?.count).toBe(2);
    expect(pending?.takes).toHaveLength(2);
    expect(currentStory().elements[0]?.main.takes).toHaveLength(0);

    fireEvent.click(screen.getByTestId("story-slot-main-candidates"));
    fireEvent.click(screen.getByTestId("story-candidate-0"));
    fireEvent.click(screen.getByTestId("story-candidates-confirm"));
    await waitFor(() => {
      expect(currentStory().elements[0]?.main.takes).toHaveLength(2);
      expect(currentStory().elements[0]?.main.pending).toBeUndefined();
    });
  });

  it("keeps the complete model failure and structured details visible", () => {
    const prop = createElement("prop", "Ticket", "Rounded corners.");
    currentStory().elements = [prop];
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-elements"));
    const failed: StoryJobRecord = {
      id: "job-model-failed",
      projectId: "project-1",
      storyId,
      kind: "elementArt",
      status: "failed",
      model: "painter",
      items: [
        {
          id: `element:main:${prop.id}:1`,
          target: { kind: "elementArt", elementId: prop.id, view: "main" },
          capability: "image",
          prompt: "Draw the ticket",
          inputs: [],
          params: {},
          status: "failed",
          error:
            "Provider returned 500: safety classifier unavailable at /v1/images",
          errorCode: "MODEL_FAILED",
          errorDetails: { requestId: "req-full-42", retryAfter: 30 },
        },
      ],
      cancelRequested: false,
      createdAt: "2026-01-02T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    };
    act(() => {
      useStoryJobStore.setState({ storyId, jobs: [failed] });
    });
    const details = screen.getByTestId("script-elements-error");
    expect(details.getAttribute("open")).not.toBeNull();
    expect(details.textContent).toContain(
      "Provider returned 500: safety classifier unavailable at /v1/images",
    );
    expect(details.textContent).toContain("req-full-42");
    expect(details.textContent).toContain("MODEL_FAILED");
  });

  it("previews an ActPlan job in ScriptPanel and accepts it once with one undo", async () => {
    const chapter = createChapter("One", "The train stops.");
    currentStory().chapters = [chapter];
    const record = textJob(
      "actPlan",
      { kind: "actPlan", chapterId: chapter.id },
      JSON.stringify({
        acts: [
          { title: "Platform", summary: "She waits.", plan: "Hold the lamp." },
          { title: "Carriage", summary: "Doors close.", plan: "Board last." },
        ],
      }),
    );
    showJob(record);
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-storyboard"));

    expect(await screen.findByTestId("script-board-preview")).toBeTruthy();
    expect(
      screen.getByTestId("script-board-diff-summary").textContent,
    ).toContain("Acts: 2 added");
    expect(currentStory().chapters[0]?.acts).toEqual([]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);

    fireEvent.click(screen.getByTestId("script-board-accept"));
    await waitFor(() =>
      expect(currentStory().chapters[0]?.acts).toHaveLength(2),
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(undo()).toBe(true);
    expect(currentStory().chapters[0]?.acts).toEqual([]);
    expect(undo()).toBe(false);
  });

  it("keeps stable ids in a structured board diff and rejects a changed baseline", async () => {
    const chapter = createChapter("One", "The train stops.");
    const act = createAct("Platform", "Old summary");
    act.plan = "Old plan";
    const shot = createKeyframe(0);
    shot.content = "Old words";
    shot.durationMs = 2_000;
    shot.dialogue = [
      { id: "line-stable", speaker: "Keeper", text: "Old line" },
    ];
    act.keyframes = [shot];
    chapter.acts = [act];
    currentStory().chapters = [chapter];
    const record = textJob(
      "storyboard",
      { kind: "storyboard", chapterId: chapter.id },
      JSON.stringify({
        acts: [
          {
            actId: act.id,
            title: act.title,
            summary: "New summary",
            characters: [],
            props: [],
            sound: { music: "", sfx: "" },
            keyframes: [
              {
                shotSize: "close",
                cameraMove: "pushIn",
                angle: "low",
                content: "New words",
                motion: "The lamp moves.",
                durationMs: 4_000,
                dialogue: [
                  { speaker: "Keeper", text: "New line", tone: "quiet" },
                ],
              },
            ],
          },
        ],
      }),
    );
    const proposal = boardProposalFromJob(currentStory(), record);
    expect(proposal?.acts[0]?.id).toBe(act.id);
    expect(proposal?.acts[0]?.keyframes[0]?.id).toBe(shot.id);
    expect(proposal?.acts[0]?.keyframes[0]?.dialogue[0]?.id).toBe(
      "line-stable",
    );
    const diff = diffActs(chapter.acts, proposal?.acts ?? []);
    expect(diff[0]?.shots[0]?.fields.map((field) => field.field)).toEqual(
      expect.arrayContaining(["dialogue", "durationMs", "cameraMove"]),
    );

    showJob(record);
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-storyboard"));
    expect(await screen.findByTestId("script-board-preview")).toBeTruthy();
    expect(currentStory().chapters[0]?.acts[0]?.keyframes[0]?.content).toBe(
      "Old words",
    );
    fireEvent.click(screen.getByTestId("script-board-accept"));
    await waitFor(() =>
      expect(currentStory().chapters[0]?.acts[0]?.keyframes[0]?.content).toBe(
        "New words",
      ),
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(await acceptCanvasBoardProposal(proposal!)).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(undo()).toBe(true);
    expect(currentStory().chapters[0]?.acts[0]?.keyframes[0]?.content).toBe(
      "Old words",
    );

    const staleBase = structuredClone(currentStory());
    const stale = boardProposalFromJob(staleBase, record);
    currentStory().chapters[0]!.acts[0]!.summary = "Edited while reviewing";
    expect(await acceptCanvasBoardProposal(stale!)).toBe(false);
    expect(currentStory().chapters[0]?.acts[0]?.summary).toBe(
      "Edited while reviewing",
    );
  });

  it("runs checkBoard repairs and previews the deterministic fallback without writing", async () => {
    const chapter = createChapter("One", "The train stops.");
    const first = createAct("Platform", "She waits.");
    first.plan = "Wait beneath the lamp.";
    const second = createAct("Carriage", "She boards.");
    second.plan = "The doors close.";
    chapter.acts = [first, second];
    currentStory().chapters = [chapter];
    useStoryJobStore.setState({ boardMode: "preview" });
    const prompts: string[] = [];
    let sequence = 0;
    const start = vi.fn<typeof originalStart>(
      async (heldStoryId, kind, items, model) => {
        sequence += 1;
        prompts.push(items[0]?.prompt ?? "");
        const record: StoryJobRecord = {
          id: `job-board-repair-${sequence}`,
          projectId: "project-1",
          storyId: heldStoryId,
          kind,
          status: "running",
          model: model ?? "writer",
          items: items.map((item) => ({
            ...item,
            inputs: [],
            params: {},
            status: "running",
          })),
          cancelRequested: false,
          createdAt: `2026-01-02T00:00:0${sequence}Z`,
          updatedAt: `2026-01-02T00:00:0${sequence}Z`,
        };
        useStoryJobStore.setState((state) => ({
          storyId: heldStoryId,
          jobs: [record, ...state.jobs],
        }));
        return record;
      },
    );
    const adopt = vi.fn<typeof originalAdopt>(async (id) => {
      const record = useStoryJobStore
        .getState()
        .jobs.find((held) => held.id === id);
      if (record === undefined) throw new Error(`missing ${id}`);
      const answered: StoryJobRecord = {
        ...record,
        status: "succeeded",
        items: record.items.map((item) => ({
          ...item,
          status: "succeeded",
          text: "not a board",
        })),
      };
      useStoryJobStore.setState((state) => ({
        jobs: state.jobs.map((held) => (held.id === id ? answered : held)),
      }));
      applyJobResults(answered, { previewBoard: true });
    });
    useStoryJobStore.setState({ start, adopt });

    const result = await runBoards(storyId, [chapter.id]);
    expect(result.asked).toBe(true);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).not.toBe(prompts[0]);
    expect(prompts[2]).toContain("the answer could not be read");
    expect(
      currentStory().chapters[0]?.acts.every(
        (act) => act.keyframes.length === 0,
      ),
    ).toBe(true);
    const fallback = result.fallbacks?.[0];
    expect(fallback?.jobIds).toHaveLength(3);
    const proposal = boardProposalFromFallback(currentStory(), fallback!);
    expect(proposal?.source).toBe("fallback");
    expect(proposal?.acts.map((act) => act.id)).toEqual([first.id, second.id]);
    expect(proposal?.acts.every((act) => act.keyframes.length === 1)).toBe(
      true,
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("shows added and deleted acts and shots, including empty-versus-inherited references", () => {
    const kept = createAct("Kept");
    const first = createKeyframe(0);
    first.references = [];
    const second = createKeyframe(1);
    kept.keyframes = [first, second];
    const removed = createAct("Removed");
    const next = structuredClone(kept);
    next.keyframes = [next.keyframes[0]!];
    delete next.keyframes[0]!.references;
    const added = createAct("Added");
    const diff = diffActs([kept, removed], [next, added]);
    expect(diff.map((entry) => entry.kind)).toEqual([
      "modified",
      "added",
      "deleted",
    ]);
    expect(diff[0]?.shots[0]).toMatchObject({ kind: "modified" });
    expect(diff[0]?.shots[0]?.fields).toContainEqual({
      field: "references",
      before: "[]",
      after: undefined,
    });
    expect(diff[0]?.shots[1]).toMatchObject({
      id: second.id,
      kind: "deleted",
    });
  });

  it("keeps the old acts and shows the complete unreadable ActPlan reason", async () => {
    const chapter = createChapter("One", "The train stops.");
    const act = createAct("Existing", "Keep this act.");
    chapter.acts = [act];
    currentStory().chapters = [chapter];
    showJob(
      textJob(
        "actPlan",
        { kind: "actPlan", chapterId: chapter.id },
        "this is not an act plan",
      ),
    );
    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-storyboard"));
    const details = await screen.findByTestId("script-board-error");
    expect(details.getAttribute("open")).not.toBeNull();
    expect(details.textContent).toContain(
      "the answer held no json this could read",
    );
    expect(currentStory().chapters[0]?.acts).toEqual([act]);
    expect(screen.queryByTestId("script-board-preview")).toBeNull();
  });

  it("writes act and shot fields, references, models and prompt overrides from the canvas leaves", async () => {
    useModelStore.setState({ view: studioModels() });
    const story = currentStory();
    const keeper = createElement("character", "Keeper", "A grey coat.");
    keeper.variants = [createElementVariant(keeper, "Blue coat")];
    const platform = createElement("scene", "Platform", "Empty platform.");
    const ticket = createElement("prop", "Ticket", "Old ticket.");
    story.elements = [keeper, platform, ticket];
    const chapter = createChapter("One", "The train stops.");
    const act = createAct("Platform", "She waits.");
    const shot = createKeyframe(0);
    shot.references = [{ elementId: keeper.id, name: "Keeper" }];
    shot.dialogue = [{ id: "line-1", speaker: "", text: "Old line" }];
    shot.art.takes = [
      { assetIds: ["asset-frame"], createdAt: "2026-01-02T00:00:00Z" },
    ];
    act.keyframes = [shot];
    chapter.acts = [act];
    story.chapters = [chapter];

    render(<InspectorPanel />);
    fireEvent.click(screen.getByTestId("script-area-storyboard"));
    fireEvent.change(screen.getByTestId("story-act-title-0"), {
      target: { value: "Last platform" },
    });
    fireEvent.blur(screen.getByTestId("story-act-title-0"));
    fireEvent.change(screen.getByTestId("story-act-plan-text-0"), {
      target: { value: "Wait, then board." },
    });
    fireEvent.blur(screen.getByTestId("story-act-plan-text-0"));
    fireEvent.click(screen.getByTestId("story-ref-add-character"));
    fireEvent.click(screen.getByTestId("story-ref-choice-Keeper"));
    fireEvent.click(screen.getByTestId("story-ref-add-scene"));
    fireEvent.click(screen.getByTestId("story-ref-choice-Platform"));
    fireEvent.click(screen.getByTestId("story-ref-add-prop"));
    fireEvent.click(screen.getByTestId("story-ref-choice-Ticket"));
    expect(currentStory().chapters[0]?.acts[0]).toMatchObject({
      title: "Last platform",
      plan: "Wait, then board.",
      characterIds: [keeper.id],
      propIds: [ticket.id],
      sceneId: platform.id,
    });

    fireEvent.change(screen.getByTestId("story-kf-title-0"), {
      target: { value: "The last announcement" },
    });
    fireEvent.blur(screen.getByTestId("story-kf-title-0"));
    fireEvent.change(screen.getByTestId("story-kf-size-0"), {
      target: { value: "close" },
    });
    fireEvent.change(screen.getByTestId("story-kf-move-0"), {
      target: { value: "pushIn" },
    });
    fireEvent.change(screen.getByTestId("story-kf-angle-0"), {
      target: { value: "low" },
    });
    fireEvent.change(screen.getByTestId("story-kf-role-0"), {
      target: { value: "firstFrame" },
    });
    const content = screen.getByTestId("story-kf-content-0");
    content.textContent = "`Keeper` looks up.";
    fireEvent.input(content);
    fireEvent.blur(content);
    fireEvent.change(screen.getByTestId("story-kf-motion-0"), {
      target: { value: "She turns toward the light." },
    });
    fireEvent.blur(screen.getByTestId("story-kf-motion-0"));
    fireEvent.change(screen.getByTestId("story-kf-seconds-0"), {
      target: { value: "3.5" },
    });
    fireEvent.change(screen.getByTestId("story-kf-image-model-0"), {
      target: { value: "painter-alt" },
    });
    fireEvent.click(screen.getByTestId("story-kf-dialogue-0"));
    fireEvent.change(screen.getByTestId("story-line-role-0"), {
      target: { value: keeper.id },
    });
    fireEvent.change(screen.getByTestId("story-line-text-0"), {
      target: { value: "We leave now." },
    });
    fireEvent.change(screen.getByTestId("story-line-tone-0"), {
      target: { value: "quiet" },
    });
    fireEvent.click(screen.getByTestId("story-line-done"));
    expect(currentStory().chapters[0]?.acts[0]?.keyframes[0]).toMatchObject({
      title: "The last announcement",
      shotSize: "close",
      cameraMove: "pushIn",
      angle: "low",
      filmRole: "firstFrame",
      motion: "She turns toward the light.",
      durationMs: 3_500,
      imageModel: "painter-alt",
      dialogue: [
        {
          characterId: keeper.id,
          speaker: "Keeper",
          text: "We leave now.",
          tone: "quiet",
        },
      ],
    });

    fireEvent.click(screen.getByTestId("story-kf-ref-remove-0-0"));
    expect(
      currentStory().chapters[0]?.acts[0]?.keyframes[0]?.references,
    ).toEqual([]);
    fireEvent.click(screen.getByTestId("story-kf-refs-default-0"));
    expect(
      currentStory().chapters[0]?.acts[0]?.keyframes[0]?.references,
    ).toBeUndefined();
    fireEvent.click(screen.getByTestId("story-kf-ref-0-0"));
    fireEvent.change(screen.getByTestId("story-inspector-form"), {
      target: { value: keeper.variants[0]!.id },
    });
    fireEvent.click(screen.getByTestId("story-inspector-close"));
    expect(
      currentStory().chapters[0]?.acts[0]?.keyframes[0]?.variantChoices,
    ).toEqual({ [keeper.id]: keeper.variants[0]!.id });

    fireEvent.click(
      screen.getByTestId("story-kf-more-0").querySelector("summary")!,
    );
    fireEvent.click(screen.getByTestId("story-kf-slot-0-not-needed"));
    expect(
      currentStory().chapters[0]?.acts[0]?.keyframes[0]?.artNotNeeded,
    ).toBe(true);
    fireEvent.click(
      screen.getByTestId("story-kf-more-0").querySelector("summary")!,
    );
    fireEvent.click(screen.getByTestId("story-kf-slot-0-need"));
    fireEvent.click(screen.getByTestId("story-act-granularity-keyframe-0"));
    fireEvent.change(
      within(screen.getByTestId("story-act-model-0")).getByRole("combobox"),
      { target: { value: "filmer" } },
    );
    expect(currentStory().chapters[0]?.acts[0]).toMatchObject({
      shotGranularity: "keyframe",
      videoModel: "filmer",
    });

    fireEvent.click(screen.getByTestId("story-kf-slot-0-again"));
    fireEvent.change(screen.getByTestId("story-image-prompt-text"), {
      target: { value: "Hand-written frame prompt" },
    });
    fireEvent.click(screen.getByTestId("story-image-prompt-save"));
    expect(currentStory().imagePromptOverrides).toEqual({
      [`keyframe:${chapter.id}:${act.id}:${shot.id}`]: {
        prompt: "Hand-written frame prompt",
        auto: expect.any(String),
      },
    });

    fireEvent.click(screen.getByTestId("story-act-granularity-act-0"));
    fireEvent.click(screen.getByTestId("story-act-video-go-0"));
    fireEvent.change(screen.getByTestId("story-video-prompt-text-0"), {
      target: { value: "Hand-written video prompt" },
    });
    fireEvent.click(screen.getByTestId("story-video-prompt-save"));
    expect(currentStory().videoPromptOverrides).toEqual({
      [`actVideo:${chapter.id}:${act.id}`]: {
        prompt: "Hand-written video prompt",
        auto: expect.any(String),
      },
    });
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).includes("/story/jobs"),
      ),
    ).toHaveLength(0);
  });
});
