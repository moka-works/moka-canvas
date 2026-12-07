// @vitest-environment jsdom
import { resetUiPrefs } from "../../../shared/prefs/prefsData";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";

import type { StoryJobRecord } from "../../../api/story";
import { MAX_ELEMENTS_PER_STORY } from "../../../shared/domain/constants";
import { buildStoryMokaFile, storyIds } from "../../../shared/domain/fixtures";
import { useAppStore } from "../../editor/stores/appStore";
import { useHistoryStore } from "../../editor/stores/historyStore";
import { useProjectStore } from "../../editor/stores/projectStore";
import { useModelStore } from "../../settings/modelStore";
import {
  failureKey,
  jobProgress,
  redoGeneratedChapter,
  retryFailed,
  spreadWaves,
  stepFailure,
  stepFailureDetail,
  targetRunning,
  useStoryJobStore,
  watchedStepFailure,
} from "./storyJobStore";
import { useStoryBatch } from "./storyBatch";
import { useStoryModels } from "./storyModels";
import { useStoryStore } from "./storyStore";

const ids = storyIds();

interface Call {
  url: string;
  method: string;
  body?: string;
}

let calls: Call[] = [];

/**
 * A local process that answers about batches: whatever the test handed over,
 * by url. The project itself is always answered, since reading a batch's
 * answers in begins by reading the project again.
 */
function serving(answers: Record<string, unknown>) {
  const routes: Record<string, unknown> = {
    "/api/v1/projects/current": {
      root: "/tmp/moka-story-jobs-test",
      moka: buildStoryMokaFile(),
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    },
    ...answers,
  };
  /** What the server last said about each batch, so a record is answered for
   * as it stands rather than as some earlier answer left it. */
  const said = new Map<string, unknown>();
  const respond = (payload: unknown, status = 200) => {
    for (const job of Array.isArray(payload) ? payload : [payload]) {
      const held = job as Partial<StoryJobRecord> | undefined;
      if (typeof held?.id === "string") said.set(held.id, held);
    }
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      // A batch's answer being written down as read is answered with the
      // record as it stands, carrying the room's own note — which is the
      // whole of what the server does with it.
      const readIn = /\/story\/jobs\/([^/?]+)\/read$/.exec(url);
      if (readIn !== null) {
        const found = said.get(readIn[1]);
        return found === undefined
          ? respond({ code: "NOT_FOUND", message: "no" }, 404)
          : respond({ ...found, readAt: "2026-01-02T00:00:00Z" });
      }
      // The longest match wins: a cancel is not the list it hangs under.
      const key = Object.keys(routes)
        .filter((each) => url.startsWith(each))
        .sort((a, b) => b.length - a.length)[0];
      const payload = key === undefined ? undefined : routes[key];
      if (payload === undefined) {
        return respond({ code: "NOT_FOUND", message: "no" }, 404);
      }
      return respond(payload);
    }),
  );
}

function job(overrides: Partial<StoryJobRecord> = {}): StoryJobRecord {
  return {
    id: "job-1",
    projectId: "project-1",
    storyId: ids.story,
    kind: "keyframeArt",
    status: "running",
    model: "a-painter",
    items: [
      {
        id: `keyframe:${ids.chapterFirst}:${ids.act}:${ids.frameSecond}`,
        target: {
          kind: "keyframeArt",
          chapterId: ids.chapterFirst,
          actId: ids.act,
          keyframeId: ids.frameSecond,
        },
        capability: "image",
        prompt: "雨中的站台",
        inputs: [],
        params: {},
        status: "running",
      },
    ],
    cancelRequested: false,
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

/** The same record with its one piece answered and filed. */
function answered(assetId = "asset-answered"): StoryJobRecord {
  const held = job({ status: "succeeded" });
  return {
    ...held,
    items: [{ ...held.items[0], status: "succeeded", assetIds: [assetId] }],
  };
}

function open(): void {
  useProjectStore.getState().hydrate({
    moka: buildStoryMokaFile(),
    root: "/tmp/moka-story-jobs-test",
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

beforeEach(() => {
  calls = [];
  vi.useFakeTimers();
  resetUiPrefs();
  useStoryModels.setState({ choices: {} });
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
  useStoryJobStore.getState().reset();
  useStoryBatch.setState({ parallel: 3 });
  open();
});

afterEach(() => {
  useStoryJobStore.getState().reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("starting a batch", () => {
  it("saves what is waiting before it asks for anything", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    // A change still in this window when the batch is asked for: the server
    // answers from the document it holds, so it has to hold this first.
    await act(async () => {
      useProjectStore
        .getState()
        .applyLocal([
          { type: "renameStory", storyId: ids.story, name: "夜车" },
        ]);
    });

    const started = await useStoryJobStore
      .getState()
      .start(ids.story, "outline", []);

    expect(started?.id).toBe("job-1");
    expect(useProjectStore.getState().pending).toEqual([]);
    const saved = calls.findIndex((call) =>
      call.url.endsWith("/projects/current/commands"),
    );
    const asked = calls.findIndex(
      (call) => call.method === "POST" && call.url.endsWith("/story/jobs"),
    );
    expect(saved).toBeGreaterThanOrEqual(0);
    expect(saved).toBeLessThan(asked);
  });

  it("asks with the count the room is set to run at once", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    useStoryBatch.setState({ parallel: 4 });

    await useStoryJobStore.getState().start(ids.story, "keyframeArt", []);

    const asked = calls.find(
      (call) => call.method === "POST" && call.url.endsWith("/story/jobs"),
    );
    expect(JSON.parse(asked?.body ?? "{}").parallel).toBe(4);
  });

  it("asks for nothing while the document it would be asked against is unsaved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/projects/current/commands")) {
          return Promise.resolve(
            new Response(JSON.stringify({ code: "INTERNAL", message: "no" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );
    await act(async () => {
      useProjectStore
        .getState()
        .applyLocal([
          { type: "renameStory", storyId: ids.story, name: "夜车" },
        ]);
    });

    const started = await useStoryJobStore
      .getState()
      .start(ids.story, "outline", []);

    expect(started).toBeNull();
    // Why the save would not land, rather than only that one is on its way:
    // "no" is what the store was told, and waiting would not change it.
    const said = useAppStore.getState().toasts.at(-1);
    expect(said?.message).toContain("no");
    expect(said?.detail).toContain("still being saved");
  });

  it("puts the record at the head of the list and starts asking about it", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });

    const started = await useStoryJobStore
      .getState()
      .start(ids.story, "keyframeArt", []);

    expect(started?.id).toBe("job-1");
    expect(useStoryJobStore.getState().jobs.map((held) => held.id)).toEqual([
      "job-1",
    ]);
    expect(useStoryJobStore.getState().storyId).toBe(ids.story);
    // It is running, so the room keeps looking.
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1600);
    expect(calls.some((call) => call.method === "GET")).toBe(true);
  });

  it("does not ask for a place that is already on its way", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    const drafts = [
      {
        id: `keyframe:${ids.chapterFirst}:${ids.act}:${ids.frameSecond}`,
        target: {
          kind: "keyframeArt" as const,
          chapterId: ids.chapterFirst,
          actId: ids.act,
          keyframeId: ids.frameSecond,
        },
        capability: "image" as const,
        prompt: "雨中的站台",
      },
    ];

    // Two clicks in one breath, before the first batch is on the record: the
    // second is not a second ask for the same picture.
    const first = useStoryJobStore
      .getState()
      .start(ids.story, "keyframeArt", drafts);
    const second = useStoryJobStore
      .getState()
      .start(ids.story, "keyframeArt", drafts);
    const [asked, refused] = await Promise.all([first, second]);

    expect(asked?.id).toBe("job-1");
    expect(refused).toBeNull();
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.url.endsWith("/story/jobs"),
      ),
    ).toHaveLength(1);

    // The place is askable again once the first ask is over, and a place
    // beside it was never held back by the one on its way.
    await useStoryJobStore.getState().start(ids.story, "keyframeArt", drafts);
    await useStoryJobStore.getState().start(ids.story, "keyframeArt", [
      {
        ...drafts[0],
        id: "keyframe-elsewhere",
        target: { ...drafts[0].target, keyframeId: "frame-elsewhere" },
      },
    ]);
    expect(
      calls.filter(
        (call) => call.method === "POST" && call.url.endsWith("/story/jobs"),
      ),
    ).toHaveLength(3);
  });

  it("keeps the reason when a batch cannot be started", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "STORY_JOB_BUSY",
              message: "This story already has a job in progress",
              status: 409,
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      ),
    );

    const started = await useStoryJobStore
      .getState()
      .start(ids.story, "keyframeArt", []);

    expect(started).toBeNull();
    expect(useStoryJobStore.getState().error).toContain("already has a job");
    expect(useStoryJobStore.getState().jobs).toEqual([]);
  });

  it("keeps the reasons a refused ask listed, under its one line", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "VALIDATION_FAILED",
              message: "The requested story job is not valid",
              status: 422,
              details: {
                issues: [
                  {
                    code: "STORY_JOB_ITEM_LIMIT",
                    message: "A job asks for between 1 and 40 pieces",
                  },
                  {
                    code: "ASSET_MISSING",
                    message: "Item 2 points at the missing asset asset-gone",
                  },
                ],
              },
            }),
            { status: 422, headers: { "Content-Type": "application/json" } },
          ),
        ),
      ),
    );

    await useStoryJobStore.getState().start(ids.story, "elementArt", []);

    const last = useAppStore.getState().toasts.at(-1);
    expect(last?.kind).toBe("error");
    expect(last?.message).toBe("The requested story job is not valid");
    expect(last?.detail).toContain(
      "STORY_JOB_ITEM_LIMIT: A job asks for between 1 and 40 pieces",
    );
    expect(last?.detail).toContain(
      "ASSET_MISSING: Item 2 points at the missing asset asset-gone",
    );
  });

  it("sends a reader with no model for this work to the settings", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "PROVIDER_NOT_CONFIGURED",
              message: "No image model is configured",
              status: 422,
            }),
            { status: 422, headers: { "Content-Type": "application/json" } },
          ),
        ),
      ),
    );

    await useStoryJobStore.getState().start(ids.story, "keyframeArt", []);

    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.choice?.label).toContain("settings");
    expect(useStoryJobStore.getState().error).toBeNull();
  });
});

describe("a batch coming back", () => {
  /** Two shots of one act, filmed as one batch. */
  function filming(): StoryJobRecord {
    const held = job({ kind: "keyframeVideo" });
    return {
      ...held,
      items: [ids.frameFirst, ids.frameSecond].map((keyframeId) => ({
        ...held.items[0],
        id: `keyframeVideo:${ids.chapterFirst}:${ids.act}:${keyframeId}`,
        target: {
          kind: "keyframeVideo" as const,
          chapterId: ids.chapterFirst,
          actId: ids.act,
          keyframeId,
        },
        capability: "video" as const,
      })),
    };
  }

  /** That batch as it stands: a piece answered here and there. */
  function filmed(
    held: StoryJobRecord,
    answers: Array<{ at: number; assetId?: string; failed?: string }>,
    status: StoryJobRecord["status"] = "running",
  ): StoryJobRecord {
    return {
      ...held,
      status,
      items: held.items.map((item, index) => {
        const answer = answers.find((each) => each.at === index);
        if (answer === undefined) return item;
        if (answer.failed !== undefined) {
          return { ...item, status: "failed" as const, error: answer.failed };
        }
        return {
          ...item,
          status: "succeeded" as const,
          assetIds: [answer.assetId ?? "asset-clip"],
        };
      }),
    };
  }

  it("writes each answer in as it lands rather than at the end of the batch", async () => {
    const held = filming();
    serving({
      "/api/v1/projects/current/story/jobs": [
        filmed(held, [{ at: 0, assetId: "asset-clip-1" }]),
      ],
    });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    // The clip that came home is written into its place while the batch is
    // still filming, and nothing is said yet about the batch being over.
    expect(apply).toHaveBeenCalledTimes(1);
    const asked = apply.mock.calls[0]?.[0] ?? [];
    expect(asked[0]).toMatchObject({
      type: "setStorySlot",
      target: { kind: "keyframeVideo", keyframeId: ids.frameFirst },
    });
    expect(JSON.stringify(asked[0])).toContain("asset-clip-1");
    expect(useAppStore.getState().toasts).toEqual([]);

    // The other lands and the batch ends: the answer of this look is written in
    // as well, and the count of the whole batch is said once.
    serving({
      "/api/v1/projects/current/story/jobs": [
        filmed(
          held,
          [
            { at: 0, assetId: "asset-clip-1" },
            { at: 1, assetId: "asset-clip-2" },
          ],
          "succeeded",
        ),
      ],
    });
    await useStoryJobStore.getState().load(ids.story);

    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1]?.[0]?.[0]).toMatchObject({
      target: { kind: "keyframeVideo", keyframeId: ids.frameSecond },
    });
    const toasts = useAppStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe("success");
    expect(toasts[0]?.message).toContain("2 answers");

    // A look at a batch that has already been read in says nothing twice.
    await useStoryJobStore.getState().load(ids.story);
    expect(useAppStore.getState().toasts).toHaveLength(1);
    // And both landings are one step of the story's history: what is undone is
    // the batch, not each picture.
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    apply.mockRestore();
  });

  it("says which model has no key, and where that is fixed", async () => {
    const held = filming();
    const short = filmed(
      held,
      [
        { at: 0, failed: "model gpt-4o-mini has no stored API key" },
        { at: 1, assetId: "asset-clip-2" },
      ],
      "failed",
    );
    serving({
      "/api/v1/projects/current/story/jobs": [
        {
          ...short,
          items: short.items.map((item, index) =>
            index === 0
              ? {
                  ...item,
                  errorCode: "PROVIDER_KEY_MISSING",
                  errorDetails: { model: "gpt-4o-mini" },
                }
              : item,
          ),
        },
      ],
    });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    const said = useAppStore.getState().toasts.at(-1);
    expect(said?.kind).toBe("error");
    // The reason, not only the count: what the reader could not see for
    // themselves is the whole point of saying anything at all.
    expect(said?.message).toBe(
      "1 of 2 pieces did not come back: model gpt-4o-mini has no stored API key",
    );
    // Asking the same thing again of a model that holds no key would be
    // answered the same way, so the toast offers the place that fixes it —
    // opened on the page that holds the model the pieces were asked of.
    expect(said?.choice?.label).toBe("Open settings");
    const open = vi.spyOn(useModelStore.getState(), "openSettings");
    said?.choice?.go();
    expect(open).toHaveBeenCalledWith("video");
    open.mockRestore();
    apply.mockRestore();
  });

  it("answers a voiceless batch where the voices live rather than in the settings", async () => {
    const held = job({ kind: "voice", model: "a-speaker", status: "failed" });
    const spoken: StoryJobRecord = {
      ...held,
      items: [
        {
          ...held.items[0],
          id: `voice:${ids.chapterFirst}:${ids.act}`,
          target: {
            kind: "voice",
            chapterId: ids.chapterFirst,
            actId: ids.act,
          },
          capability: "speech",
          status: "failed",
          error:
            "the model a-speaker has no voice set, and its speech converter needs one",
          errorCode: "MODEL_VOICE_REQUIRED",
          errorDetails: { model: "a-speaker" },
        },
      ],
    };
    serving({ "/api/v1/projects/current/story/jobs": [spoken] });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    const said = useAppStore.getState().toasts.at(-1);
    expect(said?.kind).toBe("error");
    // The characters' own voices are the repair, so the line says where they
    // are written and the press lands on the card of the character whose line
    // fell short — with the form those fields live in opened for them. The
    // settings page offers only the machine default, which is the last link of
    // the chain rather than the one a cast is given.
    expect(said?.message).toContain("Some characters have no voice yet");
    expect(said?.message).toContain("Elements");
    expect(said?.choice?.label).toBe("Set the voices");
    const voice = vi.spyOn(useStoryStore.getState(), "focusVoice");
    said?.choice?.go();
    expect(voice).toHaveBeenCalledWith(ids.hero);
    voice.mockRestore();
    apply.mockRestore();
  });

  it("answers a batch waiting on a recording where the recordings are picked", async () => {
    const held = job({ kind: "voice", model: "a-cloner", status: "failed" });
    const spoken: StoryJobRecord = {
      ...held,
      items: [
        {
          ...held.items[0],
          id: `voice:${ids.chapterFirst}:${ids.act}`,
          target: {
            kind: "voice",
            chapterId: ids.chapterFirst,
            actId: ids.act,
          },
          capability: "speech",
          status: "failed",
          error: "the model a-cloner reads only a voice it hears",
          errorCode: "MODEL_REFERENCE_AUDIO_REQUIRED",
          errorDetails: { model: "a-cloner" },
        },
      ],
    };
    serving({ "/api/v1/projects/current/story/jobs": [spoken] });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    const said = useAppStore.getState().toasts.at(-1);
    expect(said?.kind).toBe("error");
    // The recordings are picked on the character cards, so the line says
    // where they are and the press lands on the speaker's card with the form
    // opened — not on the settings, which hold no recording at all.
    expect(said?.message).toContain("still need a reference recording");
    expect(said?.message).toContain("Elements");
    expect(said?.choice?.label).toBe("Pick the recordings");
    const voice = vi.spyOn(useStoryStore.getState(), "focusVoice");
    said?.choice?.go();
    expect(voice).toHaveBeenCalledWith(ids.hero);
    voice.mockRestore();
    apply.mockRestore();
  });

  it("lays the reasons out under the line when pieces fell to different ones", async () => {
    const held = filming();
    serving({
      "/api/v1/projects/current/story/jobs": [
        filmed(
          held,
          [
            { at: 0, failed: "the provider is busy" },
            { at: 1, failed: "the prompt resolved to nothing" },
          ],
          "failed",
        ),
      ],
    });

    await useStoryJobStore.getState().load(ids.story);

    const said = useAppStore.getState().toasts.at(-1);
    expect(said?.message).toBe(
      "2 of 2 pieces did not come back: the provider is busy",
    );
    // Everything the batch had to say, kept under the line rather than cut.
    expect(said?.detail).toBe(
      "the provider is busy\nthe prompt resolved to nothing",
    );
  });

  it("tells what did not come back once the batch is over, failed and applied together", async () => {
    const held = filming();
    // One shot came home, the other was refused, and the batch is over.
    serving({
      "/api/v1/projects/current/story/jobs": [
        filmed(
          held,
          [
            { at: 0, assetId: "asset-clip-1" },
            { at: 1, failed: "the provider refused it" },
          ],
          "failed",
        ),
      ],
    });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    const messages = useAppStore
      .getState()
      .toasts.map((toast) => `${toast.kind}: ${toast.message}`);
    expect(messages).toEqual([
      "success: 1 answers were written into the story",
      "error: 1 of 2 pieces did not come back: the provider refused it",
    ]);
    expect(useAppStore.getState().toasts.at(-1)?.choice?.label).toContain(
      "Ask again",
    );

    // Nothing new to read and nothing new to say, whatever the look after.
    await useStoryJobStore.getState().load(ids.story);
    expect(useAppStore.getState().toasts).toHaveLength(2);
    expect(apply).toHaveBeenCalledTimes(1);
    apply.mockRestore();
  });

  it("lands an answer when another parallel answer moves the asset revision", async () => {
    let stored = buildStoryMokaFile();
    const record = answered();
    let saves = 0;
    const json = (payload: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(payload), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/projects/current/commands")) {
          saves += 1;
          if (saves === 1) {
            const moved = structuredClone(stored);
            moved.metadata.revision += 1;
            moved.resources.images.push({
              ...moved.resources.images[0],
              id: "asset-from-the-other-answer",
              name: "other.png",
            });
            stored = moved;
            return json(
              {
                code: "REVISION_CONFLICT",
                message: "Another answer registered an asset first",
                status: 409,
              },
              409,
            );
          }
          expect(JSON.parse(String(init?.body)).expectedRevision).toBe(
            stored.metadata.revision,
          );
          return json({
            revision: stored.metadata.revision + 1,
            updatedAt: "2026-01-02T00:00:02Z",
          });
        }
        if (url.endsWith("/story/jobs/job-1/read")) {
          return json({ ...record, readAt: "2026-01-02T00:00:03Z" });
        }
        if (url.endsWith("/story/jobs/job-1")) return json(record);
        if (url.endsWith("/projects/current")) {
          return json({
            root: "/tmp/moka-story-jobs-test",
            moka: stored,
            selfCheck: { ok: true, issues: [] },
            selfCheckVerified: true,
          });
        }
        return json({ code: "NOT_FOUND", message: url }, 404);
      }),
    );

    await useStoryJobStore.getState().adopt("job-1");

    const state = useProjectStore.getState();
    const story = state.moka?.stories?.find((held) => held.id === ids.story);
    const frame = story?.chapters
      .find((held) => held.id === ids.chapterFirst)
      ?.acts.find((held) => held.id === ids.act)
      ?.keyframes.find((held) => held.id === ids.frameSecond);
    expect(saves).toBe(2);
    expect(state.saveStatus).toBe("saved");
    expect(state.pending).toEqual([]);
    expect(
      frame?.art.takes.some((take) => take.assetIds.includes("asset-answered")),
    ).toBe(true);
    expect(
      state.moka?.resources.images.some(
        (entry) => entry.id === "asset-from-the-other-answer",
      ),
    ).toBe(true);
  });

  it("reads the project again before writing the answers in", async () => {
    const order: string[] = [];
    const project = useProjectStore.getState();
    const reload = vi
      .spyOn(useProjectStore.getState(), "reload")
      .mockImplementation(async () => {
        order.push("reload");
        return true;
      });
    const apply = vi
      .spyOn(useProjectStore.getState(), "applyLocal")
      .mockImplementation(() => {
        order.push("apply");
        return [];
      });

    serving({ "/api/v1/projects/current/story/jobs": [job()] });
    await useStoryJobStore.getState().load(ids.story);

    serving({
      "/api/v1/projects/current/story/jobs/job-1": answered(),
    });
    await useStoryJobStore.getState().adopt("job-1");

    // The order matters: the assets the batch filed only exist for this client
    // after the project has been read again.
    expect(order).toEqual(["reload", "apply"]);
    expect(project.moka).not.toBeNull();
    reload.mockRestore();
    apply.mockRestore();
  });

  it("writes a written answer in without reading the project back", async () => {
    const reload = vi.spyOn(useProjectStore.getState(), "reload");
    const apply = vi
      .spyOn(useProjectStore.getState(), "applyLocal")
      .mockReturnValue([]);
    const held = job({ kind: "elements", status: "succeeded" });
    const written: StoryJobRecord = {
      ...held,
      items: [
        {
          id: "elements:1",
          target: { kind: "elements" },
          capability: "text",
          prompt: "the chapters",
          inputs: [],
          params: {},
          status: "succeeded",
          text: JSON.stringify({
            characters: [
              { name: "林", description: "灰呢大衣。", chapters: [1] },
            ],
          }),
        },
      ],
    };
    serving({ "/api/v1/projects/current/story/jobs/job-1": written });

    await useStoryJobStore.getState().adopt("job-1");

    // Words name no new file and moved nothing on the server: they are written
    // onto the document the reader holds rather than one read back whole.
    expect(reload).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    reload.mockRestore();
    apply.mockRestore();
  });

  it("does not read an answer in twice", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [answered()] });
    const reload = vi.spyOn(useProjectStore.getState(), "reload");
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);
    const afterFirst = reload.mock.calls.length;
    await useStoryJobStore.getState().load(ids.story);

    expect(afterFirst).toBe(1);
    expect(reload.mock.calls.length).toBe(1);
    reload.mockRestore();
    apply.mockRestore();
  });

  it("reads two looks that overlap one after the other", async () => {
    // A look comes every second and a half whether the one before it has
    // finished or not. Both see the same answer unread, so a reading that is
    // not queued behind the other reloads the same revision and both save onto
    // it — the later save is refused as a document changed elsewhere.
    const reload = vi
      .spyOn(useProjectStore.getState(), "reload")
      .mockResolvedValue(true);
    const apply = vi
      .spyOn(useProjectStore.getState(), "applyLocal")
      .mockReturnValue([]);
    serving({ "/api/v1/projects/current/story/jobs/job-1": answered() });

    await Promise.all([
      useStoryJobStore.getState().adopt("job-1"),
      useStoryJobStore.getState().adopt("job-1"),
    ]);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    reload.mockRestore();
    apply.mockRestore();
  });

  it("says a look that failed, once for the reason and not once a look", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [job()] });
    await useStoryJobStore.getState().load(ids.story);

    // The process goes away under the room while a batch is still out: the
    // look fails, and a look comes every second and a half.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline"))),
    );
    await vi.advanceTimersByTimeAsync(1600);
    const told = () =>
      useAppStore.getState().toasts.filter((toast) => toast.kind === "error");
    expect(told()).toHaveLength(1);
    expect(told()[0]?.message).toContain("Could not read the batches through");
    expect(told()[0]?.message).toContain("offline");

    await vi.advanceTimersByTimeAsync(1600);
    expect(told()).toHaveLength(1);
  });

  it("keeps a slow look after a batch settles", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [job()] });
    await useStoryJobStore.getState().load(ids.story);
    await vi.advanceTimersByTimeAsync(1600);
    const polled = calls.length;
    expect(polled).toBeGreaterThan(0);

    serving({ "/api/v1/projects/current/story/jobs": [answered()] });
    await vi.advanceTimersByTimeAsync(3200);

    // The list says the batch is done: the fast look stops, and a slow one
    // stays out for work another client may start.
    expect(useStoryJobStore.getState().jobs[0].status).toBe("succeeded");
    const after = calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.length).toBe(after);
    await vi.advanceTimersByTimeAsync(6000);
    expect(calls.length).toBeGreaterThan(after);
  });

  it("collects an external outline without StoryPage and leaves it for the canvas diff", async () => {
    const external = job({
      id: "job-external-outline",
      kind: "outline",
      status: "succeeded",
      items: [
        {
          id: "outline",
          target: { kind: "outline" },
          capability: "text",
          prompt: "write the outline",
          inputs: [],
          params: {},
          status: "succeeded",
          text: JSON.stringify({
            chapters: [
              { title: "A new first chapter", synopsis: "Not written yet." },
            ],
          }),
        },
      ],
    });
    serving({ "/api/v1/projects/current/story/jobs": [external] });
    const before = useProjectStore.getState().moka?.stories?.[0]?.chapters;

    // This is the production canvas lifecycle: no StoryPage is mounted.
    await useStoryJobStore.getState().load(ids.story, { outline: "preview" });
    await useStoryJobStore.getState().load(ids.story, { outline: "preview" });

    expect(useStoryJobStore.getState().jobs[0]?.id).toBe(external.id);
    expect(useStoryJobStore.getState().jobs[0]?.readAt).toBeUndefined();
    expect(useProjectStore.getState().moka?.stories?.[0]?.chapters).toEqual(
      before,
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(calls.filter((call) => call.url.endsWith("/read"))).toHaveLength(0);
    useStoryJobStore.getState().stopWatching();
    const looked = calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(looked);
  });

  it("finds a batch another client started while the room was open", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [] });
    await useStoryJobStore.getState().load(ids.story);
    expect(useStoryJobStore.getState().jobs).toHaveLength(0);

    // Nothing in this window asked for it: the CLI did.
    serving({ "/api/v1/projects/current/story/jobs": [answered()] });
    await vi.advanceTimersByTimeAsync(10_100);

    expect(useStoryJobStore.getState().jobs.map((held) => held.id)).toEqual([
      "job-1",
    ]);
    expect(useStoryJobStore.getState().jobs[0].status).toBe("succeeded");
  });

  it("lets go of a batch the look no longer carries", async () => {
    // A failure the room has been told about, standing beside a batch that is
    // still out.
    const held = job();
    const refused: StoryJobRecord = {
      ...job({ id: "job-refused", status: "failed" }),
      items: [{ ...held.items[0], status: "failed", error: "no" }],
    };
    serving({ "/api/v1/projects/current/story/jobs": [held, refused] });
    await useStoryJobStore.getState().load(ids.story);
    expect(
      stepFailure(useStoryJobStore.getState().jobs, ids.story, "storyboard"),
    ).toEqual({ failed: 1, jobId: "job-refused", reasons: ["no"] });

    // The failure was read into the story long ago, and enough newer batches
    // have been asked for that the server stops carrying it. The room lets it
    // go with the look that dropped it rather than counting it until the next
    // reload.
    serving({ "/api/v1/projects/current/story/jobs": [held] });
    await vi.advanceTimersByTimeAsync(1600);

    expect(
      stepFailure(useStoryJobStore.getState().jobs, ids.story, "storyboard"),
    ).toBeNull();
  });

  it("keeps a batch that is still out when a look races it", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    await useStoryJobStore.getState().start(ids.story, "keyframeArt", []);

    // A look whose list was put together before the ask landed does not carry
    // the batch; the room keeps it rather than losing the ask.
    serving({ "/api/v1/projects/current/story/jobs": [] });
    await vi.advanceTimersByTimeAsync(1600);

    expect(useStoryJobStore.getState().jobs.map((record) => record.id)).toEqual(
      ["job-1"],
    );
  });
});

describe("a recognition read in parts", () => {
  /** A server that answers the parts one after another, by the order it asked. */
  function readingInParts(): void {
    const batches = new Map<string, StoryJobRecord>();
    const descriptions = ["第一批的描述。", "后一批的描述。", "另一次的描述。"];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({
          url,
          method,
          ...(typeof init?.body === "string" ? { body: init.body } : {}),
        });
        const json = (payload: unknown, status = 200) =>
          Promise.resolve(
            new Response(JSON.stringify(payload), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          );
        if (method === "POST" && url.endsWith("/story/jobs")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            items: StoryJobRecord["items"];
          };
          const record: StoryJobRecord = {
            id: `job-${batches.size + 1}`,
            projectId: "project-1",
            storyId: ids.story,
            kind: "elements",
            status: "running",
            model: "a-storyteller",
            items: body.items.map((item) => ({
              ...item,
              inputs: [],
              params: {},
              status: "running" as const,
            })),
            cancelRequested: false,
            createdAt: "2026-01-02T00:00:00Z",
            updatedAt: "2026-01-02T00:00:00Z",
          };
          batches.set(record.id, record);
          return json(record);
        }
        const readIn = /\/story\/jobs\/([^/?]+)\/read$/.exec(url);
        if (readIn !== null) {
          const found = batches.get(readIn[1] ?? "");
          if (found === undefined) {
            return json({ code: "NOT_FOUND", message: "no" }, 404);
          }
          const marked = { ...found, readAt: "2026-01-02T01:00:00Z" };
          batches.set(marked.id, marked);
          return json(marked);
        }
        const one = /\/story\/jobs\/([^/?]+)$/.exec(url);
        if (one !== null) {
          const found = batches.get(one[1] ?? "");
          if (found === undefined) {
            return json({ code: "NOT_FOUND", message: "no" }, 404);
          }
          const part = Number((one[1] ?? "").slice(4)) - 1;
          const home: StoryJobRecord = {
            ...found,
            status: "succeeded",
            items: found.items.map((item) => ({
              ...item,
              status: "succeeded" as const,
              text: JSON.stringify({
                characters: [
                  {
                    name: "林",
                    description: descriptions[part] ?? "",
                    chapters: [part + 1],
                  },
                ],
              }),
            })),
          };
          batches.set(home.id, home);
          return json(home);
        }
        if (url.endsWith("/projects/current/commands")) {
          return json({ revision: 2, updatedAt: "2026-01-02T00:00:00Z" });
        }
        return json({
          root: "/tmp/moka-story-jobs-test",
          moka: useProjectStore.getState().moka,
          selfCheck: { ok: true, issues: [] },
          selfCheckVerified: true,
        });
      }),
    );
  }

  function parts(number: number) {
    return [
      {
        id: `elements:${number}`,
        target: { kind: "elements" as const },
        capability: "text" as const,
        prompt: "the telling, chapter by chapter",
        system: "the system",
      },
    ];
  }

  it("holds a later part's words for the merge, and adds only its chapters", async () => {
    readingInParts();
    const run = "recognition-1";

    await useStoryJobStore
      .getState()
      .start(ids.story, "elements", parts(1), undefined, run);
    await useStoryJobStore.getState().adopt("job-1");
    await useStoryJobStore
      .getState()
      .start(ids.story, "elements", parts(2), undefined, run);
    await useStoryJobStore.getState().adopt("job-2");

    const hero = () =>
      useProjectStore
        .getState()
        .moka?.stories?.[0]?.elements.find((each) => each.name === "林");
    // The first part's description stands; the second part's words wait for the
    // merge rather than overwriting them, while its chapter is added at once.
    expect(hero()?.description).toBe("第一批的描述。");
    expect(hero()?.chapterIds).toEqual([ids.chapterFirst, ids.chapterSecond]);

    // A part asked for outside a run — a retry, or a reading from another day —
    // is read the way it always was: its words go straight in.
    await useStoryJobStore.getState().start(ids.story, "elements", parts(3));
    await useStoryJobStore.getState().adopt("job-3");
    expect(hero()?.description).toBe("另一次的描述。");
  });
});

describe("a room opened over the batches it has already read", () => {
  /** A reading of the chapters, come home with this cast. */
  function reading(id: string, at: string, names: string[]): StoryJobRecord {
    return {
      id,
      projectId: "project-1",
      storyId: ids.story,
      kind: "elements",
      status: "succeeded",
      model: "a-storyteller",
      items: [
        {
          id: "elements",
          target: { kind: "elements" },
          capability: "text",
          prompt: "the telling, chapter by chapter",
          inputs: [],
          params: {},
          status: "succeeded",
          text: JSON.stringify({
            characters: names.map((name) => ({
              name,
              description: `${name} 的样子。`,
            })),
            scenes: [],
            props: [],
          }),
        },
      ],
      cancelRequested: false,
      createdAt: at,
      updatedAt: at,
    };
  }

  /** The cast the story holds, by name. */
  function cast(): string[] {
    return (useProjectStore.getState().moka?.stories?.[0]?.elements ?? []).map(
      (element) => element.name,
    );
  }

  /** What the room wrote down about the batches, by the urls it asked. */
  function notes(): string[] {
    return calls
      .filter((call) => call.method === "POST" && call.url.endsWith("/read"))
      .map((call) => call.url.split("/").at(-2) ?? "");
  }

  /** A save that lands, which a written-in answer has to be followed by. */
  const saved = {
    "/api/v1/projects/current/commands": {
      revision: 2,
      updatedAt: "2026-01-02T00:00:00Z",
    },
  };

  it("leaves an answer the story already has alone", async () => {
    const held = reading("job-1", "2026-01-02T00:00:00Z", ["甲"]);
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [
        { ...held, readAt: "2026-01-02T01:00:00Z" },
      ],
    });
    const reload = vi.spyOn(useProjectStore.getState(), "reload");
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);

    // The cast is the one the reader has, not the one the answer says: an
    // answer read in days ago is not a word on the story any more.
    expect(cast()).toEqual(["林", "周", "末班车车厢", "旧车票"]);
    expect(apply).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(useAppStore.getState().toasts).toEqual([]);
    reload.mockRestore();
    apply.mockRestore();
  });

  it("reads the answers in the order they were asked for, so the newest stands", async () => {
    // The server lists the newest first, and the reading of a telling comes
    // home after the board of one does not matter: the second reading is the
    // newer word on the same cast, so it is the one that has to be left.
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [
        reading("job-2", "2026-01-03T00:00:00Z", ["丙"]),
        reading("job-1", "2026-01-02T00:00:00Z", ["甲", "乙"]),
      ],
    });

    await useStoryJobStore.getState().load(ids.story);

    expect(cast()).toEqual(["丙"]);
    expect(notes().sort()).toEqual(["job-1", "job-2"]);
  });

  it("writes an answer down as read once it has settled, and only then", async () => {
    const held = answered(); // a keyframe's drawing, one piece of it answered
    const running: StoryJobRecord = { ...held, status: "running" };
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [running],
    });

    await useStoryJobStore.getState().load(ids.story);
    expect(notes()).toEqual([]);

    // The batch settles: what has been read in is written down, so a room
    // opened after this one does not read it in a second time.
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [
        { ...answered(), status: "succeeded" },
      ],
    });
    await useStoryJobStore.getState().load(ids.story);
    expect(notes()).toEqual(["job-1"]);
  });

  it("does not write an answer down before the save carrying it has landed", async () => {
    const held = reading("job-1", "2026-01-02T00:00:00Z", ["甲"]);
    /** A server whose commands route answers, or refuses, as the test says. */
    const stubSaving = (lands: boolean) => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          calls.push({ url, method: init?.method ?? "GET" });
          const json = (payload: unknown, status = 200) =>
            Promise.resolve(
              new Response(JSON.stringify(payload), {
                status,
                headers: { "Content-Type": "application/json" },
              }),
            );
          if (url.endsWith("/projects/current/commands")) {
            return lands
              ? json({ revision: 2, updatedAt: "2026-01-02T00:00:00Z" })
              : json({ code: "INTERNAL", message: "no" }, 500);
          }
          if (/\/story\/jobs\/([^/?]+)\/read$/.test(url)) {
            return json({ ...held, readAt: "2026-01-02T01:00:00Z" });
          }
          if (url.includes("/story/jobs")) return json([held]);
          return json({
            root: "/tmp/moka-story-jobs-test",
            moka: buildStoryMokaFile(),
            selfCheck: { ok: true, issues: [] },
            selfCheckVerified: true,
          });
        }),
      );
    };

    stubSaving(false);
    await useStoryJobStore.getState().load(ids.story);

    // The answer is in the window and not on the server, which is no place to
    // leave a note saying it has been read in: no room would read it again.
    expect(cast()).toEqual(["甲"]);
    expect(notes()).toEqual([]);

    // Once saving works again, the note is written on the next look.
    stubSaving(true);
    await useStoryJobStore.getState().load(ids.story);
    expect(notes()).toEqual(["job-1"]);
  });

  it("asks again for an answer the document would not take", async () => {
    // A cast longer than a story may hold: the document refuses the lot, so
    // nothing of the answer is in and nothing may be written down about it.
    const tooMany = Array.from(
      { length: MAX_ELEMENTS_PER_STORY + 1 },
      (_, at) => `角色 ${at + 1}`,
    );
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [
        reading("job-1", "2026-01-02T00:00:00Z", tooMany),
      ],
    });
    const apply = vi.spyOn(useProjectStore.getState(), "applyLocal");

    await useStoryJobStore.getState().load(ids.story);
    expect(notes()).toEqual([]);

    // The next look asks the document again rather than believing it landed.
    await useStoryJobStore.getState().load(ids.story);
    expect(apply.mock.calls.length).toBeGreaterThan(1);
    expect(notes()).toEqual([]);
    apply.mockRestore();
  });

  it("says a batch's ending once, however many rooms are opened after it", async () => {
    const failed: StoryJobRecord = {
      ...reading("job-1", "2026-01-02T00:00:00Z", []),
      status: "failed",
      items: [
        {
          id: "elements",
          target: { kind: "elements" },
          capability: "text",
          prompt: "the telling, chapter by chapter",
          inputs: [],
          params: {},
          status: "failed",
          error: "the provider refused it",
        },
      ],
    };
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [failed],
    });

    await useStoryJobStore.getState().load(ids.story);
    const said = useAppStore.getState().toasts.length;
    expect(said).toBe(1);
    expect(notes()).toEqual(["job-1"]);

    // A room opened after it — a restart, in so many words — has nothing to
    // say about a batch whose answer was already read in: it says nothing.
    useStoryJobStore.getState().reset();
    serving({
      ...saved,
      "/api/v1/projects/current/story/jobs": [
        { ...failed, readAt: "2026-01-02T01:00:00Z" },
      ],
    });
    await useStoryJobStore.getState().load(ids.story);
    expect(useAppStore.getState().toasts).toHaveLength(said);
  });
});

describe("cancelling a batch", () => {
  it("keeps the ending the server answered with", async () => {
    serving({
      "/api/v1/projects/current/story/jobs": [job()],
      "/api/v1/projects/current/story/jobs/job-1/cancel": job({
        status: "cancelled",
        cancelRequested: true,
      }),
    });

    await useStoryJobStore.getState().load(ids.story);
    await useStoryJobStore.getState().cancel("job-1");

    expect(useStoryJobStore.getState().jobs[0].status).toBe("cancelled");
  });

  it("says a press was heard until the batch ends", async () => {
    serving({
      "/api/v1/projects/current/story/jobs": [job()],
      // A batch its driver holds is answered as it stands with the request
      // marked: the record itself is only written once it settles.
      "/api/v1/projects/current/story/jobs/job-1/cancel": job({
        cancelRequested: true,
      }),
      "/api/v1/projects/current/story/jobs/job-1": job({
        status: "cancelled",
        cancelRequested: true,
      }),
    });

    await useStoryJobStore.getState().load(ids.story);
    await useStoryJobStore.getState().cancel("job-1");
    expect(useStoryJobStore.getState().cancelling).toEqual(["job-1"]);

    // The look that sees it end clears the wait with it.
    await useStoryJobStore.getState().adopt("job-1");
    expect(useStoryJobStore.getState().cancelling).toEqual([]);
  });
});

describe("asking again for what did not come back", () => {
  /** The story the room is looking at, as a step reads it out of the document. */
  function openStory() {
    const held = useProjectStore
      .getState()
      .moka?.stories?.find((each) => each.id === ids.story);
    if (held === undefined) throw new Error("the fixture story is open");
    return held;
  }

  /** What was asked of the server last, as it was asked. */
  function lastAsk(): { items: { id: string; prompt: string }[] } {
    const sent = calls.filter((call) => call.method === "POST").at(-1);
    if (sent?.body === undefined) throw new Error("nothing was started");
    return JSON.parse(sent.body) as { items: { id: string; prompt: string }[] };
  }

  it("keeps a retried drawing set together across model waves", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    useStoryModels.setState({
      choices: { image: ["paint-1", "paint-2"] },
    });
    const held = job({
      items: [
        {
          ...job().items[0]!,
          copies: 2,
          status: "failed",
        },
      ],
    });

    await retryFailed(openStory(), held);

    const asks = calls
      .filter(
        (call) => call.method === "POST" && call.url.endsWith("/story/jobs"),
      )
      .map(
        (call) =>
          JSON.parse(call.body ?? "{}") as {
            items: { setId?: string; copies?: number }[];
          },
      );
    expect(asks).toHaveLength(2);
    expect(asks.map((ask) => ask.items[0]?.copies)).toEqual([2, 2]);
    expect(asks[0]?.items[0]?.setId).toBeDefined();
    expect(asks[1]?.items[0]?.setId).toBe(asks[0]?.items[0]?.setId);
  });

  it("sends a manuscript's part again as the part it was, not as a new outline", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    const held = job({
      kind: "outline",
      items: [
        {
          ...job().items[0],
          id: "outline:2",
          target: { kind: "outline" },
          capability: "text",
          prompt:
            "Part 2 of 3 of a manuscript, which is the telling's own text:",
          status: "failed",
        },
      ],
    });

    await retryFailed(openStory(), held);

    const [again] = lastAsk().items;
    expect(again?.id).toBe("outline:2");
    expect(again?.prompt).toContain("Part 2 of 3");
  });

  it("plans an answer for every chapter again when the whole table was asked for", async () => {
    serving({ "/api/v1/projects/current/story/jobs": job() });
    const held = job({
      kind: "outline",
      items: [
        {
          ...job().items[0],
          id: "outline",
          target: { kind: "outline" },
          capability: "text",
          prompt: "an ask of an older shape",
          status: "failed",
        },
      ],
    });

    await retryFailed(openStory(), held);

    const [again] = lastAsk().items;
    expect(again?.id).toBe("outline");
    expect(again?.prompt).toContain("Write this telling as 2 chapters.");
  });

  it("asks for an act filmed in pieces once, however many pieces failed", async () => {
    // The act is one ask, however many pieces it is made of: a retry that
    // planned it once per failed piece would hand the server the same piece
    // twice, which is a batch it refuses.
    serving({ "/api/v1/projects/current/story/jobs": job() });
    const act = openStory().chapters[0]!.acts[0]!;
    act.keyframes[1]!.art = {
      takes: [
        {
          assetIds: ["asset-second-frame"],
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    // Two shots of four hundred seconds are over the thirteen minutes a clip
    // may run, so the act is asked for as two pieces.
    for (const keyframe of act.keyframes) keyframe.durationMs = 400_000;
    const base = `actVideo:${ids.chapterFirst}:${ids.act}`;
    const piece = (at: number) => ({
      ...job().items[0],
      id: `${base}:${at}`,
      target: {
        kind: "actVideo" as const,
        chapterId: ids.chapterFirst,
        actId: ids.act,
      },
      capability: "video" as const,
      status: "failed" as const,
    });
    const held = job({ kind: "actVideo", items: [piece(1), piece(2)] });

    await retryFailed(openStory(), held);

    expect(lastAsk().items.map((item) => item.id)).toEqual([
      `${base}:1`,
      `${base}:2`,
    ]);
  });

  it("asks for one written chapter again in the place it stands", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [] });
    await useStoryJobStore.getState().load(ids.story);

    await redoGeneratedChapter(openStory(), 1);

    const [again] = lastAsk().items;
    expect(again?.id).toBe("outline:rewrite:2");
    expect(again?.prompt).toContain("This is chapter 2.");
    expect(again?.prompt).toContain(
      "末班列车上，两个陌生人交换了各自要说的话。",
    );
  });

  it("says so when the chapter it would ask for is no longer there", async () => {
    serving({ "/api/v1/projects/current/story/jobs": [] });
    await useStoryJobStore.getState().load(ids.story);

    await redoGeneratedChapter(openStory(), 99);

    expect(useAppStore.getState().toasts.at(-1)?.message).toContain(
      "no longer in the story",
    );
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });
});

describe("what the room reads off a list of batches", () => {
  it("counts a batch's pieces", () => {
    const held = job();
    expect(jobProgress(held)).toEqual({ done: 0, total: 1 });
    expect(jobProgress(answered())).toEqual({ done: 1, total: 1 });
  });

  it("names the step a failure belongs to", () => {
    const failed = answered();
    const withFailure: StoryJobRecord = {
      ...failed,
      items: [{ ...failed.items[0], status: "failed", error: "no" }],
    };
    expect(stepFailure([withFailure], ids.story, "storyboard")).toEqual({
      failed: 1,
      jobId: "job-1",
      reasons: ["no"],
    });
    // An element's drawing is the element step's work, not the board's.
    expect(stepFailure([withFailure], ids.story, "elements")).toBeNull();
  });

  it("takes a failure put aside off the count without reaching further back", () => {
    const held = answered();
    const older: StoryJobRecord = {
      ...held,
      id: "job-older",
      createdAt: "2026-01-01T00:00:00Z",
      items: [
        {
          ...held.items[0]!,
          id: "older-piece",
          status: "failed",
          error: "older",
        },
      ],
    };
    const newer: StoryJobRecord = {
      ...held,
      id: "job-newer",
      createdAt: "2026-01-03T00:00:00Z",
      items: [
        {
          ...held.items[0]!,
          id: "newer-piece",
          status: "failed",
          error: "newer",
        },
      ],
    };
    const key = failureKey("job-newer", "newer-piece");
    const detail = stepFailureDetail([newer, older], ids.story, "storyboard", [
      key,
    ]);
    // The batch the badge stands on is chosen before anything is put aside:
    // putting its only failure away does not make the older batch the news.
    expect(detail?.job.id).toBe("job-newer");
    expect(detail?.failed).toEqual([]);
    expect(detail?.putAside.map((item) => item.id)).toEqual(["newer-piece"]);
  });

  it("stops counting a failure a later batch answered for", () => {
    // One drawing of the cast, failed, and a later ask for that same drawing
    // that answered: the badge counts the pieces a step is short of, and the
    // step has this one.
    const failed: StoryJobRecord = {
      ...answered(),
      id: "job-failed",
      kind: "elementArt",
      createdAt: "2026-01-02T00:00:00Z",
      items: [
        {
          ...answered().items[0],
          id: `element:main:${ids.hero}`,
          target: { kind: "elementArt", elementId: ids.hero, view: "main" },
          status: "failed",
          error: "no",
        },
      ],
    };
    const again: StoryJobRecord = {
      ...failed,
      id: "job-again",
      status: "succeeded",
      createdAt: "2026-01-03T00:00:00Z",
      items: [{ ...failed.items[0], status: "succeeded" }],
    };
    expect(stepFailure([again, failed], ids.story, "elements")).toBeNull();
    // The newest word on the piece is what stands: the same two batches the
    // other way round are a failure nothing has answered.
    expect(stepFailure([failed, again], ids.story, "elements")).toEqual({
      failed: 1,
      jobId: "job-failed",
      reasons: ["no"],
    });

    // A later batch that answered some other piece leaves the failure
    // standing.
    const elsewhere: StoryJobRecord = {
      ...again,
      items: [{ ...again.items[0], id: `element:main:${ids.partner}` }],
    };
    expect(stepFailure([elsewhere, failed], ids.story, "elements")).toEqual({
      failed: 1,
      jobId: "job-failed",
      reasons: ["no"],
    });

    // The words are the same story: an outline that failed and an outline
    // asked for again and answered.
    const outlineFailed: StoryJobRecord = {
      ...failed,
      kind: "outline",
      items: [
        {
          ...failed.items[0],
          id: "outline",
          target: { kind: "outline" },
          capability: "text",
        },
      ],
    };
    const outlineAgain: StoryJobRecord = {
      ...outlineFailed,
      id: "outline-again",
      items: [{ ...outlineFailed.items[0], status: "succeeded" }],
    };
    expect(
      stepFailure([outlineAgain, outlineFailed], ids.story, "outline"),
    ).toBeNull();
  });

  it("says which places are being made just now", () => {
    const key = `keyframe:${ids.chapterFirst}:${ids.act}:${ids.frameSecond}`;
    const other = `keyframe:${ids.chapterFirst}:${ids.act}:${ids.frameFirst}`;
    expect(targetRunning([job()], ids.story, key)).toBe(true);
    expect(targetRunning([job()], ids.story, other)).toBe(false);
    // A batch that has ended is not making anything.
    expect(targetRunning([answered()], ids.story, key)).toBe(false);
    // Nor is another story's batch.
    expect(targetRunning([job()], "story-elsewhere", key)).toBe(false);
  });
});

describe("what a step's badge counts", () => {
  /** The same record, come home with its one piece short. */
  function short(record: StoryJobRecord): StoryJobRecord {
    return {
      ...record,
      status: "failed",
      items: [
        { ...record.items[0], status: "failed", error: "the provider refused" },
      ],
    };
  }

  const badge = () =>
    watchedStepFailure(
      useStoryJobStore.getState().jobs,
      ids.story,
      "storyboard",
    );

  it("counts a batch the room watched come home short", async () => {
    // The batch is out when the room opens — which is what puts the room
    // watching it — and the look that comes back says it ended a piece short.
    const out = job();
    serving({ "/api/v1/projects/current/story/jobs": [out] });
    await useStoryJobStore.getState().load(ids.story);

    serving({ "/api/v1/projects/current/story/jobs": [short(out)] });
    await vi.advanceTimersByTimeAsync(1600);

    expect(badge()).toEqual({
      failed: 1,
      jobId: "job-1",
      reasons: ["the provider refused"],
    });
  });

  it("counts nothing for a failure that came home before the room was looking", async () => {
    // A batch that ended while the app was closed, or days ago: whatever the
    // list carries, the room was not there, and what the count stands for is
    // the room's own news.
    const held = short(job());
    serving({ "/api/v1/projects/current/story/jobs": [held] });
    await useStoryJobStore.getState().load(ids.story);

    expect(useStoryJobStore.getState().jobs).toHaveLength(1);
    // The record is still held: the room reads what happened, and asking
    // again for the piece is planned from the list.
    expect(
      stepFailure(useStoryJobStore.getState().jobs, ids.story, "storyboard"),
    ).toEqual({ failed: 1, jobId: "job-1", reasons: ["the provider refused"] });
    // The badge is not the list.
    expect(badge()).toBeNull();
  });

  it("starts the count over when the room takes up the story again", async () => {
    const out = job();
    serving({ "/api/v1/projects/current/story/jobs": [out] });
    await useStoryJobStore.getState().load(ids.story);
    serving({ "/api/v1/projects/current/story/jobs": [short(out)] });
    await vi.advanceTimersByTimeAsync(1600);
    expect(badge()).not.toBeNull();

    // The project is put down and opened again: the record is read as one
    // whose answer the story has had for a while, and the count begins from
    // what is happening now, which is nothing.
    useStoryJobStore.getState().reset();
    serving({
      "/api/v1/projects/current/story/jobs": [
        { ...short(out), readAt: "2026-01-02T00:00:00Z" },
      ],
    });
    await useStoryJobStore.getState().load(ids.story);

    expect(badge()).toBeNull();
  });

  it("stops counting a piece a batch this room asked for answered", async () => {
    const out = job();
    serving({ "/api/v1/projects/current/story/jobs": [out] });
    await useStoryJobStore.getState().load(ids.story);
    serving({ "/api/v1/projects/current/story/jobs": [short(out)] });
    await vi.advanceTimersByTimeAsync(1600);
    expect(badge()).not.toBeNull();

    // The reader asks again, and this time the piece comes home: the count is
    // of pieces the story is short of, and it has this one.
    serving({
      "/api/v1/projects/current/story/jobs": {
        ...answered(),
        id: "job-2",
        createdAt: "2026-01-03T00:00:00Z",
      },
    });
    await useStoryJobStore.getState().start(ids.story, "keyframeArt", []);

    expect(badge()).toBeNull();
  });
});

describe("spreading a step's requests over the models it keeps", () => {
  it("walks the list once per request and gathers each model's requests", () => {
    useStoryModels.getState().choose("text", ["scribe-1", "scribe-2"]);
    const items = ["a", "b", "c"].map((chapterId) => ({
      id: `storyboard:${chapterId}`,
      target: { kind: "storyboard" as const, chapterId },
      capability: "text" as const,
      prompt: chapterId,
    }));

    const waves = spreadWaves("storyboard", items);

    // Three requests take three turns; the two that landed on one model
    // travel as one ask, and the batch itself carries that one model.
    expect(
      waves.map((wave) => [wave.model, wave.items.map((item) => item.id)]),
    ).toEqual([
      ["scribe-1", ["storyboard:a", "storyboard:c"]],
      ["scribe-2", ["storyboard:b"]],
    ]);
  });
});
