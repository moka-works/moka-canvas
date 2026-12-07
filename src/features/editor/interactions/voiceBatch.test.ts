import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { projectsApi } from "../../../api";
import { ApiError } from "../../../api/client";
import type { ModelsView } from "../../../api/models";
import {
  storyApi,
  type StoryJobItem,
  type StoryJobRecord,
} from "../../../api/story";
import {
  buildCanvasStoryMokaFile,
  storyIds,
} from "../../../shared/domain/fixtures";
import {
  createNode,
  targetKey,
  type CanvasDocument,
  type MokaFile,
  type StoryDocument,
  type StorySlotTarget,
} from "../../../shared/domain";
import { useModelStore } from "../../settings/modelStore";
import { useStoryModels } from "../../story/stores/storyModels";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  actVoiceScope,
  chapterVoiceScope,
  lineVoiceScope,
  linkedVoiceCards,
  planVoiceBatch,
  planVoiceSettlement,
  selectedLineScope,
  shotsVoiceScope,
  startVoiceBatch,
  useVoiceBatchStore,
  voiceAskDigest,
  type VoiceItemPlan,
  type VoicePlace,
} from "./voiceBatch";

const ids = storyIds();

/** The settings as the room reads them, with two speech models on the machine. */
function settings(): ModelsView {
  return {
    version: 1,
    revision: 3,
    models: [
      {
        id: "reader-a",
        category: "speech",
        protocol: "openaiSpeech",
        url: "https://provider.test/speech",
        model: "reader-a",
        displayName: "Reader A",
        enabled: true,
        apiKey: { set: false, masked: null },
      },
      {
        id: "reader-b",
        category: "speech",
        protocol: "openaiSpeech",
        url: "https://provider.test/speech",
        model: "reader-b",
        displayName: "Reader B",
        enabled: true,
        apiKey: { set: false, masked: null },
      },
    ],
    defaults: {
      text: null,
      image: null,
      speech: "reader-a",
      music: null,
      video: null,
      asr: null,
    },
    preferences: {
      systemPrompt: "",
      reasoningEffort: "auto",
      image: { size: "1024x1024", quality: "auto", background: "", count: 1 },
      video: {
        seconds: 6,
        resolution: "",
        generateAudio: false,
        watermark: false,
        mode: "auto",
        ratio: "",
      },
      speech: {
        voice: "",
        format: "",
        speed: 1,
        instructions: "",
        sampleRate: 22_050,
        volume: 50,
        rate: 1,
        pitch: 1,
      },
      music: { format: "mp3", watermark: false },
      story: { splitChars: 12_000 },
    },
    secretStorage: "unset",
  } as unknown as ModelsView;
}

/** A project whose first act says two lines and whose second act says one. */
function project(): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const story = moka.stories![0];
  const act = story.chapters[0].acts[0];
  act.keyframes[1].dialogue = [
    {
      id: "line-2",
      characterId: ids.partner,
      speaker: "周",
      text: "那就走回去吧。",
      tone: "低声",
    },
  ];
  story.chapters[0].acts.push({
    ...act,
    id: "act-2",
    title: "第 2 幕 末班车",
    summary: "两个人沿着站台往回走。",
    keyframes: [
      {
        ...act.keyframes[0],
        id: "frame-3",
        title: "#3",
        content: "两个人走远。",
        dialogue: [
          {
            id: "line-3",
            characterId: ids.hero,
            speaker: "林",
            text: "雨还没停。",
          },
        ],
      },
    ],
  });
  return moka;
}

function storyOf(moka: MokaFile): StoryDocument {
  return moka.stories![0];
}

/** One line's place, in the words a slot is written by. */
type LineVoiceTarget = Extract<StorySlotTarget, { kind: "lineVoice" }>;

function place(
  chapterId: string,
  actId: string,
  keyframeId: string,
  lineId: string,
): LineVoiceTarget {
  return { kind: "lineVoice", chapterId, actId, keyframeId, lineId };
}

/** One line's place, without the kind a scope adds. */
function placeOf(lineId: string): VoicePlace {
  const second = lineId === "line-2";
  const third = lineId === "line-3";
  return {
    chapterId: ids.chapterFirst,
    actId: third ? "act-2" : ids.act,
    keyframeId: third ? "frame-3" : second ? ids.frameSecond : ids.frameFirst,
    lineId,
  };
}

/** An audio card linked to one line, the way the voice projection makes it. */
function linkedCard(canvas: CanvasDocument, target: StorySlotTarget): string {
  const node = createNode("audio", { x: 0, y: 0 }, { title: "Line card" });
  node.data = {
    audioCategory: "voice",
    generation: {
      capability: "speech",
      mode: "generate",
      model: "reader-a",
      prompt: "words",
      inputMode: "upstream",
      params: {},
      referenceNodeIds: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
  node.story = { storyId: ids.story, target, mode: "production" };
  canvas.nodes.push(node);
  return node.id;
}

/** A record as the server answers with one, for the pieces named here. */
function record(items: StoryJobItem[], over: Partial<StoryJobRecord> = {}) {
  return {
    id: "job-1",
    projectId: "project-1",
    storyId: ids.story,
    kind: "voice",
    status: "succeeded",
    model: "reader-a",
    items,
    cancelRequested: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    ...over,
  } as StoryJobRecord;
}

/** One answered piece of a line, as the guard leaves it. */
function answered(
  target: LineVoiceTarget,
  over: Partial<StoryJobItem> & { guarded?: Record<string, unknown> } = {},
): StoryJobItem {
  const { guarded: guard, ...rest } = over;
  return {
    id: `lineVoice:${target.chapterId}:${target.actId}:${target.keyframeId}:${target.lineId}`,
    target,
    capability: "speech",
    prompt: "车已经停运了。",
    inputs: [],
    params: { voice: "reader-voice" },
    status: "succeeded",
    assetIds: ["asset-line-1"],
    ...(guard === undefined
      ? {}
      : { inputDigest: "fnv1a64:planned", applied: true, ...guard }),
    ...rest,
  } as StoryJobItem;
}

function plansFor(
  story: StoryDocument,
  scope: Parameters<typeof planVoiceBatch>[1],
): Map<string, VoiceItemPlan> {
  return new Map(
    planVoiceBatch(story, scope, "all").plans.map((plan) => [
      plan.itemId,
      plan,
    ]),
  );
}

function hydrate(moka: MokaFile): void {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-voice",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
  useVoiceBatchStore.setState({
    ask: null,
    starting: false,
    refusal: null,
    jobs: {},
  });
  useModelStore.setState({ view: settings() });
  useStoryModels.setState({ choices: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("what a dubbing entry asks for", () => {
  it("plans one line, one act and one chapter from the same entry", () => {
    const story = storyOf(project());
    const single = planVoiceBatch(
      story,
      lineVoiceScope(placeOf(ids.lineFirst)),
      "all",
    );
    expect(single.plans.map((plan) => plan.place.lineId)).toEqual([
      ids.lineFirst,
    ]);
    // A single line is the batch with one piece in it: same planner, same
    // target shape, same kind of ask.
    expect(single.waves).toHaveLength(1);
    expect(single.waves[0].items[0].target.kind).toBe("lineVoice");

    const act = planVoiceBatch(
      story,
      actVoiceScope(ids.chapterFirst, ids.act),
      "all",
    );
    expect(act.plans.map((plan) => plan.place.lineId)).toEqual([
      ids.lineFirst,
      "line-2",
    ]);

    const chapter = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    );
    expect(chapter.plans.map((plan) => plan.place.lineId)).toEqual([
      ids.lineFirst,
      "line-2",
      "line-3",
    ]);
  });

  it("reads the selected cards as the shots they stand for", () => {
    const moka = project();
    const canvas = moka.canvas[0];
    const first = linkedCard(
      canvas,
      place(ids.chapterFirst, ids.act, ids.frameFirst, ids.lineFirst),
    );
    const second = linkedCard(
      canvas,
      place(ids.chapterFirst, ids.act, ids.frameSecond, "line-2"),
    );
    const story = storyOf(moka);

    expect(selectedLineScope(canvas, [first])).toEqual({
      kind: "line",
      chapterId: ids.chapterFirst,
      actId: ids.act,
      keyframeId: ids.frameFirst,
      lineId: ids.lineFirst,
    });
    expect(selectedLineScope(canvas, ["not-a-node"])).toBeNull();

    const shots = planVoiceBatch(
      story,
      shotsVoiceScope(canvas, [first, second, second]),
      "all",
    );
    expect(shots.plans.map((plan) => plan.place.lineId)).toEqual([
      ids.lineFirst,
      "line-2",
    ]);
    expect(
      linkedVoiceCards(
        canvas,
        ids.story,
        place(ids.chapterFirst, ids.act, ids.frameFirst, ids.lineFirst),
      ),
    ).toHaveLength(1);
  });

  it("counts the lines each mode leaves alone", () => {
    const story = storyOf(project());
    const keyframe = story.chapters[0].acts[0].keyframes[0];
    const line = keyframe.dialogue[0];
    keyframe.voices = [
      {
        lineId: line.id,
        text: line.text.trim(),
        voice: "reader-voice",
        slot: {
          takes: [
            { assetIds: ["asset-old"], createdAt: "2026-01-01T00:00:00.000Z" },
          ],
        },
      },
    ];

    // What is missing leaves a line that was read alone.
    const missing = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "missing",
    );
    expect(missing.plans.map((plan) => plan.place.lineId)).toEqual([
      "line-2",
      "line-3",
    ]);
    expect(missing.skippedCurrent).toBe(1);

    // A line read with the words it has now is current too, so only the line
    // whose words moved is asked for again.
    const changed = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "changed",
    );
    expect(changed.plans).toHaveLength(0);
    expect(changed.skippedCurrent).toBe(1);
    expect(changed.skippedMissing).toBe(2);

    line.text = "车早就停运了。";
    const rewritten = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "changed",
    );
    expect(rewritten.plans.map((plan) => plan.place.lineId)).toEqual([
      ids.lineFirst,
    ]);

    // Everything reads the lines that are already current as well.
    const all = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    );
    expect(all.lines).toBe(3);
    expect(all.skippedCurrent).toBe(0);
  });

  it("groups by model and says what the resolver fell back to", () => {
    const story = storyOf(project());
    const hero = story.elements.find((held) => held.id === ids.hero)!;
    hero.voice = { model: "reader-b", voice: "hero-tone" };
    const partner = story.elements.find((held) => held.id === ids.partner)!;
    partner.voice = { model: "reader-gone", voice: "partner-tone" };
    story.narrator = { model: "", voice: "narrator-tone" };

    useStoryModels.setState({ choices: { audio: ["reader-a"] } });
    const preflight = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    );
    expect(preflight.groups.map((group) => [group.model, group.lines])).toEqual(
      [
        ["reader-b", 2],
        ["reader-a", 1],
      ],
    );
    // A character whose own model is gone is read by the room's own.
    const gone = preflight.fallbacks.find(
      (fallback) => fallback.kind === "model",
    );
    expect(gone?.named).toBe("reader-gone");
    expect(gone?.source).toBe("room");
    expect(preflight.fallbacks.some((held) => held.kind === "voice")).toBe(
      false,
    );

    // A line nobody gave a voice to says so, and says what reads it instead.
    const plain = storyOf(project());
    plain.narrator = undefined;
    const fallback = planVoiceBatch(
      plain,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    ).fallbacks;
    expect(fallback.map((held) => held.kind)).toEqual([
      "voice",
      "voice",
      "voice",
    ]);
    expect(fallback[0].source).toBe("default");
  });

  it("carries the reference recording the speaker's voice names", () => {
    const story = storyOf(project());
    const hero = story.elements.find((held) => held.id === ids.hero)!;
    hero.voice = {
      model: "",
      voice: "",
      referenceAssetId: "asset-hero-voice",
    };
    const preflight = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    );
    expect(preflight.references).toBe(2);
    // Only the speaker with a recording travels with one; the other line
    // carries none.
    // Nobody named a model, so the three lines travel as one wave; only the
    // two lines the speaker with a recording says carry one.
    expect(
      preflight.groups.map((group) => [group.lines, group.references]),
    ).toEqual([[3, 2]]);
  });
});

describe("what an answer may become", () => {
  it("stamps the linked card and leaves a filed answer alone", () => {
    const moka = project();
    const canvas = moka.canvas[0];
    const target = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    linkedCard(canvas, target);
    const story = storyOf(moka);
    const plans = plansFor(story, lineVoiceScope(placeOf(ids.lineFirst)));

    const settlement = planVoiceSettlement({
      story,
      canvas,
      record: record([answered(target, { guarded: {} })]),
      plans,
      now: "2026-02-02T00:00:00.000Z",
    });

    expect(settlement.commands).toEqual([]);
    expect(settlement.unapplied).toEqual([]);
    expect(settlement.lines[0]).toMatchObject({
      status: "succeeded",
      stale: false,
    });
    expect(settlement.cardWrites).toHaveLength(1);
    const write = settlement.cardWrites[0];
    const data = write.data as {
      assetId?: string;
      resultSlots?: {
        id: string;
        isPrimary: boolean;
        runId?: string;
        digest?: string;
        assetId?: string;
      }[];
    };
    expect(data.assetId).toBe("asset-line-1");
    expect(data.resultSlots?.[0]).toMatchObject({
      id: "result",
      status: "succeeded",
      isPrimary: true,
      assetId: "asset-line-1",
      runId: "job-1",
      digest: "fnv1a64:planned",
    });
    expect(write.run).toEqual({
      digest: "fnv1a64:planned",
      at: "2026-02-02T00:00:00.000Z",
    });
  });

  it("keeps a stale answer off the story's take and on its card as a candidate", () => {
    const moka = project();
    const canvas = moka.canvas[0];
    const target = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    linkedCard(canvas, target);
    const story = storyOf(moka);
    const keyframe = story.chapters[0].acts[0].keyframes[0];
    // The room's own reader wrote the recording in as the newest take.
    keyframe.voices = [
      {
        lineId: ids.lineFirst,
        text: "车已经停运了。",
        voice: "reader-voice",
        slot: {
          takes: [
            {
              assetIds: ["asset-old"],
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
              assetIds: ["asset-line-1"],
              createdAt: "2026-01-02T00:00:00.000Z",
            },
          ],
        },
      },
    ];
    const plans = plansFor(story, lineVoiceScope(placeOf(ids.lineFirst)));

    const settlement = planVoiceSettlement({
      story,
      canvas,
      record: record([
        answered(target, { guarded: { stale: true, applied: false } }),
      ]),
      plans,
    });

    expect(settlement.lines[0].stale).toBe(true);
    expect(settlement.commands).toHaveLength(1);
    const command = settlement.commands[0];
    expect(command.type).toBe("setStorySlot");
    if (command.type !== "setStorySlot") throw new Error("a slot write");
    expect(command.slot.takes.map((take) => take.assetIds[0])).toEqual([
      "asset-old",
    ]);
    // What the line was recorded as before this batch, put back.
    expect(command.read).toEqual({
      text: "车已经停运了。",
      voice: "reader-voice",
    });

    // The card keeps what it shows and its stamp; the answer joins the list.
    const write = settlement.cardWrites[0];
    const data = write.data as {
      assetId?: string;
      resultSlots?: { isPrimary: boolean; assetId?: string }[];
    };
    expect(data.assetId).toBeUndefined();
    expect(data.resultSlots?.[0]).toMatchObject({
      assetId: "asset-line-1",
      isPrimary: false,
    });
    expect(write.run).toBeNull();
  });

  it("lets one failed line stop nothing beside it", () => {
    const moka = project();
    const story = storyOf(moka);
    const first = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    const second = place(ids.chapterFirst, ids.act, ids.frameSecond, "line-2");
    const plans = plansFor(story, chapterVoiceScope(ids.chapterFirst));

    const settlement = planVoiceSettlement({
      story,
      canvas: moka.canvas[0],
      record: record([
        answered(first),
        answered(second, {
          status: "failed",
          assetIds: undefined,
          error: "provider said no",
          errorCode: "PROVIDER_REFUSED",
          errorDetails: { model: "reader-a" },
        }),
        answered(place(ids.chapterFirst, "act-2", "frame-3", "line-3")),
      ]),
      plans,
    });

    expect(settlement.lines.map((line) => line.status)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
    ]);
    // The whole of what the provider said, not a headline.
    expect(settlement.lines[1].error).toContain("provider said no");
    expect(settlement.lines[1].error).toContain("PROVIDER_REFUSED");
    expect(settlement.lines[1].error).toContain("reader-a");
    // The two lines beside the failure are still handed on to be filed.
    expect(settlement.unapplied).toHaveLength(2);
    expect(settlement.commands).toEqual([]);
  });

  it("hands an answer nobody filed to the room's own apply path", () => {
    const moka = project();
    const story = storyOf(moka);
    const target = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    const plans = plansFor(story, lineVoiceScope(placeOf(ids.lineFirst)));

    const settlement = planVoiceSettlement({
      story,
      canvas: moka.canvas[0],
      record: record([answered(target)]),
      plans,
    });
    expect(settlement.unapplied.map((item) => item.id)).toEqual([
      targetKey(target),
    ]);
  });

  it("reads a line that moved since it was asked as stale on its own", () => {
    const moka = project();
    const story = storyOf(moka);
    const target = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    const plans = plansFor(story, lineVoiceScope(placeOf(ids.lineFirst)));
    const planned = plans.get(targetKey(target))!;
    expect(planned.askDigest).toBe(voiceAskDigest(story, planned.place));

    story.chapters[0].acts[0].keyframes[0].dialogue[0].text = "车早就停运了。";
    const settlement = planVoiceSettlement({
      story,
      canvas: moka.canvas[0],
      record: record([answered(target)]),
      plans,
    });
    expect(settlement.lines[0].stale).toBe(true);
  });
});

describe("starting a dubbing batch", () => {
  it("asks the story job start once and follows what comes back", async () => {
    const moka = project();
    const canvas = moka.canvas[0];
    const target = place(
      ids.chapterFirst,
      ids.act,
      ids.frameFirst,
      ids.lineFirst,
    );
    linkedCard(canvas, target);
    hydrate(moka);
    const story = storyOf(useProjectStore.getState().moka!);
    const preflight = planVoiceBatch(story, lineVoiceScope(target), "all");

    const started = record([answered(target)], { status: "running" });
    vi.spyOn(storyApi, "start").mockResolvedValue(started);
    vi.spyOn(storyApi, "get").mockResolvedValue(record([answered(target)]));
    vi.spyOn(storyApi, "readIn").mockResolvedValue(
      record([answered(target)], { readAt: "2026-01-01T00:00:02.000Z" }),
    );
    vi.spyOn(projectsApi, "applyCommands").mockResolvedValue({
      revision: 2,
      updatedAt: "2026-01-01T00:00:03.000Z",
    });
    vi.spyOn(projectsApi, "current").mockImplementation(async () => ({
      root: "/tmp/moka-voice",
      moka: useProjectStore.getState().moka!,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    }));

    const outcome = await startVoiceBatch(canvas.id, ids.story, preflight);
    expect(outcome).toEqual({ started: ["job-1"] });
    expect(storyApi.start).toHaveBeenCalledTimes(1);
    expect(vi.mocked(storyApi.start).mock.calls[0][1]).toBe("voice");

    // The card was stamped by the result committer, which a node patch cannot
    // reach.
    const committed = () =>
      vi
        .mocked(projectsApi.applyCommands)
        .mock.calls.flatMap(
          (call) => call[1] as unknown as Array<{ type: string }>,
        );
    await vi.waitFor(() => {
      expect(committed().some((held) => held.type === "commitNodeResult")).toBe(
        true,
      );
    });
    await vi.waitFor(() => {
      expect(useVoiceBatchStore.getState().jobs["job-1"]?.settled).toBe(true);
    });
    // The story's slot was written by the room's own apply path.
    const keyframe = storyOf(useProjectStore.getState().moka!).chapters[0]
      .acts[0].keyframes[0];
    expect(
      keyframe.voices?.[0].slot.takes.map((take) => take.assetIds[0]),
    ).toEqual(["asset-line-1"]);
  });

  it("starts nothing and says the server's whole reason when it refuses", async () => {
    const moka = project();
    hydrate(moka);
    const story = storyOf(useProjectStore.getState().moka!);
    const preflight = planVoiceBatch(
      story,
      chapterVoiceScope(ids.chapterFirst),
      "all",
    );
    vi.spyOn(storyApi, "start").mockRejectedValue(
      new ApiError({
        status: 422,
        code: "PROVIDER_NOT_CONFIGURED",
        message: "No speech model is configured",
        details: { capability: "speech" },
      }),
    );

    const outcome = await startVoiceBatch(
      moka.canvas[0].id,
      ids.story,
      preflight,
    );
    expect(outcome).toEqual({ refused: expect.any(String) });
    const refusal = useVoiceBatchStore.getState().refusal ?? "";
    expect(refusal).toContain("No speech model is configured");
    expect(refusal).toContain("PROVIDER_NOT_CONFIGURED");
    expect(refusal).toContain("speech");
    expect(storyApi.start).toHaveBeenCalledTimes(1);
    expect(Object.keys(useVoiceBatchStore.getState().jobs)).toEqual([]);
  });

  it("stops a batch through the story room's own cancel", async () => {
    const { cancelVoiceBatch } = await import("./voiceBatch");
    vi.spyOn(storyApi, "cancel").mockResolvedValue(
      record(
        [
          answered(
            place(ids.chapterFirst, ids.act, ids.frameFirst, ids.lineFirst),
          ),
        ],
        {
          status: "cancelled",
        },
      ),
    );
    useVoiceBatchStore.getState().noteJob({
      jobId: "job-1",
      canvasId: "canvas-1",
      storyId: ids.story,
      model: "reader-a",
      lines: [],
      settled: false,
      cancelling: false,
    });
    await cancelVoiceBatch("job-1");
    expect(storyApi.cancel).toHaveBeenCalledWith("job-1");
  });
});
