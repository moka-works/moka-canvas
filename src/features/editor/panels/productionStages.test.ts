import { beforeEach, describe, expect, it } from "vitest";
import {
  createAct,
  createChapter,
  createElement,
  createKeyframe,
  createNode,
  createProject,
  createScriptNode,
  createStory,
} from "../../../shared/domain";
import type { StoryDocument, WorkflowNode } from "../../../shared/domain";
import { selectStoryboardCards } from "../interactions/canvasStoryCommands";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import { emptyStoryProductionView } from "../stores/storyProductionStore";
import {
  deriveProductionStages,
  filterProductionCanvas,
  storyboardTargetNodeIds,
} from "./productionStages";

function fixture() {
  const moka = createProject("Production");
  const story = createStory("One episode");
  const chapter = createChapter("Chapter", "A complete synopsis");
  const act = createAct("Arrival");
  const shot = createKeyframe(0);
  shot.content = "A train arrives";
  shot.dialogue = [{ id: "line-1", speaker: "Keeper", text: "Hello" }];
  act.keyframes = [shot];
  chapter.acts = [act];
  story.chapters = [chapter];
  story.elements = [createElement("character", "Keeper")];
  moka.stories = [story];
  const canvas = moka.canvas[0];
  canvas.storyId = story.id;
  canvas.nodes = [createScriptNode(story.id, { x: 0, y: 0 })];
  return { moka, story, chapter, act, shot, canvas };
}

function linked(
  kind: "image" | "video" | "audio",
  story: StoryDocument,
  target: WorkflowNode["story"] extends infer T
    ? T extends { target: infer U }
      ? U
      : never
    : never,
): WorkflowNode {
  const node = createNode(kind, { x: 0, y: 0 });
  node.story = { storyId: story.id, target, mode: "production" };
  return node;
}

beforeEach(() => {
  useProjectStore.getState().close();
  useEditorStore.getState().clearSelection();
});

describe("production stage derivation", () => {
  it("counts actual script, asset, board, picture, sound and film gaps", () => {
    const { moka, story, shot, canvas } = fixture();
    const initial = deriveProductionStages(moka, canvas)!;
    expect(
      Object.fromEntries(
        Object.entries(initial.stages).map(([id, stage]) => [
          id,
          { missing: stage.missing, total: stage.total },
        ]),
      ),
    ).toEqual({
      script: { missing: 0, total: 1 },
      assets: { missing: 2, total: 2 },
      storyboard: { missing: 0, total: 1 },
      pictures: { missing: 2, total: 2 },
      sound: { missing: 1, total: 1 },
      film: { missing: 1, total: 1 },
    });

    shot.artNotNeeded = true;
    const withoutArt = deriveProductionStages(moka, canvas)!;
    expect(withoutArt.stages.pictures.missing).toBe(1);
    shot.voices = [
      {
        lineId: "line-1",
        text: "Hello",
        voice: "keeper",
        slot: {
          takes: [{ assetIds: ["voice"], createdAt: "2026-01-01" }],
        },
      },
    ];
    expect(deriveProductionStages(moka, canvas)!.stages.sound.missing).toBe(0);
    expect(story.edit.chapterCuts).toBeUndefined();
  });

  it("derives missing and stale cards from links and current takes, not run digests", () => {
    const { moka, story, chapter, act, shot, canvas } = fixture();
    shot.art.takes = [{ assetIds: ["current-art"], createdAt: "2026-01-01" }];
    const card = linked("image", story, {
      kind: "keyframe",
      chapterId: chapter.id,
      actId: act.id,
      keyframeId: shot.id,
    });
    card.data = { assetId: "old-art" };
    card.story!.projectedDigest = "left-untouched";
    canvas.nodes.push(card);

    const stage = deriveProductionStages(moka, canvas)!.stages.pictures;
    expect(stage.missingNodeIds).toContain(card.id);
    expect(stage.staleNodeIds).toContain(card.id);
    expect(card.story!.projectedDigest).toBe("left-untouched");
    const filtered = filterProductionCanvas(moka, canvas, {
      ...emptyStoryProductionView(),
      stage: "pictures",
      staleOnly: true,
    });
    expect(filtered?.nodes.map((node) => node.id)).toEqual([
      canvas.nodes[0].id,
      card.id,
    ]);
  });
});

describe("storyboard and canvas selection", () => {
  it("uses one node set for a shot, its act, the canvas and the inspector", () => {
    const { moka, story, chapter, act, shot, canvas } = fixture();
    const cards = [
      linked("image", story, {
        kind: "keyframe",
        chapterId: chapter.id,
        actId: act.id,
        keyframeId: shot.id,
      }),
      linked("video", story, {
        kind: "keyframeVideo",
        chapterId: chapter.id,
        actId: act.id,
        keyframeId: shot.id,
      }),
      linked("audio", story, {
        kind: "lineVoice",
        chapterId: chapter.id,
        actId: act.id,
        keyframeId: shot.id,
        lineId: "line-1",
      }),
      linked("video", story, {
        kind: "actVideo",
        chapterId: chapter.id,
        actId: act.id,
      }),
    ];
    canvas.nodes.push(...cards);
    expect(storyboardTargetNodeIds(moka, canvas, act.id, shot.id)).toEqual(
      cards.slice(0, 3).map((node) => node.id),
    );
    expect(storyboardTargetNodeIds(moka, canvas, act.id)).toHaveLength(4);

    useProjectStore.getState().hydrate({
      root: "/tmp/production-test",
      moka,
      selfCheck: { ok: true, issues: [] },
      selfCheckVerified: true,
    });
    selectStoryboardCards(canvas.id, act.id, shot.id);
    expect(useEditorStore.getState().selection.nodeIds).toEqual(
      cards.slice(0, 3).map((node) => node.id),
    );
    expect(useEditorStore.getState().sidePanelTab).toBe("inspector");
  });
});
