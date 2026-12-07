import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../../shared/i18n";
import { warningText } from "./warningText";

afterEach(() => {
  void i18n.changeLanguage("en");
});

async function inChinese() {
  await i18n.changeLanguage("zh");
}

describe("the production warnings in the reader's language", () => {
  it("translates the planner's words, with what they name", async () => {
    await inChinese();
    expect(warningText("no elements are on file for this chapter")).toBe(
      "这一章还没有可用的元素",
    );
    expect(
      warningText(
        "Mira has no main picture yet; draw it before its turn-around",
      ),
    ).toBe("Mira 还没有主图；先画主图，再画多角度图");
    expect(
      warningText("Arrival is a bridge whose previous act has no clip yet"),
    ).toBe("Arrival 是衔接幕，前一幕还没有视频");
    expect(warningText("Arrival has no shots to film")).toBe(
      "Arrival 还没有可拍的镜头",
    );
    expect(
      warningText(
        "Arrival is 12 s; minimaxH3 reads a voice recording only in clips of 11 s or less, so the reference voices were left out",
      ),
    ).toContain("Arrival 时长 12 秒");
    expect(
      warningText(
        "Arrival is filmed by minimaxH3, whose converter takes no voice recordings; its speakers' recordings were left out",
      ),
    ).toContain("该转换器不接受参考录音");
    expect(
      warningText(
        "The last warning has no picture yet; draw it before filming it",
      ),
    ).toBe("The last warning 还没有画面；先画好再生成视频");
    expect(
      warningText(
        "Episode 1 shot “The last warning” has no picture yet; draw it before filming the act",
      ),
    ).toContain("镜头“The last warning”还没有画面");
    expect(
      warningText(
        "shot “The last warning” names “Mira”, which is not in the cast",
      ),
    ).toBe("镜头“The last warning”点名了“Mira”，但它不在角色里");
    expect(
      warningText("the shot names 4 pictures; only the first 3 travel"),
    ).toBe("这个镜头点名了 4 张图；只有前 3 张会随行");
  });

  it("translates what the projection had to leave out", async () => {
    await inChinese();
    expect(
      warningText(
        'transition act "Interlude" was not projected; transition cards arrive with C15',
      ),
    ).toContain("过渡幕“Interlude”没有投影");
    expect(
      warningText(
        "Arrival has 2 current clip files; 1 newly planned pieces beyond the current take were not projected",
      ),
    ).toContain("已有 2 个视频文件");
    expect(
      warningText(
        'production card "The last warning" becomes draft: target media kind changed',
      ),
    ).toBe("生产卡片“The last warning”转为草稿：目标媒体类型已变");
    expect(
      warningText(
        'act group for "Arrival" was not created: stable group id group-1 belongs to another card',
      ),
    ).toContain("稳定分组 id group-1 已属于另一张卡");
    expect(
      warningText(
        "could not wire asset image-1 to node-1: the asset is missing (ASSET_MISSING)",
      ),
    ).toContain("（ASSET_MISSING）");
  });

  it("translates the words an adoption and a repaint add", async () => {
    await inChinese();
    expect(
      warningText(
        "Adopting into actVideo:chapter-1:act-1 evicts oldest take(s) take-0 to keep at most 12 takes",
      ),
    ).toContain("放出最早的 take：take-0");
    expect(
      warningText(
        "Settling the waiting drawings lets go of 2 oldest take(s) to keep at most 12 takes",
      ),
    ).toContain("放出最早的 2 个 take");
    expect(
      warningText(
        "Card node-1 made 3 drawings at once; the story waits on the first 1 and the rest stay candidates on the canvas",
      ),
    ).toContain("卡片 node-1 一次画了 3 张");
    expect(
      warningText(
        "The card carries no prompt, so the repaint has only the stretch itself to go on.",
      ),
    ).toBe("这张卡没有提示词，重绘只能依据要改的那一段本身。");
  });

  it("leaves words it does not know exactly as they came", () => {
    expect(warningText("something the canvas has never seen")).toBe(
      "something the canvas has never seen",
    );
  });
});
