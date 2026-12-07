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
  createProject,
  createScriptNode,
  createStory,
} from "../../../shared/domain";
import type { ModelsView } from "../../../api/models";
import { applyJobResults } from "../../story/jobs/apply";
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

const fetchMock = vi.fn<typeof fetch>();
let storyId = "";
let nodeId = "";

const originalStart = useStoryJobStore.getState().start;
const originalAdopt = useStoryJobStore.getState().adopt;

function studioModels(splitChars = 20_000): ModelsView {
  const model = (
    id: string,
    category: "text" | "image" | "speech",
    displayName: string,
  ) => ({
    id,
    category,
    protocol:
      category === "image"
        ? ("openaiImage" as const)
        : category === "speech"
          ? ("openaiSpeech" as const)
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
    ],
    defaults: {
      text: "writer",
      image: "painter",
      speech: "speaker",
      music: null,
      video: null,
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
});
