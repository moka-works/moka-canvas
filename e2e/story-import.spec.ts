import { expect, test, type Page } from "./fixtures";
import {
  configureTheWholeStudio,
  filmAct,
  forgetHome,
  forgetProjects,
  openSeededStory,
  openStoryRoom,
  projectHome,
} from "./helpers";

// The whole telling is walked in one test — five steps, every ask through a
// stand-in — which needs longer than the suite's own budget for one case.
test.describe.configure({ timeout: 90_000 });

/**
 * Taking a telling into the other two rooms.
 *
 * A whole telling is taken as far as a filmed, voiced and scored act, and then
 * handed over twice: once into a board of its own — every card naming the file
 * the shelf already holds, wired to what it was made from, carrying the ask it
 * was made with — and once into a cut of its own in the cutting room.
 */

/** What the server holds of the board this test asks for. */
async function persistedBoard(page: Page): Promise<{
  name: string;
  cards: { kind: string; title: string; assetId?: string; prompt?: string }[];
  ports: string[];
  stories: number;
}> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: {
        canvas?: {
          name?: string;
          nodes?: {
            kind?: string;
            title?: string;
            data?: {
              assetId?: string;
              generation?: { prompt?: string };
            };
          }[];
          edges?: { target?: { portId?: string } }[];
        }[];
        stories?: unknown[];
      };
    };
    const boards = body.moka?.canvas ?? [];
    const made = boards[boards.length - 1];
    return {
      name: made?.name ?? "",
      cards: (made?.nodes ?? []).map((node) => ({
        kind: node.kind ?? "",
        title: node.title ?? "",
        ...(node.data?.assetId === undefined
          ? {}
          : { assetId: node.data.assetId }),
        ...(node.data?.generation?.prompt === undefined
          ? {}
          : { prompt: node.data.generation.prompt }),
      })),
      ports: (made?.edges ?? []).map((edge) => edge.target?.portId ?? ""),
      stories: (body.moka?.stories ?? []).length,
    };
  });
}

/** What the server holds of the cut this test asks for, and of the telling. */
async function persistedCut(page: Page): Promise<{
  names: string[];
  ids: string[];
  clips: { kind?: string; assetId?: string; startMs?: number }[];
  assembled?: string;
}> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: {
        timelines?: {
          id?: string;
          name?: string;
          clips?: { kind?: string; assetId?: string; startMs?: number }[];
        }[];
        stories?: {
          edit?: { chapterCuts?: Array<{ timelineId?: string }> };
        }[];
      };
    };
    const timelines = body.moka?.timelines ?? [];
    const made = timelines[timelines.length - 1];
    const assembled =
      body.moka?.stories?.[0]?.edit?.chapterCuts?.[0]?.timelineId;
    return {
      names: timelines.map((timeline) => timeline.name ?? ""),
      ids: timelines.map((timeline) => timeline.id ?? ""),
      clips: (made?.clips ?? []).map((clip) => ({
        kind: clip.kind,
        assetId: clip.assetId,
        startMs: clip.startMs,
      })),
      ...(assembled === undefined ? {} : { assembled }),
    };
  });
}

test("a telling is imported into a board, and into a cut of its own", async ({
  page,
}) => {
  const home = projectHome("story-import");
  await forgetProjects();
  await configureTheWholeStudio();
  try {
    // The telling stands at a boarded episode whose frames are drawn; what
    // this walks is the films and sound that make it ready to hand over.
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    await filmAct(page, firstAct, 0);
    await expect(firstAct.getByTestId("story-act-video-0")).toBeVisible({
      timeout: 60_000,
    });
    await firstAct.getByTestId("story-act-voice-go-0").click();
    await expect(firstAct.getByTestId("story-act-voice-count-0")).toBeVisible({
      timeout: 60_000,
    });
    await firstAct.getByTestId("story-act-music-go-0").click();
    await expect(firstAct.getByTestId("story-act-music-0")).toBeVisible({
      timeout: 60_000,
    });

    const secondAct = page.getByTestId("story-act-1");
    await filmAct(page, secondAct, 1);
    await expect(secondAct.getByTestId("story-act-video-1")).toBeVisible({
      timeout: 60_000,
    });
    await page.getByTestId("story-confirm-storyboard").click();
    await expect(page.getByTestId("story-step-body-edit")).toBeVisible();

    // Step four's own button takes the telling into a board of its own, and it
    // stands on the board's own step: the press that settled the step walked
    // the reader on to the fifth.
    await page.getByTestId("story-step-storyboard").click();
    const before = await persistedBoard(page);
    await page.getByTestId("story-import-canvas").click();
    const ask = page.getByTestId("story-import-canvas-dialog");
    await expect(ask).toBeVisible({ timeout: 10_000 });
    await expect(ask.getByLabel("Name")).toHaveValue("Rain at Night");
    await ask.getByLabel("Name").fill("Rain at Night · board");
    await ask.getByRole("radio", { name: /Draft snapshot/ }).click();
    await ask.getByRole("button", { name: "Import to canvas" }).click();

    // The reader lands in the board that was made for them, with a tab on it.
    await expect(page.getByTestId("canvas-host")).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByTestId("canvas-tab-Rain at Night · board"),
    ).toBeVisible();
    await expect(page.locator(".canvas-tab.is-active")).toContainText(
      "Rain at Night · board",
    );

    // What the board holds is written down rather than only drawn: the cards
    // are read back from the server, once the change has landed there.
    await expect
      .poll(async () => (await persistedBoard(page)).name, { timeout: 30_000 })
      .toBe("Rain at Night · board");
    const made = await persistedBoard(page);
    expect(made.stories).toBe(before.stories);
    // The premise, the episodes, the acts and the shots are cards of words.
    expect(made.cards.map((card) => card.title)).toEqual(
      expect.arrayContaining(["Premise", "1. Chapter 1", "1.1 The platform"]),
    );
    // The drawings and the clip are the files the shelf already holds, and the
    // cards carry the ask they were made with.
    const held = made.cards.filter((card) => card.assetId !== undefined);
    expect(held.length).toBeGreaterThan(3);
    expect(held.every((card) => card.prompt !== undefined)).toBe(true);
    expect(made.cards.some((card) => card.kind === "video")).toBe(true);
    // The wires are the telling's own relations: what a card was made from,
    // and which material an ask was sent. No frame has been given a shoot
    // role, so an act's clip carries its pictures as references and the wires
    // run into the images port.
    expect(made.ports).toEqual(expect.arrayContaining(["prompt", "images"]));

    // Step five composes this episode first; the hand-over copies that cut.
    await openStoryRoom(page);
    await page.getByTestId("story-step-edit").click();
    await expect(page.getByTestId("story-step-edit-body")).toBeVisible();
    await expect(page.getByTestId("story-edit-chapter-0")).toContainText(
      "1. Chapter 1",
    );
    await page.getByTestId("story-edit-chapter-0").click();
    await page.getByTestId("story-assembly-subtitles").uncheck();
    await page.getByTestId("story-film-reassemble").click();
    await expect(page.getByTestId("story-film-freshness")).toContainText(
      "as it stands",
      { timeout: 30_000 },
    );
    await page.getByTestId("story-import-timeline").click();
    const cut = page.getByTestId("story-import-timeline-dialog");
    await expect(cut).toBeVisible({ timeout: 10_000 });
    await expect(cut.getByLabel("Name")).toHaveValue(
      "Rain at Night · Chapter 1 · cut",
    );
    await cut.getByLabel("Name").fill("Rain at Night · cut");
    await cut
      .getByRole("button", { name: "Import to the cutting room" })
      .click();

    await expect(page.getByTestId("clip-page")).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page
        .getByRole("tablist", { name: "Timelines" })
        .getByRole("tab", { name: "Rain at Night · cut" }),
    ).toHaveAttribute("aria-selected", "true");

    await expect
      .poll(async () => (await persistedCut(page)).names.at(-1), {
        timeout: 30_000,
      })
      .toBe("Rain at Night · cut");
    const handed = await persistedCut(page);
    // The episode keeps the cut step five assembled, and the hand-over is a
    // copy of it: the clip of each act, both lines read aloud inside the shots
    // they are said in, and the score under the first — no captions, since the
    // reader turned them off before composing.
    expect(handed.names).toEqual(
      expect.arrayContaining([
        "Rain at Night · Episode 1",
        "Rain at Night · cut",
      ]),
    );
    expect(handed.clips.map((clip) => clip.kind)).toEqual([
      "video",
      "video",
      "audio",
      "audio",
      "audio",
    ]);
    expect(handed.clips.map((clip) => clip.startMs)).toEqual([
      0, 1_000, 0, 3_000, 0,
    ]);
    expect(handed.assembled).toBeDefined();
    expect(handed.ids.at(-1)).not.toBe(handed.assembled);
  } finally {
    forgetHome(home);
  }
});
