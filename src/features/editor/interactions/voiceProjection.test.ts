import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "../../../api";
import type { ModelsView } from "../../../api/models";
import type { MokaFile, ResourceEntry } from "../../../shared/domain/types";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import { useModelStore } from "../../settings/modelStore";
import { useStoryModels } from "../../story/stores/storyModels";
import { useAppStore } from "../stores/appStore";
import { isBoundary, useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  expandShotVoice,
  foldShotVoice,
  foldedLineVoiceNodeIds,
  measureOf,
  planLineVoiceCards,
  projectVoice,
  shotVideoNodeIds,
  adoptSuggestedShotLength,
  useVoiceFoldStore,
  voiceShotKey,
  voiceShotRow,
} from "./voiceProjection";

// Expanding a shot asks the projection to adopt the cards it made; nothing in
// these tests is about the server, so the tool call is answered here.
vi.mock("./storyProjection", () => ({
  requestStoryProjection: vi.fn(() => Promise.resolve(true)),
}));

const ids = storyIds();
const canvasIds = canvasStoryIds();
const T0 = "2026-01-01T00:00:00.000Z";

const SHOT = {
  chapterId: ids.chapterFirst,
  actId: ids.act,
  keyframeId: ids.frameFirst,
};

/** An audio file on the shelf, as the project measured it. */
function reading(id: string, durationMs?: number): ResourceEntry {
  return {
    id,
    name: `${id}.mp3`,
    path: `assets/voice/${id}.mp3`,
    mime: "audio/mpeg",
    createdAt: T0,
    updatedAt: T0,
    ...(durationMs === undefined
      ? {}
      : {
          probe: {
            mime: "audio/mpeg",
            bytes: 2048,
            sha256: "1".repeat(64),
            durationMs,
          },
        }),
  };
}

/** The settings as this machine holds them, with the speech models it still has. */
function settings(speech: string[] = []): ModelsView {
  return {
    version: 1,
    revision: 1,
    models: speech.map((id) => ({
      id,
      category: "speech" as const,
      protocol: "bailianSpeech",
      url: "https://provider.test/speech",
      model: id,
      displayName: `${id} voice`,
      enabled: true,
      apiKey: { set: false, masked: null },
    })),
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
        voice: "machine-tone",
        format: "mp3",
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
  };
}

interface Told {
  id: string;
  text: string;
  /** The words the recording holds, when they differ from the line's. */
  readAs?: string;
  asset?: string;
}

/**
 * The fixture's telling with the lines of its first shot read aloud.
 *
 * `readAs` is what the recording was made from, which is how a line whose words
 * have moved since is told from one that has not.
 */
function told(lines: Told[]): MokaFile {
  const moka = buildCanvasStoryMokaFile();
  const frame = moka.stories![0]!.chapters[0]!.acts[0]!.keyframes[0]!;
  frame.dialogue = lines.map((line) => ({
    id: line.id,
    characterId: ids.hero,
    speaker: "林",
    text: line.text,
  }));
  frame.voices = lines
    .filter((line) => line.asset !== undefined)
    .map((line) => ({
      lineId: line.id,
      text: line.readAs ?? line.text,
      voice: "",
      slot: { takes: [{ assetIds: [line.asset as string], createdAt: T0 }] },
    }));
  return moka;
}

function hydrate(moka: MokaFile) {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-voice",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

function held() {
  return useProjectStore.getState().moka!;
}

function lineNodes(moka: MokaFile = held()) {
  return moka.canvas[0].nodes.filter(
    (node) => node.story?.target.kind === "lineVoice",
  );
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
  useVoiceFoldStore.getState().reset();
  useModelStore.setState({ view: settings() });
  useStoryModels.setState({ choices: {} });
  vi.spyOn(projectsApi, "applyCommands").mockImplementation(async (rev) => ({
    revision: rev + 1,
    updatedAt: T0,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useVoiceFoldStore.getState().reset();
  useModelStore.setState({ view: null });
});

describe("a folded shot", () => {
  it("shows one row with its counts and longest reading, and makes no card", () => {
    const moka = told([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      { id: "line-b", text: "门也不开了。" },
    ]);
    moka.resources.voice.push(reading("said-a", 2_400));
    hydrate(moka);

    const voice = projectVoice(held(), held().canvas[0])!;
    expect(voice.rows).toHaveLength(1);
    expect(voice.rows[0]).toMatchObject({
      key: voiceShotKey(SHOT),
      actTitle: "第 1 幕 空站台",
      lineCount: 2,
      recordedCount: 1,
      longestMs: 2_400,
      staleLineIds: [],
      lineIds: ["line-a", "line-b"],
    });
    // A shot with nothing to say is not a row at all.
    expect(voiceShotRow(held().stories![0], SHOT, measureOf(held()))).toEqual(
      voice.rows[0],
    );
    // Nothing was made for either line: the row is the whole of it.
    expect(lineNodes()).toEqual([]);
    expect(
      planLineVoiceCards(held(), held().canvas[0], held().stories![0], SHOT),
    ).toHaveLength(2);
  });

  it("says which line's words moved since it was read", () => {
    const moka = told([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      {
        id: "line-b",
        text: "门也不开了。",
        readAs: "门早就关了。",
        asset: "said-b",
      },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200), reading("said-b", 900));
    hydrate(moka);

    const row = voiceShotRow(held().stories![0], SHOT, measureOf(held()))!;
    expect(row.recordedCount).toBe(2);
    expect(row.longestMs).toBe(1_200);
    expect(row.staleLineIds).toEqual(["line-b"]);
  });

  it("hides a card that already stands without taking it out of the document", () => {
    const moka = told([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200));
    hydrate(moka);
    const outcome = expandShotVoice(held().canvas[0].id, SHOT);
    expect(outcome.ok).toBe(true);
    const made = lineNodes();
    expect(made).toHaveLength(1);

    foldShotVoice(held().canvas[0].id, SHOT);
    const after = held();
    expect(lineNodes(after)).toHaveLength(1);
    expect(after.canvas[0].nodes).toHaveLength(moka.canvas[0].nodes.length + 1);
    expect(foldedLineVoiceNodeIds(after.canvas[0].nodes, () => false)).toEqual(
      new Set([made[0].id]),
    );
    expect(foldedLineVoiceNodeIds(after.canvas[0].nodes, () => true)).toEqual(
      new Set(),
    );
  });
});

describe("expanding a shot's dubbing", () => {
  it("makes one production card a line and never a second one", () => {
    const moka = told([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      { id: "line-b", text: "门也不开了。" },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200));
    hydrate(moka);
    const canvasId = held().canvas[0].id;

    const first = expandShotVoice(canvasId, SHOT);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.created).toHaveLength(2);
    expect(first.shown).toHaveLength(2);

    const cards = lineNodes();
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.kind).toBe("audio");
      expect(card.story).toMatchObject({
        storyId: ids.story,
        mode: "production",
      });
      expect(card.story?.target.kind).toBe("lineVoice");
      expect((card.data as { audioCategory?: string }).audioCategory).toBe(
        "voice",
      );
    }
    expect(
      cards.map((card) => (card.story?.target as { lineId: string }).lineId),
    ).toEqual(["line-a", "line-b"]);
    // The line that was already read shows the recording it stands for.
    expect((cards[0].data as { assetId?: string }).assetId).toBe("said-a");
    expect((cards[1].data as { assetId?: string }).assetId).toBeUndefined();

    // Expanding again shows the cards that exist rather than making more.
    const again = expandShotVoice(canvasId, SHOT);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.created).toEqual([]);
    expect(again.shown).toHaveLength(2);
    expect(lineNodes()).toHaveLength(2);
    expect(
      useVoiceFoldStore.getState().isExpanded(canvasId, voiceShotKey(SHOT)),
    ).toBe(true);
  });

  it("carries the line's own words, the story's voice chain and its recording", () => {
    const moka = told([{ id: "line-a", text: "车已经停运了。" }]);
    const hero = moka.stories![0].elements.find(
      (element) => element.id === ids.hero,
    )!;
    hero.voice = {
      model: "",
      voice: "longxiaochun",
      rate: 1.1,
      pitch: 0.9,
      referenceAssetId: "asset-hero-voice",
    };
    hydrate(moka);

    const plans = planLineVoiceCards(
      held(),
      held().canvas[0],
      held().stories![0],
      SHOT,
    );
    expect(plans).toHaveLength(1);
    const [plan] = plans;
    const generation = (
      plan.node.data as { generation?: Record<string, unknown> }
    ).generation!;
    // The words are the line's own: the speaker's name is not read aloud.
    expect(generation.prompt).toBe("车已经停运了。");
    expect(generation.prompt).not.toContain("林");
    expect(generation).toMatchObject({
      capability: "speech",
      mode: "generate",
    });
    // What `voiceParamsFor` writes for this voice, reference recording and all.
    expect(generation.params).toMatchObject({ rate: 1.1, pitch: 0.9 });
    expect("voice" in (generation.params as Record<string, unknown>)).toBe(
      false,
    );
    expect(
      typeof (generation.params as Record<string, unknown>).instructions,
    ).toBe("string");
    // The recording the voice is copied from travels with the ask.
    expect(plan.inputs).toEqual([
      { role: "reference", assetId: "asset-hero-voice" },
    ]);
  });

  it("names the model actually used when the configured one has gone", () => {
    const moka = told([{ id: "line-a", text: "车已经停运了。" }]);
    const hero = moka.stories![0].elements.find(
      (element) => element.id === ids.hero,
    )!;
    hero.voice = { model: "deleted-voice", voice: "" };
    useModelStore.setState({ view: settings(["kept-voice"]) });
    hydrate(moka);

    const [plan] = planLineVoiceCards(
      held(),
      held().canvas[0],
      held().stories![0],
      SHOT,
    );
    expect(plan.model).toBe(null);
    expect(plan.goneModel).toBe("deleted-voice");
    expect(plan.node.title).toContain("the deployment's default voice model");

    // A model this machine still has is the one named, and nothing is said.
    hero.voice = { model: "kept-voice", voice: "" };
    hydrate(moka);
    const [kept] = planLineVoiceCards(
      held(),
      held().canvas[0],
      held().stories![0],
      SHOT,
    );
    expect(kept.model).toBe("kept-voice");
    expect(kept.goneModel).toBeUndefined();
    expect(kept.node.title).not.toContain("read by");
    expect(kept.node.title).toBe("第 1 幕 空站台 · Line 1 · 林");
  });
});

describe("length and rhythm", () => {
  /** The shot's own window: two seconds of a five-second act. */
  function shot(lines: Told[], durationMs = 2_000): MokaFile {
    const moka = told(lines);
    moka.stories![0].chapters[0].acts[0].keyframes[0].durationMs = durationMs;
    return moka;
  }

  it("leaves a reading that fits its window alone", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200));
    hydrate(moka);

    const fit = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    expect(fit.kind).toBe("fit");
    expect(fit.speed).toBe(1);
    expect(fit.overMs).toBe(0);
    expect(fit.lines[0]).toMatchObject({
      kind: "fit",
      speed: 1,
      windowMs: 2_000,
    });
    expect(fit.suggestedMs).toBeUndefined();
  });

  it("says what speed a reading that does not fit would be played at", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      { id: "line-b", text: "门也不开了。", asset: "said-b" },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200), reading("said-b", 900));
    hydrate(moka);

    const fit = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    // Two lines share the two-second window, so the longer reading is sped up.
    expect(fit.kind).toBe("sped");
    expect(fit.speed).toBeCloseTo(1.2, 5);
    expect(fit.overMs).toBe(0);
    expect(fit.needMs).toBe(2_400);
    expect(fit.suggestedMs).toBe(2_400);
  });

  it("says by how many milliseconds a line still overruns", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      { id: "line-b", text: "门也不开了。", asset: "said-b" },
    ]);
    moka.resources.voice.push(reading("said-a", 3_000), reading("said-b", 900));
    hydrate(moka);

    const fit = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    expect(fit.kind).toBe("overrun");
    // Laid at the ceiling of 1.35 and still past its share of the window.
    expect(fit.speed).toBeCloseTo(1.35, 2);
    expect(fit.overMs).toBe(1_222);
    expect(fit.lines[0]).toMatchObject({ kind: "overrun", overMs: 1_222 });
  });

  it("never guesses the length of a reading nobody measured", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
    ]);
    moka.resources.voice.push(reading("said-a"));
    hydrate(moka);

    const fit = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    expect(fit.kind).toBe("unmeasured");
    expect(fit.needMs).toBeUndefined();
    expect(fit.suggestedMs).toBeUndefined();
  });

  it("says a line nobody read, and one with no picture under it", () => {
    const unread = shot([
      { id: "line-a", text: "车已经停运了。" },
      { id: "line-b", text: "门也不开了。", asset: "said-b" },
    ]);
    unread.resources.voice.push(reading("said-b", 900));
    hydrate(unread);
    const fit = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    expect(fit.kind).toBe("missing");
    expect(fit.lines.map((line) => line.kind)).toEqual(["missing", "fit"]);

    // A shot with no picture has no window, so nothing is laid down for it.
    const unfilmed = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
    ]);
    unfilmed.resources.voice.push(reading("said-a", 900));
    unfilmed.stories![0].chapters[0].acts[0].video = { takes: [] };
    hydrate(unfilmed);
    const without = projectVoice(held(), held().canvas[0])!.fits.get(
      voiceShotKey(SHOT),
    )!;
    expect(without.kind).toBe("unplaced");
  });

  it("writes only the shot's length and names the video left behind", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
      { id: "line-b", text: "门也不开了。", asset: "said-b" },
    ]);
    moka.resources.voice.push(reading("said-a", 3_000), reading("said-b", 900));
    hydrate(moka);
    const canvasId = held().canvas[0].id;

    const outcome = adoptSuggestedShotLength(canvasId, SHOT);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.durationMs).toBe(6_000);
    expect(outcome.staleNodeIds).toEqual([canvasIds.actVideoNode]);
    expect(shotVideoNodeIds(held(), held().canvas[0], SHOT)).toEqual([
      canvasIds.actVideoNode,
    ]);

    // One command, one field, and nothing else was touched.
    const history = useHistoryStore.getState().undoStack;
    expect(history).toHaveLength(1);
    const [entry] = history;
    expect(isBoundary(entry)).toBe(false);
    if (isBoundary(entry)) return;
    expect(entry.forwardCommands).toEqual([
      {
        type: "updateStoryKeyframe",
        storyId: ids.story,
        chapterId: ids.chapterFirst,
        actId: ids.act,
        keyframeId: ids.frameFirst,
        patch: { durationMs: 6_000 },
      },
    ]);
    expect(held().stories![0].chapters[0].acts[0].keyframes[0].durationMs).toBe(
      6_000,
    );
    // The video made from the old length is still on the canvas, untouched.
    const video = held().canvas[0].nodes.find(
      (node) => node.id === canvasIds.actVideoNode,
    )!;
    expect(video.data).toEqual({ assetId: ids.actVideo });
    expect(video.run?.digest).toBe("digest-act-video");

    // Nothing to fit, so nothing is written a second time.
    const again = adoptSuggestedShotLength(canvasId, SHOT);
    expect(again.ok).toBe(false);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it("says so rather than writing when there is nothing to fit", () => {
    const moka = shot([
      { id: "line-a", text: "车已经停运了。", asset: "said-a" },
    ]);
    moka.resources.voice.push(reading("said-a", 1_200));
    hydrate(moka);

    const outcome = adoptSuggestedShotLength(held().canvas[0].id, SHOT);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("nothing to fit");
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });
});
