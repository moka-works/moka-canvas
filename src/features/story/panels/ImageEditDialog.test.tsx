// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../shared/i18n";
import type { ModelsView } from "../../../api/models";
import type { StoryJobItemDraft } from "../../../api/story";
import { buildStoryMokaFile, storyIds } from "../../../shared/domain/fixtures";
import { useHistoryStore } from "../../editor/stores/historyStore";
import { useProjectStore } from "../../editor/stores/projectStore";
import { useModelStore } from "../../settings/modelStore";
import { useStoryModels } from "../stores/storyModels";
import { useStoryJobStore } from "../stores/storyJobStore";
import { ImageEditDialog } from "./ImageEditDialog";

const ids = storyIds();

function open() {
  useProjectStore.getState().hydrate({
    moka: buildStoryMokaFile(),
    root: "/tmp/moka-image-edit-test",
    selfCheck: { ok: true, issues: [] },
    selfCheckVerified: true,
  });
  const story = useProjectStore.getState().moka!.stories![0]!;
  const keyframe = story.chapters[0]!.acts[0]!.keyframes[0]!;
  const onClose = vi.fn();
  render(
    <ImageEditDialog
      actId={ids.act}
      chapterId={ids.chapterFirst}
      index={1}
      keyframe={keyframe}
      onClose={onClose}
      referenceAssetId={ids.frameArt}
      story={story}
    />,
  );
  return { onClose };
}

function imageModel() {
  useModelStore.setState({
    view: {
      version: 1,
      revision: 1,
      models: [
        {
          id: "image-1",
          category: "image",
          protocol: "openai-images",
          url: "http://127.0.0.1:8020/v1/images/generations",
          model: "gpt-image",
          displayName: "Images",
          enabled: true,
        },
      ],
      defaults: { image: "image-1" },
      preferences: {},
      secretStorage: "keyring",
    } as unknown as ModelsView,
    protocols: null,
  });
}

beforeEach(() => {
  useModelStore.setState({ view: null, protocols: null });
  useStoryModels.setState({ choices: {} });
  useHistoryStore.getState().clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ImageEditDialog", () => {
  it("sends the drawn frame as the reference with the words the reader wrote", async () => {
    imageModel();
    const start = vi.fn(async () => ({ id: "job-edit" }));
    useStoryJobStore.setState({ start: start as never });
    const { onClose } = open();

    expect(screen.getByTestId("story-image-edit-reference")).toHaveAttribute(
      "src",
      expect.stringContaining(ids.frameArt),
    );
    fireEvent.change(screen.getByTestId("story-image-edit-model"), {
      target: { value: "image-1" },
    });
    fireEvent.change(screen.getByTestId("story-image-edit-instruction"), {
      target: { value: "Turn the umbrella canopy red." },
    });
    fireEvent.click(screen.getByTestId("story-image-edit-send"));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [storyId, kind, items, model] = start.mock.calls[0] as unknown as [
      string,
      string,
      StoryJobItemDraft[],
      string,
    ];
    expect(storyId).toBe(ids.story);
    expect(kind).toBe("keyframeArt");
    expect(model).toBe("image-1");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      target: {
        kind: "keyframeArt",
        chapterId: ids.chapterFirst,
        actId: ids.act,
        keyframeId: ids.frameFirst,
      },
      capability: "image",
      prompt: "Turn the umbrella canopy red.",
      name: "Shot 1 edit",
      inputs: [{ role: "reference", assetId: ids.frameArt }],
      params: { size: "1536x1024" },
    });
  });

  it("refuses empty words without starting an ask", () => {
    imageModel();
    const start = vi.fn(async () => ({ id: "job-edit" }));
    useStoryJobStore.setState({ start: start as never });
    open();

    fireEvent.change(screen.getByTestId("story-image-edit-instruction"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByTestId("story-image-edit-send"));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Describe what to change first",
    );
    expect(start).not.toHaveBeenCalled();
  });
});
