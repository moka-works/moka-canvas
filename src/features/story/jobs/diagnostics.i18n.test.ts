import { afterEach, describe, expect, it } from "vitest";

import type { StoryJobItem } from "../../../api/story";
import { buildStoryMokaFile } from "../../../shared/domain/fixtures";
import { i18n } from "../../../shared/i18n";
import type { ActDraft } from "../../../shared/domain/story";
import { readActPlanAnswer } from "./actPlan";
import { checkBoard } from "./board";
import { readContinuityAnswer } from "./continuity";
import { parseOutline } from "../../../shared/domain/parse/story";
import { readRevisionAnswer } from "./revision";

afterEach(() => {
  void i18n.changeLanguage("en");
});

function item(text: string): StoryJobItem {
  return { id: "item", target: {}, text } as unknown as StoryJobItem;
}

describe("the answers a model writes, read in Chinese", () => {
  it("names a missing chapter field", async () => {
    await i18n.changeLanguage("zh");
    const read = parseOutline({
      chapters: [
        { title: "雨夜", synopsis: "末班车在雨里进站。" },
        { title: "停运" },
      ],
    });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.warnings).toEqual(["第 2 章缺少梗概，已略过"]);
  });

  it("names what a board left unsaid", async () => {
    await i18n.changeLanguage("zh");
    const story = buildStoryMokaFile().stories![0]!;
    const chapter = story.chapters[0]!;
    const draft: ActDraft = {
      title: "",
      summary: "",
      characters: [],
      props: [],
      sound: { music: "", sfx: "" },
      keyframes: [
        {
          shotSize: "wide",
          cameraMove: "static",
          angle: "eyeLevel",
          content: "车厢",
          motion: "",
          dialogue: [],
          durationMs: 3_000,
        },
      ],
    };
    const checked = checkBoard(story, chapter, {
      drafts: [draft],
      warnings: [],
    });
    expect(checked.warnings).toContain("第 1 幕没有标题");
    expect(checked.warnings).toContain("第 1 幕没有简介");
  });

  it("refuses a revision that is not an object", async () => {
    await i18n.changeLanguage("zh");
    const story = buildStoryMokaFile().stories![0]!;
    const reading = readRevisionAnswer(story.chapters[0]!, "[]");
    expect(reading.error).toBe("回答不是一次修订");
  });

  it("refuses a plan with no acts and a check that is not an object", async () => {
    await i18n.changeLanguage("zh");
    const plan = readActPlanAnswer(item("{}"));
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe("回答里没有幕的列表");
    const check = readContinuityAnswer(item("[]"));
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.error).toBe("回答不是一个对象");
  });
});
