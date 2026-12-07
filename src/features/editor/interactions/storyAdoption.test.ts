import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApi, type ToolCallResponse } from "../../../api/agent";
import { ApiError } from "../../../api/client";
import { projectsApi } from "../../../api";
import {
  buildCanvasStoryMokaFile,
  canvasStoryIds,
  storyIds,
} from "../../../shared/domain/fixtures";
import type {
  DocumentCommand,
  MokaFile,
  ResultSlot,
} from "../../../shared/domain";
import { undo } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useHistoryStore } from "../stores/historyStore";
import { useProjectStore } from "../stores/projectStore";
import {
  adoptStoryNodes,
  guardedAdopt,
  storyAdoptionView,
  switchCandidateAndAdopt,
} from "./storyAdoption";

function hydrate(moka: MokaFile) {
  useProjectStore.getState().hydrate({
    root: "/tmp/moka-test",
    moka,
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
}

function answer(
  moka: MokaFile,
  commands: DocumentCommand[],
  changeSetId?: string,
): ToolCallResponse {
  return {
    ok: true,
    tool: "canvas.adopt_story",
    version: 1,
    kind: "command",
    summary: "Adopted",
    data: {},
    commands,
    assetsAdded: [],
    assetsUpdated: [],
    assetsRemoved: [],
    baseRevision: moka.metadata.revision,
    revision: moka.metadata.revision + (commands.length > 0 ? 1 : 0),
    updatedAt: "2026-01-02T00:00:00.000Z",
    changeSetId,
    warnings: [],
    reload: false,
  };
}

beforeEach(() => {
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
  useAppStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
  useProjectStore.getState().close();
  useHistoryStore.getState().clear();
});

describe("story adoption presentation", () => {
  it("distinguishes current, historical, draft, and whole-take actions", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const canvas = moka.canvas[0];
    const image = canvas.nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;

    expect(storyAdoptionView(moka, canvas, [image.id])?.status).toBe("current");
    moka.stories![0].elements[0].main.takes.push({
      assetIds: [ids.heroSheet],
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    expect(storyAdoptionView(moka, canvas, [image.id])?.status).toBe("history");
    image.story!.mode = "draft";
    expect(storyAdoptionView(moka, canvas, [image.id])?.status).toBe("history");

    const view = storyAdoptionView(moka, canvas, [
      canvasStoryIds().actVideoNode,
    ]);
    expect(view?.takeSetParts).toBe(2);
  });
  it("does not offer adoption for a deleted line with an orphaned voice take", () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    const canvas = moka.canvas[0];
    const audio = canvas.nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    const frame = moka.stories![0].chapters[0].acts[0].keyframes[0];
    frame.voices = [
      {
        lineId: ids.lineFirst,
        text: "old words",
        voice: "voice-1",
        slot: {
          takes: [
            {
              assetIds: [ids.heroMain],
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    ];
    audio.kind = "audio";
    audio.story = {
      storyId: ids.story,
      target: {
        kind: "lineVoice",
        chapterId: ids.chapterFirst,
        actId: ids.act,
        keyframeId: ids.frameFirst,
        lineId: ids.lineFirst,
      },
      mode: "production",
    };
    expect(storyAdoptionView(moka, canvas, [audio.id])).not.toBeNull();

    frame.dialogue = [];

    expect(frame.voices[0].slot.takes).toHaveLength(1);
    expect(storyAdoptionView(moka, canvas, [audio.id])).toBeNull();
  });
});

describe("story adoption transaction", () => {
  it("adopts the server batch once and undoes it in one step", async () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = canvas.nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    (image.data as { assetId?: string }).assetId = ids.heroSheet;
    const target = image.story!.target;
    const command: DocumentCommand = {
      type: "setStorySlot",
      storyId: ids.story,
      target,
      slot: {
        takes: [
          ...moka.stories![0].elements[0].main.takes,
          { assetIds: [ids.heroSheet], createdAt: "2026-01-02T00:00:00.000Z" },
        ],
      },
    };
    const response = answer(moka, [command], "cs-adopt-1");
    response.warnings = ["oldest take old-0 was evicted"];
    const call = vi.spyOn(agentApi, "callTool").mockResolvedValue(response);

    expect(await adoptStoryNodes(canvas.id, [image.id])).toBe(true);
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: { canvasId: canvas.id, nodeIds: [image.id] },
      }),
    );
    expect(
      useProjectStore
        .getState()
        .moka?.stories?.[0].elements[0].main.takes.at(-1)?.assetIds,
    ).toEqual([ids.heroSheet]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useProjectStore.getState().pending).toHaveLength(0);
    expect(useAppStore.getState().toasts.at(-1)?.detail).toContain("old-0");

    expect(undo()).toBe(true);
    expect(
      useProjectStore
        .getState()
        .moka?.stories?.[0].elements[0].main.takes.at(-1)?.assetIds,
    ).toEqual([ids.heroMain]);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("records no history for an empty plan", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const image = moka.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    vi.spyOn(agentApi, "callTool").mockResolvedValue(answer(moka, []));

    expect(await adoptStoryNodes(moka.canvas[0].id, [image.id])).toBe(true);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(useProjectStore.getState().pending).toHaveLength(0);
  });

  it("keeps the server's raw reason and structured detail visible", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const image = moka.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    vi.spyOn(agentApi, "callTool").mockRejectedValue(
      new ApiError({
        code: "CANVAS_ADOPT_INCOMPLETE",
        message: "take set set-1 is missing part 1",
        status: 422,
        details: { nodeId: image.id, expectedParts: 2 },
      }),
    );

    expect(await adoptStoryNodes(moka.canvas[0].id, [image.id])).toBe(false);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.detail).toContain("missing part 1");
    expect(toast?.detail).toContain('"expectedParts": 2');
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });
});

/** The production image card the fixture links to the hero's main picture. */
function heroCard(moka: MokaFile) {
  return moka.canvas[0].nodes.find(
    (node) => node.story?.target.kind === "element",
  )!;
}

/** The takes the story is keeping for the hero's main picture. */
function heroTakes() {
  return useProjectStore.getState().moka!.stories![0].elements[0].main.takes;
}

/** A second answered candidate on the hero card, made by its own run. */
function secondCandidate(moka: MokaFile, slotId = "other") {
  const card = heroCard(moka);
  const ids = storyIds();
  const data = card.data as { resultSlots?: ResultSlot[] };
  data.resultSlots = [
    ...(data.resultSlots ?? []),
    {
      id: slotId,
      status: "succeeded",
      assetId: ids.heroSheet,
      isPrimary: false,
      runId: canvasStoryIds().run,
      digest: "digest-hero-sheet",
    },
  ];
  return card;
}

describe("guarded adoption", () => {
  it("refuses a slot made from an input the card no longer has, and leaves the story's take alone", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = heroCard(moka);
    const before = heroTakes().map((take) => [...take.assetIds]);
    vi.spyOn(agentApi, "callTool").mockRejectedValue(
      new ApiError({
        code: "CANVAS_ADOPT_STALE",
        message:
          "result slot result was made from input digest digest-old, and this card now sends digest-new",
        status: 409,
        details: {
          nodeId: image.id,
          slotId: "result",
          slotDigest: "digest-old",
          currentDigest: "digest-new",
        },
      }),
    );

    const outcome = await guardedAdopt(canvas.id, image.id, "result");

    expect(outcome.outcome).toBe("refused");
    expect(outcome.code).toBe("CANVAS_ADOPT_STALE");
    expect(heroTakes().map((take) => [...take.assetIds])).toEqual(before);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    // The whole of what the server said, values included — a refusal that
    // leaves the story alone is only useful when it says why.
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain("digest-old");
    expect(toast?.detail).toContain("digest-new");
    expect(toast?.detail).toContain('"slotDigest": "digest-old"');
  });

  it("takes nothing-to-change as an ordinary answer rather than a failure", async () => {
    const moka = buildCanvasStoryMokaFile();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = heroCard(moka);
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockResolvedValue(answer(moka, []));

    const outcome = await guardedAdopt(canvas.id, image.id, "result");

    expect(outcome.outcome).toBe("alreadyCurrent");
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: canvas.id,
          nodeIds: [image.id],
          resultSlotId: "result",
        },
      }),
    );
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("info");
    expect(toast?.message).toContain("Already current in the story");
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it("names the slot it was given and folds in what the server committed", async () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = secondCandidate(moka);
    const call = vi.spyOn(agentApi, "callTool").mockResolvedValue(
      answer(
        moka,
        [
          {
            type: "setStorySlot",
            storyId: ids.story,
            target: image.story!.target,
            slot: {
              takes: [
                ...moka.stories![0].elements[0].main.takes,
                {
                  assetIds: [ids.heroSheet],
                  createdAt: "2026-01-02T00:00:00.000Z",
                },
              ],
            },
          },
        ],
        "cs-guarded-1",
      ),
    );

    const outcome = await guardedAdopt(canvas.id, image.id, "other");

    expect(outcome.outcome).toBe("adopted");
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: canvas.id,
          nodeIds: [image.id],
          resultSlotId: "other",
        },
      }),
    );
    expect(heroTakes().at(-1)?.assetIds).toEqual([ids.heroSheet]);
  });
});

describe("switching the candidate a card shows", () => {
  beforeEach(() => {
    vi.spyOn(projectsApi, "applyCommands").mockImplementation(
      async (revision) => ({
        revision: revision + 1,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );
  });

  it("shows the chosen candidate and asks the guard for exactly that slot", async () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = secondCandidate(moka);
    const call = vi
      .spyOn(agentApi, "callTool")
      .mockResolvedValue(answer(moka, []));

    const outcome = await switchCandidateAndAdopt(canvas.id, image.id, "other");

    expect(outcome.outcome).toBe("alreadyCurrent");
    expect(call).toHaveBeenCalledWith(
      "canvas.adopt_story",
      expect.objectContaining({
        input: {
          canvasId: canvas.id,
          nodeIds: [image.id],
          resultSlotId: "other",
        },
      }),
    );
    const shown = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((node) => node.id === image.id)!;
    expect((shown.data as { assetId?: string }).assetId).toBe(ids.heroSheet);
  });

  it("keeps the card on the candidate it was given and leaves the story's take alone when the guard refuses", async () => {
    const moka = buildCanvasStoryMokaFile();
    const ids = storyIds();
    hydrate(moka);
    const canvas = moka.canvas[0];
    const image = secondCandidate(moka);
    const before = heroTakes().map((take) => [...take.assetIds]);
    vi.spyOn(agentApi, "callTool").mockRejectedValue(
      new ApiError({
        code: "CANVAS_ADOPT_NOT_LINKED",
        message: "this card is a draft and is never archived",
        status: 422,
        details: { nodeId: image.id },
      }),
    );

    const outcome = await switchCandidateAndAdopt(canvas.id, image.id, "other");

    expect(outcome.outcome).toBe("refused");
    expect(heroTakes().map((take) => [...take.assetIds])).toEqual(before);
    const shown = useProjectStore
      .getState()
      .moka!.canvas[0].nodes.find((node) => node.id === image.id)!;
    expect((shown.data as { assetId?: string }).assetId).toBe(ids.heroSheet);
    const toast = useAppStore.getState().toasts.at(-1);
    expect(toast?.kind).toBe("error");
    expect(toast?.detail).toContain("this card is a draft");
  });
});
