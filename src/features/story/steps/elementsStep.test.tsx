// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import type {
  StoryJobItemDraft,
  StoryJobKind,
  StoryJobRecord,
} from "../../../api/story";
import { generateApi } from "../../../api/generate";
import type { GenerateResponse } from "../../../api/generate";
import type { ModelsView } from "../../../api/models";
import { createElement, type MokaFile } from "../../../shared/domain";
import {
  buildStoryMokaFile,
  goldenNodeIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { actCast } from "../../../shared/domain/story";
import { currentUiPrefs, resetUiPrefs } from "../../../shared/prefs/prefsData";
import { undo } from "../../editor/commands/execute";
import { ELEMENTS_PAGE, ELEMENTS_PAGE_SIZES } from "./ElementsStep";
import { useAppStore } from "../../editor/stores/appStore";
import { useModelStore } from "../../settings/modelStore";
import { useHistoryStore } from "../../editor/stores/historyStore";
import { useProjectStore } from "../../editor/stores/projectStore";
import { StoryPage } from "../StoryPage";
import { useStoryJobStore } from "../stores/storyJobStore";
import { useStoryBatch } from "../stores/storyBatch";
import { useStoryModels } from "../stores/storyModels";
import { useStoryStore } from "../stores/storyStore";

const ids = storyIds();

/** What the room handed the server, in the order it handed it over. */
let starts: Array<{
  kind: StoryJobKind;
  items: StoryJobItemDraft[];
  /** The model the batch named, which is none until the room is set to one. */
  model: string | null;
  /** How many generations the batch may run at once against that model. */
  parallel?: number;
}> = [];
/** The batches the server is holding, newest first. */
let held: StoryJobRecord[] = [];
/** What each piece of the next batch is answered with, by the piece's id. */
let answers: Record<string, string> = {};
/** The files a picture ask comes home with, by the piece's id. */
let pictures: Record<string, string[]> = {};
/** The asset ids the room has asked the shelf to remove, in order. */
let deleted: string[] = [];
/** Whether the shelf refuses every removal, as one still in use is refused. */
let shelfRefuses = false;

/**
 * The server under the test: the project as it stands, the batches the room
 * starts, and the answers they come home with.
 *
 * A batch is answered when it is asked about on its own, which is what a poll
 * and a room coming back to a batch both do — a picture piece comes home with
 * the file it drew, a written one with the text it wrote.
 */
function serving(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const json = (payload: unknown, status = 200) =>
        Promise.resolve(
          new Response(JSON.stringify(payload), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      if (url.includes("/story/jobs")) {
        // A batch's answer being written down as read: the record as it stands
        // with the room's note on it, which is what the server answers with.
        const readIn = /\/story\/jobs\/([^/?]+)\/read$/.exec(url);
        if (readIn !== null) {
          const found = held.find((job) => job.id === readIn[1]);
          const marked =
            found === undefined
              ? undefined
              : { ...found, readAt: "2026-01-02T00:00:00Z" };
          if (marked !== undefined) {
            held = held.map((job) => (job.id === marked.id ? marked : job));
          }
          return marked === undefined
            ? json({ code: "NOT_FOUND", message: "no" }, 404)
            : json(marked);
        }
        if (method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            kind: StoryJobKind;
            items: StoryJobItemDraft[];
            model?: string | null;
            parallel?: number;
          };
          starts.push({
            kind: body.kind,
            items: body.items,
            model: body.model ?? null,
            parallel: body.parallel,
          });
          const record = batchOf(starts.length, body.kind, body.items);
          held = [record, ...held];
          return json(record);
        }
        const one = /\/story\/jobs\/([^/?]+)/.exec(url);
        if (one !== null) {
          const found = held.find((job) => job.id === one[1]);
          if (found === undefined) {
            return json({ code: "NOT_FOUND", message: "no" }, 404);
          }
          const home = answered(found);
          held = [home, ...held.filter((job) => job.id !== found.id)];
          return json(home);
        }
        return json(held);
      }
      if (
        method === "POST" &&
        url.endsWith("/api/v1/projects/current/assets")
      ) {
        const now = "2026-01-06T00:00:00Z";
        return json({
          entry: {
            id: "asset-picked",
            name: "picked.png",
            path: "assets/images/picked-00000000.png",
            mime: "image/png",
            bytes: 3,
            createdAt: now,
            updatedAt: now,
          },
          revision: useProjectStore.getState().moka?.metadata.revision ?? 1,
          updatedAt: now,
        });
      }
      if (
        method === "DELETE" &&
        url.includes("/api/v1/projects/current/assets/")
      ) {
        const id = url.split("/").pop() ?? "";
        if (shelfRefuses) {
          return json(
            {
              code: "ASSET_IN_USE",
              message: "The asset is referenced by canvas nodes",
            },
            409,
          );
        }
        deleted.push(id);
        return json({
          revision: useProjectStore.getState().moka?.metadata.revision ?? 1,
          updatedAt: "2026-01-05T00:00:00Z",
        });
      }
      if (url.includes("/api/v1/projects/current")) {
        return json({
          root: "/tmp/moka-elements-test",
          moka: useProjectStore.getState().moka,
          selfCheck: { ok: true, issues: [] },
          selfCheckVerified: true,
        });
      }
      return json({});
    }),
  );
}

/** A batch as it is handed over: every piece still going. */
function batchOf(
  number: number,
  kind: StoryJobKind,
  items: StoryJobItemDraft[],
): StoryJobRecord {
  return {
    id: `job-${number}`,
    projectId: "project-1",
    storyId: useProjectStore.getState().moka?.stories?.[0]?.id ?? ids.story,
    kind,
    status: "running",
    model: kind === "elements" ? "a-storyteller" : "a-painter",
    items: items.map((item) => ({
      ...item,
      inputs: item.inputs ?? [],
      params: item.params ?? {},
      status: "running",
    })),
    cancelRequested: false,
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  };
}

/** The same batch as it comes home, every piece answered as the test said. */
function answered(record: StoryJobRecord): StoryJobRecord {
  return {
    ...record,
    status: "succeeded",
    items: record.items.map((item) => ({
      ...item,
      status: "succeeded" as const,
      ...(answers[item.id] !== undefined ? { text: answers[item.id] } : {}),
      ...(pictures[item.id] !== undefined
        ? { assetIds: pictures[item.id] }
        : {}),
    })),
  };
}

/** The batch the room started last, coming home with its answers. */
async function comesBack(): Promise<void> {
  const found = held.find((job) => job.id === `job-${starts.length}`);
  if (found === undefined) throw new Error("a batch was started first");
  await act(async () => {
    await useStoryJobStore.getState().adopt(found.id);
  });
}

function openRoom(moka: MokaFile): void {
  useProjectStore.getState().hydrate({
    moka,
    root: "/tmp/moka-elements-test",
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  useStoryStore.getState().adopt(moka);
  render(<StoryPage />);
}

/** One element's card, which is where its own slots live. */
function card(name: string, kind: string): HTMLElement {
  return screen.getByTestId(`story-element-${kind}-${name}`);
}

/** The room as a reader reaches step three: the page, standing on elements. */
function openAtElements(moka: MokaFile): void {
  openRoom(moka);
  fireEvent.click(screen.getByTestId("story-step-elements"));
}

/**
 * The room opened again over the document as it stands, which is a refresh in
 * so many words: the window forgets the batches it has watched, and what they
 * answered is the document's — the one the reader has been working in.
 *
 * Answered once the room has listed its batches and read in whatever it had
 * to, so that what the assertions see is a room that has stood up rather than
 * one still standing up.
 */
async function openedAgain(): Promise<void> {
  cleanup();
  useStoryJobStore.getState().reset();
  const moka = useProjectStore.getState().moka;
  if (moka === null) throw new Error("a project is open");
  openAtElements(moka);
  // Listing the room's batches and reading in whatever has to be read in is a
  // queue of answered promises: one turn of the loop is the room stood up.
  await act(async () => {
    await new Promise((settle) => setTimeout(settle, 0));
  });
}

function story() {
  const held = useProjectStore.getState().moka?.stories?.[0];
  if (held === undefined) throw new Error("a story is open");
  return held;
}

function element(name: string) {
  return story().elements.find((held) => held.name === name);
}

function slotOf(name: string, view: "main" | "turnaround") {
  const held = element(name);
  if (held === undefined) throw new Error(`no element named ${name}`);
  return view === "main" ? held.main : held.turnaround;
}

/** Opens the folded row a character's voice lives in. */
function openVoice(name: string) {
  const toggle = screen.getByTestId(`story-element-advanced-${name}`);
  if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
}

/** The cast an ask is answered with, in the shape a model answers in. */
function castAnswer(
  characters: Array<{
    name: string;
    description: string;
    chapters?: number[];
  }>,
  scenes: Array<{
    name: string;
    description: string;
    chapters?: number[];
  }> = [],
  props: Array<{
    name: string;
    description: string;
    chapters?: number[];
  }> = [],
): string {
  return JSON.stringify({ characters, scenes, props });
}

beforeEach(() => {
  starts = [];
  held = [];
  answers = {};
  pictures = {};
  deleted = [];
  shelfRefuses = false;
  useModelStore.setState({ view: null });
  serving();
  resetUiPrefs();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useStoryStore.getState().forget();
  useStoryJobStore.getState().reset();
  useStoryModels.setState({ choices: {} });
  useStoryBatch.setState({ parallel: 3 });
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("finding the cast in the chapters", () => {
  it("reads the chapters once and writes what they hold into the story", async () => {
    openAtElements(buildStoryMokaFile());
    expect(screen.getByTestId("story-elements-counts").textContent).toContain(
      "2 characters",
    );

    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    // The story already holds a cast, so reading again is asked about first.
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    answers.elements = castAnswer(
      [{ name: "林", description: "灰呢大衣，说话很慢。", chapters: [1] }],
      [{ name: "末班车车厢", description: "空车厢。" }],
    );
    await comesBack();

    await waitFor(() => {
      expect(element("林")?.description).toBe("灰呢大衣，说话很慢。");
    });
    // The characters the reading did not name are gone, and so is the prop it
    // never saw; the drawings of the one it kept are the reader's still.
    expect(story().elements.map((each) => each.name)).toEqual([
      "林",
      "末班车车厢",
    ]);
    expect(slotOf("林", "main")?.takes[0]?.assetIds[0]).toBe(ids.heroMain);
    // What the reading wrote is the element's own words, and the box they are
    // written in stays open: a reading coming home is not an agreement that
    // the reader gave.
    const box = screen.getByTestId(
      "story-element-description-林",
    ) as HTMLTextAreaElement;
    expect(box.value).toBe("灰呢大衣，说话很慢。");
    expect(box.readOnly).toBe(false);
    expect(starts[0]?.kind).toBe("elements");
    expect(starts[0]?.items[0]?.capability).toBe("text");
  });

  it("says what of an answer it could not read, beside the list", async () => {
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    // A model answering in the words the ask describes the groups with rather
    // than the ones its shape names: the near-miss groups are read all the
    // same, and the group nothing was read from is said out loud.
    answers.elements = JSON.stringify({
      characters: [{ name: "林", description: "灰呢大衣。", chapters: [1] }],
      places: [{ name: "站外雨棚", description: "雨水顺着铁架走。" }],
      moods: [{ name: "湿冷", description: "雨水的气味。" }],
    });
    await comesBack();

    await waitFor(() => {
      expect(story().elements.map((each) => each.name)).toEqual([
        "林",
        "站外雨棚",
      ]);
    });
    expect(card("站外雨棚", "scene")).toBeTruthy();
    expect(screen.getByTestId("story-elements-warnings").textContent).toContain(
      "moods",
    );
  });

  it("says on the button that asked while the reading is under way", async () => {
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });

    // A chapter's worth of words takes a while, and the reader is told so
    // where they pressed rather than only in the tally beneath the list.
    const button = screen.getByTestId("story-elements-recognise");
    expect(button.textContent).toContain("Reading the chapters…");
    expect(button.querySelector(".story-spin")).toBeTruthy();
    expect((button as HTMLButtonElement).disabled).toBe(true);

    answers.elements = castAnswer(
      [{ name: "林", description: "灰呢大衣，说话很慢。", chapters: [1] }],
      [],
    );
    await comesBack();
    await waitFor(() => {
      const done = screen.getByTestId("story-elements-recognise");
      expect(done.textContent).toContain("Read the chapters again");
      expect(done.querySelector(".story-spin")).toBeNull();
    });
  });

  it("says what reading again costs before it reads again", async () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    const asked = screen.getByTestId("recognise-elements");
    expect(asked.textContent).toContain("4 elements");
    expect(asked.textContent).toContain("No picture is ever deleted");
    fireEvent.click(screen.getByTestId("recognise-elements-cancel"));
    expect(screen.queryByTestId("recognise-elements")).toBeNull();
    expect(starts).toHaveLength(0);

    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.kind).toBe("elements");
  });
});

describe("a room opened again over what it has already read", () => {
  it("keeps the newest reading, the reader's own changes, and the pictures", async () => {
    openAtElements(buildStoryMokaFile());

    // A first reading of the chapters, which finds the cast it finds.
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    answers.elements = castAnswer([
      { name: "林", description: "灰呢大衣，说话很慢。", chapters: [1] },
    ]);
    await comesBack();
    await waitFor(() => {
      expect(element("林")).toBeTruthy();
    });

    // Reading again, because the room is not happy with what came back: the
    // second reading is the newer word on the same cast.
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(2);
    });
    answers.elements = castAnswer([
      { name: "恋人甲", description: "短碎黑发。", chapters: [1] },
      { name: "恋人乙", description: "齐肩黑发。", chapters: [1] },
    ]);
    await comesBack();
    await waitFor(() => {
      expect(story().elements.map((each) => each.name)).toEqual([
        "恋人甲",
        "恋人乙",
      ]);
    });

    // One of them is drawn, and the picture is the reader's from then on.
    const drawnId = element("恋人甲")?.id ?? "";
    fireEvent.click(
      within(card("恋人甲", "character")).getByTestId(
        "story-slot-main-generate",
      ),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(3);
    });
    pictures[`element:main:${drawnId}`] = ["asset-lover-main"];
    await comesBack();
    await waitFor(() => {
      expect(slotOf("恋人甲", "main")?.takes).toHaveLength(1);
    });

    // What the reader says to the cast by hand: one added, one taken out, and
    // a description of their own over the words the reading brought.
    fireEvent.click(screen.getByTestId("story-elements-add"));
    fireEvent.change(screen.getByTestId("add-element-kind"), {
      target: { value: "scene" },
    });
    fireEvent.change(screen.getByTestId("add-element-name"), {
      target: { value: "候车厅" },
    });
    fireEvent.change(screen.getByTestId("add-element-description"), {
      target: { value: "长椅上空无一人。" },
    });
    fireEvent.click(screen.getByTestId("add-element-confirm"));
    fireEvent.click(screen.getByTestId("story-element-remove-恋人乙"));
    fireEvent.click(screen.getByTestId("remove-element-confirm"));
    fireEvent.change(screen.getByTestId("story-element-description-恋人甲"), {
      target: { value: "短碎黑发，秋夜外套。" },
    });
    fireEvent.blur(screen.getByTestId("story-element-description-恋人甲"));
    await waitFor(() => {
      expect(element("恋人甲")?.description).toBe("短碎黑发，秋夜外套。");
    });

    // The room opened again reads the batches it already read a second time
    // over — and every one of them says its answer is in, so none of it is
    // written into the story again over what the reader has said since.
    const toasts = useAppStore.getState().toasts.length;
    await openedAgain();

    expect(
      story()
        .elements.map((each) => each.name)
        .sort(),
    ).toEqual(["候车厅", "恋人甲"]);
    expect(element("恋人甲")?.description).toBe("短碎黑发，秋夜外套。");
    expect(
      slotOf("恋人甲", "main")?.takes.map((take) => take.assetIds[0]),
    ).toEqual(["asset-lover-main"]);
    expect(
      within(card("恋人甲", "character"))
        .getByTestId("story-slot-main")
        .querySelector("img")
        ?.getAttribute("src"),
    ).toBe(
      `/api/v1/projects/current/assets/asset-lover-main?w=480&project=${goldenNodeIds().project}`,
    );
    // Nothing was asked for a second time, and nothing was said again.
    expect(starts).toHaveLength(3);
    expect(useAppStore.getState().toasts).toHaveLength(toasts);
  });
});

describe("a telling read in parts", () => {
  /**
   * A deployment whose story room is set to carry little at a time.
   *
   * The batch ceiling is the reader's, since it is the model answering that
   * decides it: what a test sets here is what the room reads when it plans the
   * parts.
   */
  function readingInParts(batchChars: number): void {
    useModelStore.setState({
      view: {
        version: 1,
        revision: 1,
        models: [],
        defaults: {
          text: null,
          image: null,
          speech: null,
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
          story: { splitChars: batchChars },
        },
        secretStorage: "unset",
      },
    });
  }

  it("reads the telling a part at a time, and adds what each part found", async () => {
    // Both chapters together weigh more than one ask may carry, so each is
    // read on its own.
    readingInParts(30);
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.items[0]?.id).toBe("elements:1");
    expect(starts[0]?.items[0]?.prompt).toContain("1. 第一章 站台");
    expect(starts[0]?.items[0]?.prompt).not.toContain("第二章 车厢");
    expect(screen.getByTestId("story-elements-wave").textContent).toBe(
      "Batch 1 of 2",
    );
    // The second part waits for the first to come home rather than being
    // started over the top of it: two batches out at once are both written into
    // the same cast, and the last one home is the only one left standing.
    answers["elements:1"] = castAnswer([
      { name: "林", description: "灰呢大衣，说话很慢。", chapters: [1] },
    ]);
    await comesBack();

    await waitFor(() => {
      expect(starts).toHaveLength(2);
    });
    // The second part is the telling's own second chapter, under the number
    // the telling gives it, so what it finds is filed against the right one.
    expect(starts[1]?.items[0]?.id).toBe("elements:2");
    expect(starts[1]?.items[0]?.prompt).toContain("2. 第二章 车厢");
    expect(screen.getByTestId("story-elements-wave").textContent).toBe(
      "Batch 2 of 2",
    );
    answers["elements:2"] = castAnswer(
      [{ name: "林", description: "四十岁上下，穿深色大衣。", chapters: [2] }],
      [{ name: "末班车车厢", description: "空车厢。", chapters: [2] }],
    );
    // The merge's own answer is ready before its ask is made, so a look that
    // comes back between the two lands the merged words rather than an empty
    // answer.
    answers["elements:merge:1"] = castAnswer([
      { name: "林", description: "四十岁上下，穿灰呢大衣，说话很慢。" },
    ]);
    await comesBack();

    // What the second part found was added to the cast rather than standing in
    // its place: the character both parts saw is one element. Its words about
    // that character were held for the merge — the domain and apply tests pin
    // that down — and the chapters both parts read it in are already added up.
    expect(story().elements.filter((each) => each.name === "林")).toHaveLength(
      1,
    );
    expect(element("林")?.chapterIds).toEqual([
      ids.chapterFirst,
      ids.chapterSecond,
    ]);
    // With every part home, the repeated name is asked to be put together once,
    // and the ask carries both parts' words rather than only the last.
    await waitFor(() => {
      expect(starts).toHaveLength(3);
    });
    expect(starts[2]?.items[0]?.id).toBe("elements:merge:1");
    expect(starts[2]?.items[0]?.prompt).toContain("灰呢大衣，说话很慢。");
    expect(starts[2]?.items[0]?.prompt).toContain("四十岁上下，穿深色大衣。");
    // A name only one part returned to is not repeated and has no merge ask.
    expect(starts[2]?.items[0]?.prompt).not.toContain("末班车车厢");
    // The merged words overwrite the first description, while the readings and
    // the chapters the parts added stay where they were.
    await waitFor(() => {
      expect(element("林")?.description).toBe(
        "四十岁上下，穿灰呢大衣，说话很慢。",
      );
    });
    expect(element("林")?.chapterIds).toEqual([
      ids.chapterFirst,
      ids.chapterSecond,
    ]);
    expect(element("末班车车厢")?.chapterIds).toEqual([
      ids.chapterFirst,
      ids.chapterSecond,
    ]);
    // What neither part named stays: a part read its own chapters and nothing
    // else, and a part never seeing the keeper of the tale is not the telling
    // saying they are gone.
    expect(
      story()
        .elements.map((each) => each.name)
        .sort(),
    ).toEqual(["林", "末班车车厢", "周", "旧车票"].sort());
    // Every part was sent and the merge is done: nothing of the reading is
    // waiting on this step any more.
    expect(useStoryStore.getState().elementsBusy).toBe(false);
  });

  it("asks before the step is left while the reading is still going", async () => {
    readingInParts(30);
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(useStoryStore.getState().elementsBusy).toBe(true);

    // The second part has not been sent yet, so leaving now would drop it.
    fireEvent.click(screen.getByTestId("story-step-idea"));
    expect(screen.getByTestId("leave-elements")).toBeTruthy();
    expect(useStoryStore.getState().step).toBe("elements");

    fireEvent.click(screen.getByTestId("leave-elements-cancel"));
    expect(screen.queryByTestId("leave-elements")).toBeNull();
    expect(useStoryStore.getState().step).toBe("elements");

    fireEvent.click(screen.getByTestId("story-step-idea"));
    fireEvent.click(screen.getByTestId("leave-elements-confirm"));
    expect(useStoryStore.getState().step).toBe("idea");
  });
});

describe("the model a reading is asked of", () => {
  /** The two storytellers a deployment that keeps a spare looks like. */
  const storyteller = (id: string, displayName: string) => ({
    id,
    category: "text" as const,
    protocol: "openaiChat",
    url: "https://api.example.com/v1/chat/completions",
    model: `${id}-1`,
    displayName,
    enabled: true,
    apiKey: { set: true, masked: "sk-…abcd" },
  });

  beforeEach(() => {
    useModelStore.setState({
      view: {
        version: 1,
        revision: 3,
        models: [
          storyteller("scribe-1", "Scribe One"),
          storyteller("scribe-2", "Scribe Two"),
        ],
        defaults: {
          text: "scribe-1",
          image: null,
          speech: null,
          music: null,
          video: null,
          asr: null,
        },
        preferences: {
          systemPrompt: "",
          reasoningEffort: "auto",
          image: { size: "1:1", quality: "auto", background: "auto", count: 1 },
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
          story: { splitChars: 12_000 },
        },
        secretStorage: "unset",
      },
    });
  });

  it("asks the model the room is set to rather than the deployment's default", async () => {
    openAtElements(buildStoryMokaFile());

    // The place keeps a list of models; ticking one asks every batch of words
    // of it, and the room offers the default as the empty list.
    fireEvent.click(screen.getByTestId("story-model-text-toggle"));
    expect(screen.getByTestId("story-model-text-default").textContent).toBe(
      "Settings default",
    );
    expect(
      screen.getByTestId("story-model-text-option-scribe-1").parentElement
        ?.textContent,
    ).toContain("Scribe One");
    fireEvent.click(screen.getByTestId("story-model-text-option-scribe-2"));

    fireEvent.click(screen.getByTestId("story-elements-recognise"));
    fireEvent.click(screen.getByTestId("recognise-elements-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.model).toBe("scribe-2");
    // The choice is the machine's, so the next reading is asked of it too.
    expect(currentUiPrefs().storyModels).toEqual({ text: ["scribe-2"] });
  });

  it("starts its batches at the count the room is set to run at once", async () => {
    openAtElements(buildStoryMokaFile());

    const parallel = screen.getByTestId("story-parallel");
    expect((parallel as HTMLSelectElement).value).toBe("3");
    fireEvent.change(parallel, { target: { value: "2" } });
    expect(currentUiPrefs().storyParallel).toBe(2);

    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    // The count travels with the batch, so the server queues the pieces
    // against the model rather than opening the whole cast at once.
    expect(starts[0]?.parallel).toBe(2);
  });

  it("draws an element with the picture model its card names", async () => {
    const view = useModelStore.getState().view!;
    const painter = (id: string, displayName: string) => ({
      id,
      category: "image" as const,
      protocol: "openaiImage",
      url: "https://api.example.com/v1/images/generations",
      model: `${id}-1`,
      displayName,
      enabled: true,
      apiKey: { set: true, masked: "sk-…abcd" },
    });
    useModelStore.setState({
      view: {
        ...view,
        models: [
          ...view.models,
          painter("paint-1", "Paint One"),
          painter("paint-2", "Paint Two"),
        ],
        defaults: { ...view.defaults, image: "paint-1" },
      },
    });
    openAtElements(buildStoryMokaFile());

    const picker = within(
      screen.getByTestId("story-element-model-旧车票"),
    ).getByRole("combobox");
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["The room's picture model", "Paint One", "Paint Two"]);
    fireEvent.change(picker, { target: { value: "paint-2" } });
    await waitFor(() => {
      expect(element("旧车票")?.imageModel).toBe("paint-2");
    });

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-slot-main-generate"),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.model).toBe("paint-2");

    // The card's own model is one of the reader's answers, and putting it
    // back to the room's own takes it off the element again.
    fireEvent.change(picker, { target: { value: "" } });
    await waitFor(() => {
      expect(element("旧车票")?.imageModel).toBeUndefined();
    });
  });

  it("changes the picture model of every chosen element at once", async () => {
    const view = useModelStore.getState().view!;
    const painter = (id: string, displayName: string) => ({
      id,
      category: "image" as const,
      protocol: "openaiImage",
      url: "https://api.example.com/v1/images/generations",
      model: `${id}-1`,
      displayName,
      enabled: true,
      apiKey: { set: true, masked: "sk-…abcd" },
    });
    useModelStore.setState({
      view: {
        ...view,
        models: [
          ...view.models,
          painter("paint-1", "Paint One"),
          painter("paint-2", "Paint Two"),
        ],
        defaults: { ...view.defaults, image: "paint-1" },
      },
    });
    openAtElements(buildStoryMokaFile());
    const before = useHistoryStore.getState().undoStack.length;

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-element-select-旧车票"),
    );
    fireEvent.click(
      within(card("林", "character")).getByTestId("story-element-select-林"),
    );
    fireEvent.change(screen.getByTestId("story-bulk-action"), {
      target: { value: "model" },
    });
    const models = screen.getByTestId("story-bulk-model");
    expect(
      within(models)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "Choose a model…",
      "The room's picture model",
      "Paint One",
      "Paint Two",
    ]);
    fireEvent.change(models, { target: { value: "paint-2" } });

    await waitFor(() => {
      expect(element("旧车票")?.imageModel).toBe("paint-2");
      expect(element("林")?.imageModel).toBe("paint-2");
    });
    expect(element("周")?.imageModel).toBeUndefined();
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);

    act(() => {
      undo();
    });
    expect(element("旧车票")?.imageModel).toBeUndefined();
    expect(element("林")?.imageModel).toBeUndefined();
  });
});

describe("choosing several elements", () => {
  it("checks every element of the group being looked at", () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.click(screen.getByTestId("story-elements-group-prop"));
    fireEvent.click(screen.getByTestId("story-elements-select-all"));
    expect(
      (
        within(card("旧车票", "prop")).getByTestId(
          "story-element-select-旧车票",
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(screen.getByTestId("story-bulk").textContent).toContain("1 chosen");
    expect(screen.getByTestId("story-elements-select-all").textContent).toBe(
      "Clear selection",
    );

    fireEvent.click(screen.getByTestId("story-elements-select-all"));
    expect(screen.queryByTestId("story-bulk")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-group-all"));
    fireEvent.click(screen.getByTestId("story-elements-select-all"));
    expect(screen.getByTestId("story-bulk").textContent).toContain("4 chosen");
  });

  it("takes the chosen few out of the cast as one step", async () => {
    openAtElements(buildStoryMokaFile());
    const before = useHistoryStore.getState().undoStack.length;

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-element-select-旧车票"),
    );
    fireEvent.click(
      within(card("末班车车厢", "scene")).getByTestId(
        "story-element-select-末班车车厢",
      ),
    );
    expect(screen.getByTestId("story-bulk").textContent).toContain("2 chosen");

    fireEvent.change(screen.getByTestId("story-bulk-action"), {
      target: { value: "delete" },
    });
    fireEvent.click(screen.getByTestId("remove-elements-confirm"));

    await waitFor(() => {
      expect(story().elements.map((held) => held.name)).toEqual(["林", "周"]);
    });
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);
    expect(screen.queryByTestId("story-bulk")).toBeNull();
  });
});

describe("a description the reader rewrites", () => {
  it("is the reader's to rewrite whenever they like, with nothing to agree to", () => {
    openAtElements(buildStoryMokaFile());
    const box = screen.getByTestId(
      "story-element-description-旧车票",
    ) as HTMLTextAreaElement;
    expect(box.value).toBe("边角磨圆的硬纸车票。");
    expect(box.readOnly).toBe(false);

    // The step is settled by its own press: there is no agreement to give on
    // a card, and none to take back.
    expect(screen.queryByTestId("story-element-confirm-旧车票")).toBeNull();
    expect(screen.queryByTestId("story-element-unconfirm-旧车票")).toBeNull();
    expect(screen.queryByTestId("story-element-state-旧车票")).toBeNull();
  });

  it("is written down as one step of the history, and given back whole on undo", async () => {
    openAtElements(buildStoryMokaFile());
    const before = useHistoryStore.getState().undoStack.length;
    const box = () =>
      screen.getByTestId("story-element-description-林") as HTMLTextAreaElement;

    fireEvent.change(box(), { target: { value: "灰呢大衣，说话很慢。" } });
    fireEvent.blur(box());
    await waitFor(() => {
      expect(element("林")?.description).toBe("灰呢大衣，说话很慢。");
    });
    // Typed, then written down once: a paragraph is one step to take back,
    // not one per letter — and the words stay open to the next change.
    const steps = useHistoryStore.getState().undoStack;
    expect(steps).toHaveLength(before + 1);
    // The step is named in the reader's own words rather than by its key.
    expect(steps.at(-1)?.label).toBe("Write the elements");
    expect(box().readOnly).toBe(false);

    act(() => {
      undo();
    });
    expect(element("林")?.description).toBe("四十岁上下，深色大衣，说话很慢。");
  });

  it("names the chapters an element stands in", () => {
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-element-chapters-旧车票"));
    const menu = screen.getByTestId("story-element-chapters-menu");
    // The story's own chapters, counted in the menu the way the cards are.
    fireEvent.click(menu.querySelectorAll("button")[0]!);

    expect(element("旧车票")?.chapterIds).toEqual([ids.chapterFirst]);
  });

  it("names the chapters an element stands in, two at a time", () => {
    const moka = buildStoryMokaFile();
    const story = moka.stories![0]!;
    story.chapters = [
      ...story.chapters,
      ...["chapter-extra-1", "chapter-extra-2"].map((id, at) => ({
        id,
        title: `Extra ${at + 1}`,
        synopsis: "",
        targetDurationMs: 0,
        acts: [],
      })),
    ];
    story.elements.find((held) => held.name === "旧车票")!.chapterIds =
      story.chapters.map((chapter) => chapter.id);
    openAtElements(moka);

    const held = screen.getByTestId("story-element-prop-旧车票");
    expect(within(held).getAllByText(/^Chapter \d+$/)).toHaveLength(2);
    expect(
      within(held).getByTestId("story-element-chapters-more-旧车票")
        .textContent,
    ).toBe("…");
  });
});

describe("the pictures of an element", () => {
  it("asks for a main picture from the description, in its kind's frame", async () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-slot-main-generate"),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    const item = starts[0]?.items[0];
    expect(starts[0]?.kind).toBe("elementArt");
    expect(item?.capability).toBe("image");
    expect(item?.target).toEqual({
      kind: "elementArt",
      elementId: ids.prop,
      view: "main",
    });
    expect(item?.inputs).toEqual([]);
    // A prop is square unless its card says otherwise.
    expect(item?.params).toEqual({ size: "1024x1024" });

    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    pictures[`element:main:${ids.prop}`] = ["asset-ticket-main"];
    await comesBack();

    await waitFor(() => {
      expect(slotOf("旧车票", "main")?.takes).toHaveLength(1);
    });
    const shown = within(card("旧车票", "prop"))
      .getByTestId("story-slot-main")
      .querySelector("img");
    expect(shown?.getAttribute("src")).toBe(
      `/api/v1/projects/current/assets/asset-ticket-main?w=480&project=${goldenNodeIds().project}`,
    );
  });

  it("keeps a picture the project already holds, without asking a model", () => {
    openAtElements(buildStoryMokaFile());
    const before = useHistoryStore.getState().undoStack.length;

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-slot-main-library"),
    );
    const library = screen.getByTestId("story-library");
    expect(within(library).getByText("hero-main")).toBeTruthy();
    fireEvent.click(
      within(library).getByTestId(`story-library-${ids.heroMain}`),
    );

    expect(slotOf("旧车票", "main")?.takes[0]?.assetIds).toEqual([
      ids.heroMain,
    ]);
    expect(screen.queryByTestId("story-library")).toBeNull();
    expect(starts).toEqual([]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);
  });

  it("files a picture from this computer on the shelf and keeps it", async () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.change(
      within(card("旧车票", "prop")).getByTestId(
        "story-slot-main-upload-input",
      ),
      {
        target: {
          files: [new File(["png"], "picked.png", { type: "image/png" })],
        },
      },
    );

    await waitFor(() => {
      expect(slotOf("旧车票", "main")?.takes[0]?.assetIds).toEqual([
        "asset-picked",
      ]);
    });
    // The file is the project's before the place names it: the shelf holds
    // it, and the next element may keep the same file.
    expect(
      useProjectStore
        .getState()
        .moka?.resources.images.some((entry) => entry.id === "asset-picked"),
    ).toBe(true);
    expect(starts).toEqual([]);
  });

  it("gives each kind its own frame, and a thing the one its card names", async () => {
    openAtElements(buildStoryMokaFile());
    const shape = (name: string, kind: string) =>
      (
        within(card(name, kind))
          .getByTestId("story-slot-main")
          .querySelector(
            ".story-slot-picture img, .story-slot-empty",
          ) as HTMLElement
      ).style.aspectRatio;

    // A character is upright, a place follows the film, and a thing is square
    // until its card says otherwise.
    expect(shape("林", "character")).toBe("9 / 16");
    expect(shape("末班车车厢", "scene")).toBe("16 / 9");
    expect(shape("旧车票", "prop")).toBe("1 / 1");
    expect(
      within(card("林", "character")).queryByTestId("story-element-ratio-林"),
    ).toBeNull();
    expect(
      within(card("末班车车厢", "scene")).queryByTestId(
        "story-element-ratio-末班车车厢",
      ),
    ).toBeNull();

    const ratio = within(card("旧车票", "prop"))
      .getByTestId("story-element-ratio-旧车票")
      .querySelector("select")!;
    fireEvent.change(ratio, { target: { value: "9:16" } });
    await waitFor(() => {
      expect(element("旧车票")?.ratio).toBe("9:16");
    });
    expect(shape("旧车票", "prop")).toBe("9 / 16");

    fireEvent.click(
      within(card("旧车票", "prop")).getByTestId("story-slot-main-generate"),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.items[0]?.params).toEqual({ size: "1024x1536" });
  });

  it("draws the four views from the main picture, and only once there is one", async () => {
    // Both characters are here to be asked: 周 has a picture and no views yet,
    // and the thing that was a prop has been made a character with four views
    // of its own and nothing drawn at all.
    const moka = buildStoryMokaFile();
    const last = moka.stories![0].elements[3]!;
    last.kind = "character";
    last.turnaround = { takes: [] };
    openAtElements(moka);

    const waiting = within(
      screen.getByTestId("story-element-character-旧车票"),
    ).getByTestId("story-slot-turnaround-generate") as HTMLButtonElement;
    // The element with no main picture is the one that waits for it.
    expect(waiting.disabled).toBe(true);
    expect(waiting.getAttribute("title")).toBe(
      "Draw the main picture first — the four views are made from it",
    );

    fireEvent.click(
      within(card("周", "character")).getByTestId(
        "story-slot-turnaround-generate",
      ),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    const item = starts[0]?.items[0];
    expect(item?.target).toEqual({
      kind: "elementArt",
      elementId: ids.partner,
      view: "turnaround",
    });
    expect(item?.inputs).toEqual([
      { role: "reference", assetId: ids.partnerMain },
    ]);
  });

  it("waits on the card being drawn while the rest of the cast stays askable", async () => {
    openAtElements(buildStoryMokaFile());

    // The one element with no picture is asked for, which leaves a batch out.
    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });

    // Its own card says a picture is being made and offers no second ask of the
    // same place; the bulk button, which would ask for that place again, is
    // gone rather than counting work already handed over.
    const prop = card("旧车票", "prop");
    expect(within(prop).getByTestId("story-slot-main").textContent).toContain(
      "Drawing…",
    );
    expect(within(prop).queryByTestId("story-slot-main-generate")).toBeNull();
    expect(screen.queryByTestId("story-elements-draw-all")).toBeNull();

    // Another card's own ask is still one a reader can make: one place waiting
    // on its painter is not the whole cast waiting.
    const views = within(card("周", "character")).getByTestId(
      "story-slot-turnaround-generate",
    ) as HTMLButtonElement;
    expect(views.disabled).toBe(false);
    fireEvent.click(views);
    await waitFor(() => {
      expect(starts).toHaveLength(2);
    });
    expect(starts[1]?.items[0]?.target).toEqual({
      kind: "elementArt",
      elementId: ids.partner,
      view: "turnaround",
    });
  });

  it("shows a picture being drawn again over the one it replaces, and only there", async () => {
    openAtElements(buildStoryMokaFile());
    const hero = card("林", "character");

    fireEvent.click(within(hero).getByTestId("story-slot-main-again"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });

    // The place being drawn again says so over its own picture...
    const main = within(hero).getByTestId("story-slot-main");
    expect(main.querySelector(".story-slot-veil")?.textContent).toContain(
      "Drawing…",
    );
    expect(
      (within(hero).getByTestId("story-slot-main-again") as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // ...and the same character's four views, which nobody is making, do not.
    const turnaround = within(hero).getByTestId("story-slot-turnaround");
    expect(turnaround.querySelector(".story-slot-veil")).toBeNull();
    expect(
      (
        within(hero).getByTestId(
          "story-slot-turnaround-again",
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("keeps the take a reader picks, and the rest in the order they were", async () => {
    const moka = buildStoryMokaFile();
    const hero = moka.stories![0].elements[0]!;
    hero.main.takes = [
      { assetIds: [ids.heroMain], createdAt: "2026-01-02T00:00:00Z" },
      { assetIds: ["asset-hero-b"], createdAt: "2026-01-03T00:00:00Z" },
      { assetIds: ["asset-hero-c"], createdAt: "2026-01-04T00:00:00Z" },
    ];
    openAtElements(moka);

    fireEvent.click(
      within(card("林", "character")).getByTestId("story-slot-main-pick"),
    );
    // The take being kept is the newest of the list, and it is marked as such.
    expect(screen.getByTestId("story-pick-asset-hero-c").className).toContain(
      "is-current",
    );
    fireEvent.click(screen.getByTestId("story-pick-asset-hero-b"));
    expect(slotOf("林", "main")?.takes.map((take) => take.assetIds[0])).toEqual(
      [ids.heroMain, "asset-hero-b", "asset-hero-c"],
    );
    fireEvent.click(screen.getByTestId("story-picks-confirm"));

    expect(slotOf("林", "main")?.takes.map((take) => take.assetIds[0])).toEqual(
      [ids.heroMain, "asset-hero-c", "asset-hero-b"],
    );
    expect(screen.queryByTestId("story-picks")).toBeNull();
  });

  it("throws an old drawing away, and its file with it", async () => {
    const moka = buildStoryMokaFile();
    const hero = moka.stories![0].elements[0]!;
    hero.main.takes = [
      { assetIds: [ids.heroMain], createdAt: "2026-01-02T00:00:00Z" },
      { assetIds: ["asset-hero-b"], createdAt: "2026-01-03T00:00:00Z" },
      { assetIds: ["asset-hero-c"], createdAt: "2026-01-04T00:00:00Z" },
    ];
    moka.resources.images.push({
      id: "asset-hero-b",
      name: "hero-b",
      path: "assets/images/hero-b-00000000.png",
      mime: "image/png",
      bytes: 120_000,
      createdAt: "2026-01-03T00:00:00Z",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    openAtElements(moka);

    fireEvent.click(
      within(card("林", "character")).getByTestId("story-slot-main-pick"),
    );
    // The drawing in use is not one to throw away, so it carries no ✕.
    expect(screen.queryByTestId("story-pick-remove-asset-hero-c")).toBeNull();
    fireEvent.click(screen.getByTestId("story-pick-remove-asset-hero-b"));
    fireEvent.click(screen.getByTestId("story-pick-remove-confirm"));

    await waitFor(() => {
      expect(
        slotOf("林", "main")?.takes.map((take) => take.assetIds[0]),
      ).toEqual([ids.heroMain, "asset-hero-c"]);
    });
    await waitFor(() => {
      expect(deleted).toEqual(["asset-hero-b"]);
    });
    expect(
      useProjectStore
        .getState()
        .moka?.resources.images.map((entry) => entry.id),
    ).not.toContain("asset-hero-b");
  });

  it("keeps a file the project still uses, saying so", async () => {
    const moka = buildStoryMokaFile();
    const hero = moka.stories![0].elements[0]!;
    hero.main.takes = [
      { assetIds: ["asset-hero-b"], createdAt: "2026-01-03T00:00:00Z" },
      { assetIds: [ids.heroMain], createdAt: "2026-01-04T00:00:00Z" },
    ];
    moka.resources.images.push({
      id: "asset-hero-b",
      name: "hero-b",
      path: "assets/images/hero-b-00000000.png",
      mime: "image/png",
      bytes: 120_000,
      createdAt: "2026-01-03T00:00:00Z",
      updatedAt: "2026-01-03T00:00:00Z",
    });
    shelfRefuses = true;
    openAtElements(moka);

    fireEvent.click(
      within(card("林", "character")).getByTestId("story-slot-main-pick"),
    );
    fireEvent.click(screen.getByTestId("story-pick-remove-asset-hero-b"));
    fireEvent.click(screen.getByTestId("story-pick-remove-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("story-pick-notice").textContent).toContain(
        "still used elsewhere",
      );
    });
    // The story let it go; the shelf did not.
    expect(slotOf("林", "main")?.takes.map((take) => take.assetIds[0])).toEqual(
      [ids.heroMain],
    );
    expect(
      useProjectStore
        .getState()
        .moka?.resources.images.map((entry) => entry.id),
    ).toContain("asset-hero-b");
  });

  it("adds a redrawn picture to the place rather than replacing what is there", async () => {
    openAtElements(buildStoryMokaFile());
    const before = slotOf("林", "main")?.takes.length ?? 0;

    fireEvent.click(
      within(card("林", "character")).getByTestId("story-slot-main-again"),
    );
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    pictures[`element:main:${ids.hero}`] = ["asset-hero-again"];
    await comesBack();

    await waitFor(() => {
      expect(slotOf("林", "main")?.takes).toHaveLength(before + 1);
    });
    expect(
      slotOf("林", "main")?.takes.map((take) => take.assetIds[0]),
    ).toContain(ids.heroMain);
  });

  it("reads the list of missing pictures before it draws any of them", async () => {
    openAtElements(buildStoryMokaFile());
    const button = screen.getByTestId("story-elements-draw-all");
    expect(button.textContent).toBe("Draw every missing picture (1)");

    fireEvent.click(button);
    const dialog = screen.getByTestId("story-bulk-draw");
    expect(dialog.textContent).toContain("Places still without a picture: 1");
    expect(
      within(dialog).getByTestId("story-bulk-draw-item-0").textContent,
    ).toContain("旧车票");
    // The list draws nothing by itself, and closing it takes nothing back.
    expect(starts).toEqual([]);
    fireEvent.click(screen.getByTestId("story-bulk-draw-cancel"));
    expect(screen.queryByTestId("story-bulk-draw")).toBeNull();
    expect(starts).toEqual([]);

    // The confirm beneath the list is what pays for the pictures.
    fireEvent.click(button);
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(screen.queryByTestId("story-bulk-draw")).toBeNull();
    expect(starts[0]?.items).toHaveLength(1);
  });

  it("lists every picture of the cast, each a way to its own card", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);

    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    const dialog = screen.getByTestId("story-bulk-draw");
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(20);

    // A row closes the list and turns to the page its card stands on, with no
    // picture asked for on the way.
    fireEvent.click(within(dialog).getByTestId("story-bulk-draw-item-14"));
    expect(screen.queryByTestId("story-bulk-draw")).toBeNull();
    expect(starts).toEqual([]);
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );
    expect(screen.getByTestId("story-element-prop-道具 15")).toBeTruthy();
  });

  it("lists the characters still without four views, and draws them on confirm", async () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.click(screen.getByTestId("story-elements-views-all"));
    const dialog = screen.getByTestId("story-bulk-views");
    expect(dialog.textContent).toContain("Characters still without");
    expect(
      within(dialog).getByTestId("story-bulk-views-item-0").textContent,
    ).toContain("周");
    expect(starts).toEqual([]);

    fireEvent.click(screen.getByTestId("story-bulk-views-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.items[0]?.target).toEqual({
      kind: "elementArt",
      elementId: ids.partner,
      view: "turnaround",
    });
  });

  it("draws the set the reader chose for each missing picture", async () => {
    openAtElements(buildStoryMokaFile());
    fireEvent.change(screen.getByTestId("story-elements-draw-all-count"), {
      target: { value: "3" },
    });
    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));

    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.items).toHaveLength(3);
    expect(starts[0]?.items.every((item) => item.copies === 3)).toBe(true);
  });

  it("rewrites a picture's words once before drawing its set", async () => {
    useModelStore.setState({
      view: {
        version: 1,
        revision: 1,
        models: [
          {
            id: "paint-1",
            category: "image",
            protocol: "openai-images",
            url: "https://provider.test/images",
            model: "paint-1",
            displayName: "Paint One",
            enabled: true,
            apiKey: { set: false, masked: null },
          },
        ],
        defaults: {
          text: null,
          image: "paint-1",
          speech: null,
          music: null,
          video: null,
          asr: null,
        },
        preferences: {},
        secretStorage: "unset",
      } as unknown as ModelsView,
      protocols: {
        image: {
          "openai-images": {
            script: "image/openai-images/openai-images.lua",
            displayName: "OpenAI Images",
            urlExample: "https://provider.test/images",
            promptRewrite: {
              guide: "IMAGE CONTRACT",
              checks: {},
              version: 1,
            },
          },
        },
      },
    });
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-model-image-toggle"));
    fireEvent.click(screen.getByTestId("story-model-image-option-paint-1"));
    const text = vi.spyOn(generateApi, "text").mockResolvedValue({
      status: "succeeded",
      outputs: [],
      text: "A rewritten element.",
    } as GenerateResponse);

    fireEvent.change(screen.getByTestId("story-elements-draw-all-count"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("story-elements-draw-all-rewrite"));
    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));

    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    // Two pictures were asked for, and the place was rewritten once: every
    // copy of the set is drawn from the one answer.
    expect(text).toHaveBeenCalledTimes(1);
    expect(starts[0]?.items).toHaveLength(2);
    expect(
      starts[0]?.items.every((item) => item.prompt === "A rewritten element."),
    ).toBe(true);
  });

  it("settles the step on the words alone, and takes the reader to the boarding", () => {
    const moka = buildStoryMokaFile();
    // The third step unsettled, which is how it stands while the cast is
    // still being drawn.
    openAtElements({
      ...moka,
      stories: moka.stories!.map((held) => ({
        ...held,
        confirmedSteps: held.confirmedSteps.filter(
          (step) => step !== "elements",
        ),
      })),
    });

    // Two pictures are still to come — the prop has none of its own and 周 has
    // no four views — but a picture is not what the step owes: the press
    // settles it, and the board stands the missing drawings in with
    // placeholders until the reader comes back to draw them.
    fireEvent.click(screen.getByTestId("story-confirm-elements"));

    expect(screen.queryByTestId("story-confirm-gaps-elements")).toBeNull();
    expect(story().confirmedSteps).toContain("elements");
    // Settled, the reader is taken on to the boarding, and the press is one
    // step of the history like any other write.
    expect(useStoryStore.getState().step).toBe("storyboard");
    expect(useHistoryStore.getState().undoStack.length).toBeGreaterThan(0);
  });
});

describe("taking an element out", () => {
  it("asks first, then leaves the boards that named it with a gap", () => {
    openAtElements(buildStoryMokaFile());
    const act = story().chapters[0].acts[0];

    fireEvent.click(screen.getByTestId("story-element-remove-周"));
    const asked = screen.getByTestId("remove-element");
    expect(asked.textContent).toContain("周");
    fireEvent.click(screen.getByTestId("remove-element-confirm"));

    expect(element("周")).toBeUndefined();
    expect(useHistoryStore.getState().undoStack.at(-1)?.label).toBe(
      "Remove element",
    );
    expect(story().elements.map((each) => each.name)).toEqual([
      "林",
      "末班车车厢",
      "旧车票",
    ]);
    // The board still names the character; what is left is a gap and a word
    // about it rather than a prompt with a picture that is not there.
    expect(actCast(story(), act).missing).toEqual([ids.partner]);
  });
});

describe("an element the reader types in", () => {
  it("is added to the cast with no pictures of its own", () => {
    openAtElements(buildStoryMokaFile());
    fireEvent.click(screen.getByTestId("story-elements-add"));

    fireEvent.change(screen.getByTestId("add-element-kind"), {
      target: { value: "scene" },
    });
    fireEvent.change(screen.getByTestId("add-element-name"), {
      target: { value: "候车厅" },
    });
    fireEvent.change(screen.getByTestId("add-element-description"), {
      target: { value: "长椅上空无一人。" },
    });
    fireEvent.click(screen.getByTestId("add-element-confirm"));

    const added = element("候车厅");
    expect(added?.kind).toBe("scene");
    expect(added?.description).toBe("长椅上空无一人。");
    expect(added?.main.takes).toEqual([]);
    expect(screen.queryByTestId("add-element")).toBeNull();
  });
});

/** A cast of elements of one kind, none of them drawn, named by their place. */
function castOf(kind: "character" | "scene" | "prop", count: number) {
  const label =
    kind === "character" ? "角色" : kind === "scene" ? "场景" : "道具";
  return Array.from({ length: count }, (_, at) => ({
    id: `${kind}-${at}`,
    kind,
    name: `${label} ${at + 1}`,
    description: "一件东西。",
    chapterIds: [],
    main: { takes: [] },
    ...(kind === "character" ? { turnaround: { takes: [] } } : {}),
  }));
}

describe("a cast too long for one page", () => {
  it("shows a page's worth of cards and turns to the rest", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);

    expect(screen.getAllByTestId(/^story-element-prop-/)).toHaveLength(
      ELEMENTS_PAGE,
    );
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 20",
    );
    expect(screen.queryByTestId("story-element-prop-道具 10")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-next"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );
    expect(screen.getByTestId("story-element-prop-道具 10")).toBeTruthy();
    expect(screen.queryByTestId("story-element-prop-道具 1")).toBeNull();

    // The last page holds what is left rather than a page's worth, and the
    // arrow on that side says there is nowhere further to turn.
    fireEvent.click(screen.getByTestId("story-elements-next"));
    expect(screen.getAllByTestId(/^story-element-prop-/)).toHaveLength(2);
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 19–20 of 20",
    );
    expect(
      (screen.getByTestId("story-elements-next") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByTestId("story-elements-prev"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );
  });

  it("jumps to the page a reader types, within the pages there are", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);

    const jump = screen.getByTestId("story-elements-page") as HTMLInputElement;
    fireEvent.change(jump, { target: { value: "2" } });
    fireEvent.keyDown(jump, { key: "Enter" });
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );

    // The field is empty again for the next jump, and the strip says where the
    // reader stands.
    expect(jump.value).toBe("");
    expect(
      screen.getByTestId("story-elements-page-2").getAttribute("aria-current"),
    ).toBe("page");

    // A page past the end is read as the last one rather than as nothing.
    fireEvent.change(jump, { target: { value: "99" } });
    fireEvent.keyDown(jump, { key: "Enter" });
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 19–20 of 20",
    );
    expect(jump.value).toBe("");
  });

  it("turns to the page a reader picks by its number", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);

    // A cast of three pages lists all three, the one being read marked.
    expect(screen.getByTestId("story-elements-page-3")).toBeTruthy();
    expect(
      screen.getByTestId("story-elements-page-1").getAttribute("aria-current"),
    ).toBe("page");

    fireEvent.click(screen.getByTestId("story-elements-page-3"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 19–20 of 20",
    );
    expect(
      screen.getByTestId("story-elements-page-3").getAttribute("aria-current"),
    ).toBe("page");

    fireEvent.click(screen.getByTestId("story-elements-page-1"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 20",
    );
  });

  it("keeps a long cast to a strip of pages, with both ends always there", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 200);
    openAtElements(moka);

    // Twenty-three pages of nine: the ends stand in the strip while the pages
    // far from the one being read are left to the typed jump.
    expect(screen.getByTestId("story-elements-page-1")).toBeTruthy();
    expect(screen.getByTestId("story-elements-page-23")).toBeTruthy();
    expect(screen.queryByTestId("story-elements-page-12")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-page-23"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 199–200 of 200",
    );
    // The pages beside the one being read stand with the ends.
    fireEvent.click(screen.getByTestId("story-elements-page-22"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 190–198 of 200",
    );
  });

  it("keeps each kind on the page the reader left it on", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = [
      ...castOf("character", 10),
      ...castOf("prop", 10),
    ];
    openAtElements(moka);

    fireEvent.click(screen.getByTestId("story-elements-group-character"));
    fireEvent.click(screen.getByTestId("story-elements-next"));
    expect(screen.getByTestId("story-element-character-角色 10")).toBeTruthy();

    fireEvent.click(screen.getByTestId("story-elements-group-prop"));
    expect(screen.getByTestId("story-element-prop-道具 1")).toBeTruthy();
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 10",
    );

    // Back to the characters, back to where they were left — not to their top.
    fireEvent.click(screen.getByTestId("story-elements-group-character"));
    expect(screen.getByTestId("story-element-character-角色 10")).toBeTruthy();
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–10 of 10",
    );

    // The whole cast is a list of its own, standing where it stood.
    fireEvent.click(screen.getByTestId("story-elements-group-all"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 20",
    );
  });

  it("shows a page size a reader picks, in counts that fill whole rows", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);

    const size = screen.getByTestId(
      "story-elements-per-page",
    ) as HTMLSelectElement;
    const sizes = [...size.options].map((option) => Number(option.value));
    expect(sizes).toEqual([...ELEMENTS_PAGE_SIZES]);
    expect(sizes.every((count) => count % 3 === 0)).toBe(true);
    expect(size.value).toBe(String(ELEMENTS_PAGE));

    fireEvent.change(size, { target: { value: "12" } });
    expect(screen.getAllByTestId(/^story-element-prop-/)).toHaveLength(12);
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–12 of 20",
    );
  });

  it("shows no pager for a cast that fits on one page", () => {
    openAtElements(buildStoryMokaFile());
    expect(screen.queryByTestId("story-elements-paging")).toBeNull();
  });
});

describe("finding a card in the cast", () => {
  it("narrows the kind being looked at and turns back to its first page", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-elements-next"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );

    const field = screen.getByTestId("story-elements-search");
    fireEvent.change(field, { target: { value: "道具 1" } });
    // 道具 1 and 道具 10–19, read from the search's own first page.
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 11",
    );
    expect(screen.getByTestId("story-element-prop-道具 1")).toBeTruthy();
    expect(screen.queryByTestId("story-element-prop-道具 2")).toBeNull();

    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 1–9 of 20",
    );
  });

  it("opens the card a failed reading sent the reader to, at its voice form", async () => {
    openAtElements(buildStoryMokaFile());
    // The voice form every voice and recording is written in starts folded.
    expect(
      screen
        .getByTestId("story-element-advanced-林")
        .getAttribute("aria-expanded"),
    ).toBe("false");

    act(() => useStoryStore.getState().focusVoice(ids.hero));
    await waitFor(() =>
      expect(
        screen
          .getByTestId("story-element-advanced-林")
          .getAttribute("aria-expanded"),
      ).toBe("true"),
    );
    expect(screen.getByTestId("story-voice-林-model")).toBeTruthy();
  });

  it("searches the description too, within the kind on show", () => {
    const moka = buildStoryMokaFile();
    const waiting = {
      ...castOf("scene", 1)[0]!,
      name: "候车厅",
      description: "长椅上空无一人。",
    };
    moka.stories![0].elements = [
      ...castOf("character", 3),
      waiting,
      ...castOf("prop", 2),
    ];
    openAtElements(moka);

    const field = screen.getByTestId("story-elements-search");
    fireEvent.change(field, { target: { value: "长椅" } });
    expect(screen.getByTestId("story-element-scene-候车厅")).toBeTruthy();
    expect(screen.queryByTestId("story-element-character-角色 1")).toBeNull();

    // A kind with no match says so rather than standing empty.
    fireEvent.click(screen.getByTestId("story-elements-group-prop"));
    expect(screen.getByTestId("story-elements-search-empty").textContent).toBe(
      "No element matches “长椅”",
    );
    expect(screen.queryByTestId("story-element-prop-道具 1")).toBeNull();

    // Back among the scenes, the same words find the card again.
    fireEvent.click(screen.getByTestId("story-elements-group-scene"));
    expect(screen.getByTestId("story-element-scene-候车厅")).toBeTruthy();
  });

  it("narrows the pictures a reference may be taken from", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("character", 2);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-element-reference-pick-角色 1"));

    const dialog = screen.getByTestId("story-reference-picker");
    expect(
      within(dialog).getByTestId("story-reference-element-character-1"),
    ).toBeTruthy();
    expect(
      within(dialog).getByTestId(`story-reference-asset-${ids.frameArt}`),
    ).toBeTruthy();

    const field = within(dialog).getByTestId("story-reference-search");
    fireEvent.change(field, { target: { value: "frame" } });
    // The element list and its heading step out of the way with no match.
    expect(
      within(dialog).queryByTestId("story-reference-element-character-1"),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("heading", { name: "Elements" }),
    ).toBeNull();
    expect(
      within(dialog).getByTestId(`story-reference-asset-${ids.frameArt}`),
    ).toBeTruthy();

    fireEvent.change(field, { target: { value: "角色" } });
    expect(
      within(dialog).getByTestId("story-reference-element-character-1"),
    ).toBeTruthy();
    expect(
      within(dialog).queryByTestId(`story-reference-asset-${ids.frameArt}`),
    ).toBeNull();

    fireEvent.change(field, { target: { value: "不存在" } });
    expect(
      within(dialog).getByTestId("story-reference-no-match").textContent,
    ).toBe("No reference picture matches “不存在”");
  });
});

describe("arranging the elements", () => {
  it("turns to one unpaged list, and back to the page it was on", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 20);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-elements-next"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );

    fireEvent.click(screen.getByTestId("story-elements-reorder"));
    // The whole cast is one list while it is being arranged: no pages turn
    // under a drag, and no card's form is in the way.
    expect(screen.getAllByTestId(/^story-sort-prop-/)).toHaveLength(20);
    expect(screen.queryByTestId("story-elements-paging")).toBeNull();
    expect(screen.queryByTestId("story-element-prop-道具 1")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-reorder"));
    expect(screen.getByTestId("story-elements-shown").textContent).toBe(
      "Showing 10–18 of 20",
    );
  });

  it("moves a row with the arrows as one step of the history", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 3);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-elements-reorder"));
    const before = useHistoryStore.getState().undoStack.length;

    fireEvent.click(screen.getByTestId("story-sort-down-道具 1"));
    expect(story().elements.map((each) => each.name)).toEqual([
      "道具 2",
      "道具 1",
      "道具 3",
    ]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);
    expect(useHistoryStore.getState().undoStack.at(-1)?.label).toBe(
      "Reorder the elements",
    );

    act(() => {
      undo();
    });
    expect(story().elements.map((each) => each.name)).toEqual([
      "道具 1",
      "道具 2",
      "道具 3",
    ]);
  });

  it("drags a row before or after the middle of another", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 3);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-elements-reorder"));

    /**
     * A drag from one row onto another, dropped above or below its middle.
     *
     * The row's box is given a middle the test's zero clientY can fall on
     * either side of: jsdom draws every element at zero height.
     */
    const drag = (from: string, to: string, after: boolean) => {
      const dataTransfer = { effectAllowed: "", setData: vi.fn() };
      const target = screen.getByTestId(`story-sort-prop-${to}`);
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
        bottom: 10,
        height: 10,
        left: 0,
        right: 0,
        top: after ? -20 : 0,
        width: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
      fireEvent.dragStart(screen.getByTestId(`story-sort-prop-${from}`), {
        dataTransfer,
      });
      // jsdom has no DragEvent of its own, so the events that answer a drop
      // are sent as mouse events: React reads the pointer's height off them.
      act(() => {
        target.dispatchEvent(
          new MouseEvent("dragover", {
            bubbles: true,
            cancelable: true,
            clientY: 0,
          }),
        );
        target.dispatchEvent(
          new MouseEvent("drop", {
            bubbles: true,
            cancelable: true,
            clientY: 0,
          }),
        );
      });
    };

    // Above the middle is before it; below is after.
    drag("道具 3", "道具 1", false);
    expect(story().elements.map((each) => each.name)).toEqual([
      "道具 3",
      "道具 1",
      "道具 2",
    ]);

    drag("道具 3", "道具 2", true);
    expect(story().elements.map((each) => each.name)).toEqual([
      "道具 1",
      "道具 2",
      "道具 3",
    ]);
  });

  it("keeps the way out while a kind with nothing in it is looked at", () => {
    const moka = buildStoryMokaFile();
    moka.stories![0].elements = castOf("prop", 3);
    openAtElements(moka);
    fireEvent.click(screen.getByTestId("story-elements-reorder"));

    fireEvent.click(screen.getByTestId("story-elements-group-scene"));
    expect(screen.getByTestId("story-elements-order-empty")).toBeTruthy();
    // The way back is still there, though this kind has no rows to arrange.
    expect(screen.getByTestId("story-elements-reorder").textContent).toBe(
      "Done",
    );
    fireEvent.click(screen.getByTestId("story-elements-reorder"));
    expect(screen.queryByTestId("story-elements-order")).toBeNull();
    expect(screen.queryByTestId("story-elements-order-empty")).toBeNull();
  });

  it("keeps the other kinds' places when one kind is arranged", () => {
    const moka = buildStoryMokaFile();
    const characters = castOf("character", 2);
    const props = castOf("prop", 2);
    moka.stories![0].elements = [
      characters[0]!,
      props[0]!,
      characters[1]!,
      props[1]!,
    ];
    openAtElements(moka);

    fireEvent.click(screen.getByTestId("story-elements-group-character"));
    fireEvent.click(screen.getByTestId("story-elements-reorder"));
    expect(screen.getAllByTestId(/^story-sort-character-/)).toHaveLength(2);
    fireEvent.click(screen.getByTestId("story-sort-up-角色 2"));

    // The characters trade places with each other; the props keep theirs.
    expect(story().elements.map((each) => each.name)).toEqual([
      "角色 2",
      "道具 1",
      "角色 1",
      "道具 2",
    ]);
  });
});

describe("the voice of a character", () => {
  /** The speech model a deployment that reads lines aloud keeps. */
  const reader = {
    id: "reader-1",
    category: "speech" as const,
    protocol: "openaiSpeech",
    url: "https://api.example.com/v1/audio/speech",
    model: "tts-1",
    displayName: "Reader One",
    enabled: true,
    apiKey: { set: true, masked: "sk-…abcd" },
  };

  beforeEach(() => {
    useModelStore.setState({
      view: {
        version: 1,
        revision: 3,
        models: [reader],
        defaults: {
          text: null,
          image: null,
          speech: "reader-1",
          music: null,
          video: null,
          asr: null,
        },
        preferences: {
          systemPrompt: "",
          reasoningEffort: "auto",
          image: { size: "1:1", quality: "auto", background: "auto", count: 1 },
          video: {
            seconds: 6,
            resolution: "720",
            generateAudio: true,
            watermark: false,
            mode: "auto",
            ratio: "",
          },
          speech: {
            voice: "alloy",
            format: "mp3",
            speed: 1,
            instructions: "",
            sampleRate: 22050,
            volume: 50,
            rate: 1,
            pitch: 1,
          },
          music: { format: "mp3", watermark: false },
          story: { splitChars: 12_000 },
        },
        secretStorage: "unset",
      },
    });
  });

  it("writes the tone a reader types as one step of the history", async () => {
    openAtElements(buildStoryMokaFile());
    const before = useHistoryStore.getState().undoStack.length;
    openVoice("林");
    const tone = screen.getByTestId("story-voice-林-tone") as HTMLInputElement;
    fireEvent.change(tone, { target: { value: "longxiaochun" } });
    fireEvent.blur(tone);
    await waitFor(() => {
      expect(element("林")?.voice?.voice).toBe("longxiaochun");
    });
    expect(useHistoryStore.getState().undoStack).toHaveLength(before + 1);
    expect(tone.value).toBe("longxiaochun");

    act(() => {
      undo();
    });
    expect(element("林")?.voice).toBeUndefined();
  });

  it("takes the voice off the element when the last thing said of it is cleared", async () => {
    openAtElements(buildStoryMokaFile());
    openVoice("林");
    const tone = screen.getByTestId("story-voice-林-tone") as HTMLInputElement;
    fireEvent.change(tone, { target: { value: "longxiaochun" } });
    fireEvent.blur(tone);
    await waitFor(() => {
      expect(element("林")?.voice).toBeDefined();
    });

    fireEvent.change(tone, { target: { value: "" } });
    fireEvent.blur(tone);
    // Not a voice holding an empty tone: no voice at all, which is the answer
    // the next layer of the chain takes over from.
    await waitFor(() => {
      expect(element("林")?.voice).toBeUndefined();
    });
  });

  it("lets the room's own voice model be picked for a character", async () => {
    openAtElements(buildStoryMokaFile());
    openVoice("林");
    const picker = within(screen.getByTestId("story-voice-林-model")).getByRole(
      "combobox",
    );
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "The narrator, this machine, or the deployment's default",
      "Reader One",
    ]);

    fireEvent.change(picker, { target: { value: "reader-1" } });
    await waitFor(() => {
      expect(element("林")?.voice?.model).toBe("reader-1");
    });
  });

  it("counts the lines of a character, and how much of the cast has a voice", async () => {
    openAtElements(buildStoryMokaFile());
    openVoice("林");
    openVoice("周");
    expect(screen.getByTestId("story-voice-林-lines").textContent).toBe(
      "Lines this character says in the story: 1",
    );
    expect(screen.getByTestId("story-voice-周-lines").textContent).toBe(
      "No lines yet",
    );
    expect(screen.getByTestId("story-voice-summary").textContent).toBe(
      "0/2 characters have a voice",
    );
    expect(screen.getByTestId("story-voice-林-state").textContent).toBe(
      "No voice yet",
    );

    const tone = screen.getByTestId("story-voice-林-tone") as HTMLInputElement;
    fireEvent.change(tone, { target: { value: "longxiaochun" } });
    fireEvent.blur(tone);
    await waitFor(() => {
      expect(screen.getByTestId("story-voice-summary").textContent).toBe(
        "1/2 characters have a voice",
      );
    });
    expect(screen.getByTestId("story-voice-林-state").textContent).toBe(
      "Voice set",
    );
  });

  it("speaks only for the characters, and writes the voice of a reader's own", async () => {
    openAtElements(buildStoryMokaFile());
    // A place and a thing are drawn, not read aloud, so they have no voice.
    expect(screen.queryByTestId("story-voice-末班车车厢")).toBeNull();
    expect(screen.queryByTestId("story-voice-旧车票")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-add"));
    fireEvent.change(screen.getByTestId("add-element-kind"), {
      target: { value: "character" },
    });
    fireEvent.change(screen.getByTestId("add-element-name"), {
      target: { value: "旅人" },
    });
    fireEvent.change(screen.getByTestId("add-element-description"), {
      target: { value: "背着旧包。" },
    });
    fireEvent.click(screen.getByTestId("add-element-confirm"));

    openVoice("旅人");
    const tone = (await screen.findByTestId(
      "story-voice-旅人-tone",
    )) as HTMLInputElement;
    expect(screen.getByTestId("story-voice-旅人-state").textContent).toBe(
      "No voice yet",
    );
    fireEvent.change(tone, { target: { value: "longxiaochun" } });
    fireEvent.blur(tone);
    await waitFor(() => {
      expect(element("旅人")?.voice?.voice).toBe("longxiaochun");
    });
  });

  it("states the narrator's voice on a strip of its own", async () => {
    openAtElements(buildStoryMokaFile());
    const tone = screen.getByTestId(
      "story-voice-narrator-tone",
    ) as HTMLInputElement;
    fireEvent.change(tone, { target: { value: "旁白的音色" } });
    fireEvent.blur(tone);
    await waitFor(() => {
      expect(story().narrator?.voice).toBe("旁白的音色");
    });

    act(() => {
      undo();
    });
    expect(story().narrator).toBeUndefined();
  });

  it("plays the reference recording the row resolves to, asking for no read", () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    const moka = buildStoryMokaFile();
    // A recording the hero's voice copies from: the play press hears that file
    // as it stands rather than asking a model to read a line.
    moka.resources.voice.push({
      id: "asset-hero-voice",
      name: "lin.wav",
      path: "assets/voice/lin-00000000.wav",
      mime: "audio/wav",
      bytes: 10,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });
    moka.stories![0]!.elements[0] = {
      ...moka.stories![0]!.elements[0]!,
      voice: { model: "", voice: "", referenceAssetId: "asset-hero-voice" },
    };
    openAtElements(moka);
    openVoice("林");

    const button = screen.getByTestId(
      "story-voice-林-play",
    ) as HTMLButtonElement;
    expect(button.textContent).toBe("Play");
    expect(button.disabled).toBe(false);
    fireEvent.click(button);

    const player = screen.getByTestId(
      "story-voice-林-play-player",
    ) as HTMLAudioElement;
    expect(player.getAttribute("src")).toBe(
      `/api/v1/projects/current/assets/asset-hero-voice?project=${goldenNodeIds().project}`,
    );
    expect(play).toHaveBeenCalledTimes(1);
    // The recording is heard in place; nothing is generated or filed.
    expect(story().elements[0]?.voice?.referenceAssetId).toBe(
      "asset-hero-voice",
    );
    expect(deleted).toEqual([]);
  });

  it("will not play a voice with no reference recording", () => {
    openAtElements(buildStoryMokaFile());
    openVoice("林");

    const button = screen.getByTestId(
      "story-voice-林-play",
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).toBe(
      "No reference recording to play yet",
    );
    expect(screen.queryByTestId("story-voice-林-play-player")).toBeNull();
  });

  it("says so when the card names a model this machine no longer has", () => {
    const moka = buildStoryMokaFile();
    // A voice written while the model still stood, on a machine that has since
    // lost it: the setting is still in force, so the card says so rather than
    // quietly forgetting it.
    moka.stories![0]!.elements[0] = {
      ...moka.stories![0]!.elements[0]!,
      voice: { model: "reader-gone", voice: "longxiaochun" },
    };
    openAtElements(moka);
    openVoice("林");

    const picker = within(screen.getByTestId("story-voice-林-model")).getByRole(
      "combobox",
    );
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toContain("reader-gone (unavailable)");

    expect(screen.getByTestId("story-voice-林-state").textContent).toBe(
      "This machine does not have that model",
    );
  });
});

describe("the bulk asks of a group", () => {
  it("offers four views only while characters are among the cards shown", () => {
    openAtElements(buildStoryMokaFile());

    fireEvent.click(screen.getByTestId("story-elements-group-scene"));
    expect(screen.queryByTestId("story-elements-views-all")).toBeNull();
    fireEvent.click(screen.getByTestId("story-elements-group-prop"));
    expect(screen.queryByTestId("story-elements-views-all")).toBeNull();

    fireEvent.click(screen.getByTestId("story-elements-group-character"));
    expect(screen.getByTestId("story-elements-views-all").textContent).toBe(
      "Four views for every character (1)",
    );
    fireEvent.click(screen.getByTestId("story-elements-group-all"));
    expect(screen.getByTestId("story-elements-views-all").textContent).toBe(
      "Four views for every character (1)",
    );
  });

  it("counts and draws only the group being looked at", async () => {
    const moka = buildStoryMokaFile();
    // The place has lost its picture, so its group and the whole cast each
    // have something missing to count.
    moka.stories![0]!.elements.find(
      (held) => held.name === "末班车车厢",
    )!.main = { takes: [] };
    openAtElements(moka);

    fireEvent.click(screen.getByTestId("story-elements-group-scene"));
    expect(screen.getByTestId("story-elements-draw-all").textContent).toBe(
      "Draw every missing picture (1)",
    );

    fireEvent.click(screen.getByTestId("story-elements-group-all"));
    expect(screen.getByTestId("story-elements-draw-all").textContent).toBe(
      "Draw every missing picture (2)",
    );

    fireEvent.click(screen.getByTestId("story-elements-group-scene"));
    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0]?.items.map((item) => item.target)).toEqual([
      { kind: "elementArt", elementId: ids.scene, view: "main" },
    ]);
  });
});

describe("a cast too big for one batch", () => {
  it("asks the drawings in waves the server takes, every place once", async () => {
    const moka = buildStoryMokaFile();
    // Forty-five places short of a drawing: past the pieces one batch carries.
    moka.stories![0]!.elements = Array.from({ length: 45 }, (_, at) =>
      createElement("prop", `道具${at + 1}`, `第 ${at + 1} 件道具。`),
    );
    openAtElements(moka);

    fireEvent.click(screen.getByTestId("story-elements-draw-all"));
    fireEvent.click(screen.getByTestId("story-bulk-draw-confirm"));

    await waitFor(() => expect(starts).toHaveLength(2), { timeout: 10_000 });
    expect(starts.map((held) => held.items.length)).toEqual([40, 5]);
    // Every place is asked for once, across the two asks.
    const asked = starts.flatMap((held) =>
      held.items.map((item) => JSON.stringify(item.target)),
    );
    expect(new Set(asked).size).toBe(45);
  }, 15_000);
});
