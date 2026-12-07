import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "./fixtures";
import {
  MUSICIAN,
  PAINTER,
  SENTENCE,
  SPEAKER,
  STORYTELLER,
  VIDEOGRAPHER,
  providerCalls,
} from "./mock-provider";
import {
  configureModels,
  configureTheWholeStudio,
  createProject,
  filmAct,
  forgetHome,
  forgetProjects,
  newStory,
  openAssetsRoom,
  openRecent,
  openSeededStory,
  openStoryRoom,
  projectHome,
} from "./helpers";

// The whole telling is walked in one test — five steps, every ask through a
// stand-in — which needs longer than the suite's own budget for one case.
test.describe.configure({ timeout: 90_000 });

const { PNG } = createRequire(import.meta.url)(
  "playwright-core/lib/utilsBundle",
) as {
  PNG: {
    sync: {
      read: (bytes: Buffer) => { data: Buffer; width: number; height: number };
    };
  };
};

async function expectPreviewPainted(preview: Locator): Promise<void> {
  await expect
    .poll(async () =>
      preview.evaluate((element) => {
        const image = element as unknown as {
          complete: boolean;
          naturalWidth: number;
        };
        return image.complete && image.naturalWidth > 0;
      }),
    )
    .toBe(true);
  const picture = PNG.sync.read(await preview.screenshot());
  let coloured = 0;
  for (let at = 0; at < picture.data.length; at += 4) {
    const red = picture.data[at]!;
    const green = picture.data[at + 1]!;
    const blue = picture.data[at + 2]!;
    const brightest = Math.max(red, green, blue);
    if (brightest > 70 && brightest - Math.min(red, green, blue) > 40) {
      coloured += 1;
    }
  }
  expect(coloured / (picture.width * picture.height)).toBeGreaterThan(0.2);
}

/**
 * The fourth step: one episode's board, its frames and its clip.
 *
 * A whole telling is taken as far as the board the last step needs: the premise
 * becomes chapters, the chapters become a cast, the cast is drawn and the step
 * confirmed, and then one episode is boarded, framed, and filmed.
 */

/** What the server holds of the first story's first act. */
async function persistedBoard(page: Page): Promise<{
  acts: number;
  titles: string[];
  frames: number;
  contents: string[];
  drawn: number;
  clips: number;
  bridges: Array<{
    prompt?: string;
    durationMs?: number;
  }>;
}> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: {
        stories?: {
          chapters?: {
            acts?: {
              title?: string;
              transition?: {
                prompt?: string;
                durationMs?: number;
              };
              keyframes?: { content?: string; art?: { takes?: unknown[] } }[];
              video?: { takes?: unknown[] };
            }[];
          }[];
        }[];
      };
    };
    const acts = (body.moka?.stories?.[0]?.chapters ?? []).flatMap(
      (chapter) => chapter.acts ?? [],
    );
    return {
      acts: acts.length,
      titles: acts.map((act) => act.title ?? ""),
      frames: acts.flatMap((act) => act.keyframes ?? []).length,
      contents: acts.flatMap((act) =>
        (act.keyframes ?? []).map((keyframe) => keyframe.content ?? ""),
      ),
      drawn: acts
        .flatMap((act) => act.keyframes ?? [])
        .filter((keyframe) => (keyframe.art?.takes ?? []).length > 0).length,
      clips: acts.filter((act) => (act.video?.takes ?? []).length > 0).length,
      bridges: acts
        .filter((act) => act.transition !== undefined)
        .map((act) => act.transition ?? {}),
    };
  });
}

/**
 * The telling walked as far as its first episode's board: the premise, the
 * chapters it is told in, the cast drawn and the step confirmed, and then the
 * board written.
 *
 * The room the project opens in is passed through, because the canvas room
 * mounts dialogs the story room does not: a spec that is about the story room
 * alone enters it straight from the room picker rather than after a canvas.
 */
async function toTheBoard(
  page: Page,
  home: string,
  name: string,
  room: "Story" | "Canvas" = "Canvas",
): Promise<void> {
  await page.goto("/");
  await createProject(page, join(home, "project"), name, room);
  if (room !== "Story") await openStoryRoom(page);
  await newStory(page, "Rain at Night");

  {
    // A premise, the chapters it is told in, and the cast they hold.
    await page
      .getByTestId("story-idea-input")
      .fill("Eleven at night, and the last train stops where it should not.");
    await page.getByTestId("story-idea-duration-3").click();
    await page.getByTestId("story-confirm-idea").click();
    await expect(page.getByTestId("story-step-body-outline")).toBeVisible();
    await page.getByTestId("story-outline-start").click();
    await expect(page.locator(".story-chapter")).toHaveCount(3, {
      timeout: 30_000,
    });
    await page.getByTestId("story-confirm-outline").click();

    await page.getByTestId("story-step-elements").click();
    await page.getByTestId("story-elements-recognise").click();
    await expect(page.locator(".story-element")).toHaveCount(4, {
      timeout: 30_000,
    });

    // A character takes a second form: the card's picker manages the forms,
    // and a new form starts out made from the element's default form.
    const keeper = page.getByTestId("story-element-character-Keeper");
    await keeper
      .getByTestId("story-element-form-Keeper")
      .selectOption("__manage__");
    await page.getByTestId("story-element-form-name").fill("老年");
    await page.getByTestId("story-element-form-add").click();
    await page.getByTestId("story-element-forms-close").click();
    await expect(
      keeper.getByTestId("story-element-form-Keeper").locator("option:checked"),
    ).toHaveText("老年");
    await expect(
      keeper.getByTestId("story-element-reference-Keeper"),
    ).toContainText("Keeper");
    await expect(page.getByTestId("story-elements-counts")).toContainText(
      "3 characters",
    );

    await page.getByTestId("story-elements-draw-all").click();
    await page.getByTestId("story-bulk-draw-confirm").click();
    await expect(page.getByTestId("story-elements-views-all")).toBeEnabled({
      timeout: 60_000,
    });
    await page.getByTestId("story-elements-views-all").click();
    await page.getByTestId("story-bulk-views-confirm").click();
    // The four views have to be back before the step settles: an element drawn
    // only halfway is an element whose views are not part of the answer, and
    // the press reads the document rather than the spinners.
    await expect(
      page
        .getByTestId("story-element-character-Keeper")
        .getByTestId("story-slot-turnaround")
        .locator("img"),
    ).toBeVisible({ timeout: 60_000 });
    // The four views are filed under the character's own name and a fixed
    // suffix in the interface's language, not a generic label carrying the
    // batch's random tag.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: { resources?: { images?: { name?: string }[] } };
          };
          return (body.moka?.resources?.images ?? []).some(
            (entry) => entry.name === "Keeper turn-around",
          );
        }),
      )
      .toBe(true);

    // A form's main drawing may be made from any number of other elements'
    // pictures and files on the shelf; every one named is a chip on the row.
    await keeper.getByTestId("story-element-reference-pick-Keeper").click();
    const referencePicker = page.getByTestId("story-reference-picker");
    await expect(referencePicker).toBeVisible();
    await referencePicker
      .locator(".story-pick")
      .filter({ hasText: "Last carriage" })
      .click();
    await expect(
      keeper.getByTestId("story-element-reference-Keeper"),
    ).toContainText("Last carriage");
    // The picker stays open so another picture can be added beside it.
    await referencePicker
      .locator('[data-testid^="story-reference-asset-"]')
      .first()
      .click();
    await expect(
      keeper.getByTestId("story-reference-chip-Keeper-2"),
    ).toBeVisible();
    await referencePicker.getByRole("button", { name: "Close" }).click();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                elements?: {
                  name?: string;
                  variants?: {
                    name?: string;
                    references?: { kind?: string }[];
                  }[];
                }[];
              }[];
            };
          };
          const hero = (body.moka?.stories?.[0]?.elements ?? []).find(
            (element) => element.name === "Keeper",
          );
          return (
            hero?.variants?.find((variant) => variant.name === "老年")
              ?.references ?? []
          ).map((reference) => reference.kind);
        }),
      )
      .toEqual(["element", "element", "asset"]);

    // A chip's red dot removes just that picture, and the last one removed
    // hands the form back to "no reference".
    await keeper.getByTestId("story-reference-chip-Keeper-1").hover();
    await keeper.getByTestId("story-element-reference-remove-Keeper-1").click();
    await expect(
      keeper.getByTestId("story-reference-chip-Keeper-1"),
    ).toBeVisible();
    await expect(
      keeper.getByTestId("story-element-reference-Keeper"),
    ).not.toContainText("Last carriage");
    for (let remaining = 2; remaining > 0; remaining -= 1) {
      await keeper.getByTestId("story-reference-chip-Keeper-0").hover();
      await keeper
        .getByTestId("story-element-reference-remove-Keeper-0")
        .click();
    }
    await expect(
      keeper.getByTestId("story-element-reference-Keeper"),
    ).toContainText("None — drawn from the description alone");
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                elements?: {
                  name?: string;
                  variants?: {
                    name?: string;
                    references?: unknown[];
                  }[];
                }[];
              }[];
            };
          };
          const hero = (body.moka?.stories?.[0]?.elements ?? []).find(
            (element) => element.name === "Keeper",
          );
          return (
            hero?.variants?.find((variant) => variant.name === "老年")
              ?.references ?? []
          );
        }),
      )
      .toEqual([]);

    await page.getByTestId("story-confirm-elements").click();
    await expect(page.getByTestId("story-step-storyboard")).toBeEnabled({
      timeout: 30_000,
    });

    // Step four: the episode the room opens on is boarded.
    await page.getByTestId("story-step-storyboard").click();
    await expect(page.getByTestId("story-step-body-storyboard")).toBeVisible();
    // A step never stood on before is read from its top, not from wherever
    // the step before it happened to be scrolled to.
    await expect
      .poll(async () =>
        page
          .locator(".story-step-body")
          .evaluate(
            (body) => (body as unknown as { scrollTop: number }).scrollTop,
          ),
      )
      .toBe(0);
    await expect(page.getByTestId("story-board-empty")).toBeVisible();
    await page.getByTestId("story-board-generate").click();
  }
}

test("an episode is boarded, framed, and filmed", async ({ page }) => {
  const home = projectHome("story-storyboard");
  await forgetProjects();
  await configureTheWholeStudio();
  try {
    await toTheBoard(page, home, "Story Board");

    // Every act of the board stands on the page at once, and a row's name is
    // its place within its own act — so each card is looked at on its own.
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("story-act-1")).toBeVisible();
    await expect(firstAct.getByTestId("story-kf-0")).toBeVisible();

    // The episode says how many acts and shots it is, and each act draws its
    // pacing as one seat a shot.
    await expect(page.getByTestId("story-board-counts")).toHaveText(
      "Acts 2 · Shots 3",
    );
    await expect(firstAct.getByTestId("story-act-rhythm-0")).toBeVisible();
    await expect(firstAct.getByTestId(/^story-act-rhythm-seat-0-/)).toHaveCount(
      2,
    );

    // Every shot carries what it shows and what moves within it as two
    // separate things: the motion stands beside the still frame's ask rather
    // than among its words.
    await expect(firstAct.getByTestId("story-kf-motion-0")).toHaveValue(
      "The lamp flickers once, and rain falls through its light.",
    );
    await expect(firstAct.getByTestId("story-kf-motion-1")).toHaveValue(
      "Traveller turns from the dark platform toward the light.",
    );
    await expect(firstAct.getByTestId("story-kf-prompt-0")).not.toContainText(
      "pushIn",
    );

    // The act's cast menu puts itself away when the page around it is pressed
    // — including the blank tail of its own row, beside the names.
    await firstAct.getByTestId("story-ref-add-character").click();
    const castMenu = firstAct.getByTestId("story-ref-menu-character");
    await expect(castMenu).toBeVisible();
    const castRow = await firstAct.locator(".story-refs").first().boundingBox();
    const castCard = await firstAct.boundingBox();
    await page.mouse.click(
      castCard!.x + castCard!.width - 12,
      castRow!.y + castRow!.height / 2,
    );
    await expect(castMenu).toHaveCount(0);

    // The strip of episodes folds down to the episodes around the one being
    // boarded, so stepping to a neighbour never needs it opened again.
    await page.getByTestId("story-board-strip-fold").click();
    await expect(page.getByTestId("story-board-strip-current")).toHaveCount(0);
    await expect(page.getByTestId("story-board-chapter-0")).toBeVisible();
    await page.getByTestId("story-board-strip-fold").click();
    await expect(page.getByTestId("story-board-chapter-0")).toBeVisible();

    // The board's batches run at the count the step offers, as the cast's do:
    // the number is set here rather than inherited from another step's band.
    const parallel = page.getByTestId("story-parallel");
    await expect(parallel).toBeVisible();
    await parallel.selectOption("2");
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/ui-prefs");
          const body = (await response.json()) as { storyParallel?: number };
          return body.storyParallel;
        }),
      )
      .toBe(2);

    // An act folds at its head to take its whole table off the page: the head
    // stays where the reader left it, and unfolding brings the table back.
    await firstAct.getByTestId("story-act-fold-0").click();
    await expect(firstAct.getByTestId("story-table")).toHaveCount(0);
    await expect(firstAct.getByTestId("story-act-title-0")).toBeVisible();

    // Stepping away and back finds the act as it was left rather than unfolded.
    await page.getByTestId("story-step-outline").click();
    await expect(page.getByTestId("story-step-body-outline")).toBeVisible();
    await page.getByTestId("story-step-storyboard").click();
    await expect(page.getByTestId("story-step-body-storyboard")).toBeVisible();
    await expect(
      page.getByTestId("story-act-0").getByTestId("story-table"),
    ).toHaveCount(0);

    await firstAct.getByTestId("story-act-fold-0").click();
    await expect(firstAct.getByTestId("story-table")).toBeVisible();
    await expect(firstAct.getByTestId("story-kf-size-0")).toBeVisible();

    // The shoot role stands in the row's tools rather than under its picture.
    await expect(
      firstAct.getByTestId("story-kf-slot-0").getByTestId("story-kf-role-0"),
    ).toHaveCount(0);
    await expect(firstAct.getByTestId("story-kf-role-0")).toBeVisible();

    // The act's foot names the video model this act is filmed by, and says so
    // on the act rather than only in the step's band.
    const actModel = firstAct.getByTestId("story-act-video-model-0");
    await expect(actModel).toBeVisible();
    await actModel.selectOption({ index: 1 });
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: { acts?: { videoModel?: string }[] }[];
              }[];
            };
          };
          return (
            body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.videoModel ?? ""
          );
        }),
      )
      .not.toBe("");
    await actModel.selectOption("");

    // The pictures a shot stands on are the board's to look at: an element's
    // reference opens over the board, and the kept picture can be changed
    // rather than only drawn again.
    await expect(firstAct.getByTestId("story-kf-refs-0")).toBeVisible();
    // A character stands in a shot as its four views once they exist, not the
    // single portrait: the reference row shows the picture the ask travels
    // with.
    const drawings = await page.evaluate(async () => {
      const response = await fetch("/api/v1/projects/current");
      const body = (await response.json()) as {
        moka?: {
          stories?: {
            elements?: {
              name?: string;
              main?: { takes?: { assetIds?: string[] }[] };
              turnaround?: { takes?: { assetIds?: string[] }[] };
            }[];
          }[];
        };
      };
      const last = (slot?: { takes?: { assetIds?: string[] }[] }) =>
        slot?.takes?.at(-1)?.assetIds?.[0] ?? "";
      const keeper = (body.moka?.stories?.[0]?.elements ?? []).find(
        (element) => element.name === "Keeper",
      );
      return { main: last(keeper?.main), views: last(keeper?.turnaround) };
    });
    expect(drawings.main).not.toBe("");
    expect(drawings.views).not.toBe("");
    const castPicture = await firstAct
      .getByTestId("story-ref-view-Keeper")
      .locator("img")
      .getAttribute("src");
    expect(castPicture ?? "").toContain(drawings.views);
    expect(castPicture ?? "").not.toContain(drawings.main);
    await firstAct.getByTestId("story-ref-view-Keeper").click();
    await expect(page.getByTestId("story-picture-inspector")).toBeVisible();
    await page.getByTestId("story-inspector-edit").click();
    await expect(page.getByTestId("story-edit-dialog")).toBeVisible();
    // The dialog's words come from the catalogue rather than standing as raw
    // keys: the picture-edit copy is a section of its own.
    const editDialog = page.getByTestId("story-edit-dialog");
    await expect(editDialog.getByRole("heading")).toHaveText(
      "Fine-tune Keeper",
    );
    await expect(editDialog.getByText("What to change")).toBeVisible();
    // Nothing is on its way, so the dialog is closed from its corner rather
    // than by a cancel that has nothing to take back.
    await page.getByTestId("story-edit-close").click();
    await page.getByTestId("story-inspector-close").click();

    // A shot's reference can be switched to another form of the element; the
    // choice is written on the shot, so the next frame is drawn with it.
    await firstAct.getByTestId("story-kf-ref-0-0").click();
    await expect(page.getByTestId("story-inspector-form")).toBeVisible();
    await page
      .getByTestId("story-inspector-form")
      .selectOption({ label: "老年" });
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                elements?: {
                  name?: string;
                  id?: string;
                  variants?: { id?: string; name?: string }[];
                }[];
                chapters?: {
                  acts?: {
                    keyframes?: {
                      variantChoices?: Record<string, string>;
                    }[];
                  }[];
                }[];
              }[];
            };
          };
          const story = body.moka?.stories?.[0];
          const hero = story?.elements?.find(
            (element) => element.name === "Keeper",
          );
          const frame = story?.chapters?.[0]?.acts?.[0]?.keyframes?.[0];
          const chosen =
            hero?.id === undefined
              ? undefined
              : frame?.variantChoices?.[hero.id];
          return (
            hero?.variants?.find((variant) => variant.id === chosen)?.name ?? ""
          );
        }),
      )
      .toBe("老年");
    await page.getByTestId("story-inspector-close").click();

    // A picture taken from the shelf becomes one of the shot's references,
    // standing beside the one the board recognized.
    await firstAct.getByTestId("story-kf-ref-add-0").click();
    await firstAct.getByTestId("story-kf-ref-library-0").click();
    const shelf = page.getByTestId("story-library");
    await page.getByTestId("story-library-search").fill("no-such-picture");
    await expect(shelf.locator(".story-pick")).toHaveCount(0);
    await expect(shelf.getByText(/No asset matches/)).toBeVisible();
    await page.getByTestId("story-library-search").fill("");
    await shelf.locator(".story-pick").first().click();
    await expect(firstAct.getByTestId("story-kf-ref-0-1")).toBeVisible();

    // A reference may also come from the story's own elements, and the words
    // may name it from an @ the same way they name the cast.
    await firstAct.getByTestId("story-kf-ref-add-0").click();
    await firstAct.getByTestId("story-kf-ref-element-0").click();
    const picker = page.getByTestId("story-element-picker");
    await page.getByTestId("story-element-search").fill("Last");
    await expect(picker.locator(".story-pick")).toHaveCount(1);
    await picker
      .locator(".story-pick")
      .filter({ hasText: "Last carriage" })
      .click();
    await expect(firstAct.getByTestId("story-kf-ref-0-2")).toBeVisible();

    const words = firstAct.getByTestId("story-kf-content-0");
    await words.click();
    await words.press("End");
    await words.pressSequentially(" @Last");
    await expect(page.getByTestId("story-kf-content-0-offer")).toBeVisible();
    await page
      .getByTestId("story-kf-content-0-offer")
      .getByRole("option", { name: "Last carriage" })
      .click();
    await expect(words.locator("[data-mention-name]").last()).toHaveText(
      "Last carriage",
    );
    await words.blur();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: {
                  acts?: { keyframes?: { content?: string }[] }[];
                }[];
              }[];
            };
          };
          return (
            body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.keyframes?.[0]
              ?.content ?? ""
          );
        }),
      )
      .toContain("`Last carriage`");

    // What moves is the reader's to write too, and it is written on the shot
    // rather than folded into the picture's words.
    const motion = firstAct.getByTestId("story-kf-motion-0");
    await motion.fill("The lamp flickers and goes out.");
    await motion.blur();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: {
                  acts?: { keyframes?: { motion?: string }[] }[];
                }[];
              }[];
            };
          };
          return (
            body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.keyframes?.[0]
              ?.motion ?? ""
          );
        }),
      )
      .toBe("The lamp flickers and goes out.");

    // The cell shows the ask as it will be sent: the name the words mention
    // stands as a chip, and the picture it calls in stands under them.
    await expect(
      firstAct
        .getByTestId("story-kf-content-0")
        .locator("[data-mention-name]")
        .first(),
    ).toHaveText("Keeper");
    await expect(firstAct.getByTestId("story-kf-ref-0-0")).toBeVisible();

    // Nothing about a board is sealed: the table is editable from the moment
    // it is written, and a picture is one press away — there is no agreement
    // on the table to give first.
    await expect(firstAct.getByTestId("story-kf-size-0")).toBeEnabled();
    await expect(firstAct.getByTestId("story-kf-move-0")).toBeEnabled();
    await expect(firstAct.getByTestId("story-act-draw-0")).toBeEnabled();

    /** How wide a cell of the framing row stands, in whole pixels. */
    const widthOf = async (testId: string) => {
      const box = await firstAct.getByTestId(testId).boundingBox();
      return Math.round(box?.width ?? -1);
    };

    // One frame of the act, drawn from the cast step three settled on, while
    // its own ask is the only thing that waits on it. The act's clock names
    // the work and the model serving it, not only that something is running.
    await firstAct.getByTestId("story-kf-slot-0-generate").click();
    // Every drawing is confirmed over the words it is asked with.
    const frameAsk = page.getByTestId("story-image-prompt-dialog");
    await expect(frameAsk).toBeVisible();
    await expect(frameAsk.getByTestId("story-image-prompt-text")).toHaveValue(
      /This shot/,
    );
    await frameAsk.getByTestId("story-image-prompt-draw").click();
    const running = firstAct.getByTestId("story-act-running");
    await expect(running).toBeVisible();
    await expect(running).toContainText("Painter");
    await expect(running).toContainText("pictures");
    await expect(
      firstAct.getByTestId("story-kf-slot-0").locator("img"),
    ).toBeVisible({ timeout: 60_000 });

    // A drawn picture keeps its cell short: replacing it from the shelf or
    // this computer, and editing the shot all stand behind one More. The words
    // of the picture are confirmed when it is drawn again.
    await firstAct.getByTestId("story-kf-more-0").locator("summary").click();
    await expect(firstAct.getByTestId("story-kf-slot-0-library")).toBeVisible();
    await expect(firstAct.getByTestId("story-kf-slot-0-upload")).toBeVisible();
    await expect(firstAct.getByTestId("story-kf-image-prompt-0")).toHaveCount(
      0,
    );
    await expect(firstAct.getByTestId("story-kf-edit-0")).toBeVisible();
    await firstAct.getByTestId("story-kf-slot-0-library").click();
    await expect(page.getByTestId("story-library")).toBeVisible();
    await page
      .getByTestId("story-library")
      .getByRole("button", { name: "Close" })
      .click();

    // The frame is shown whole inside its cell rather than cropped to the
    // telling's shape: a picture is drawn at the nearest size the model offers,
    // and a preview holding only part of it sends the reader to the lightbox to
    // see what was drawn.
    await expect(
      firstAct.getByTestId("story-kf-slot-0").locator("img"),
    ).toHaveCSS("object-fit", "contain");
    await expectPreviewPainted(
      firstAct.getByTestId("story-kf-slot-0").locator("img"),
    );

    // Opening the frame shows the file the shelf holds, and its name begins
    // with where it sits on the board. The name is the reader's: it is how the
    // file is found again on the shelf, so it may be changed from here.
    await firstAct.getByTestId("story-kf-slot-0").locator("img").click();
    const frameLightbox = page.getByTestId("story-lightbox");
    await expect(frameLightbox).toBeVisible();
    const frameName = frameLightbox.getByTestId("story-lightbox-name");
    await expect(frameName).toContainText("Act 1, frame 1-");
    await frameLightbox.getByRole("button", { name: /^Rename / }).click();
    const nameField = frameLightbox.getByRole("textbox", {
      name: "File name",
    });
    await nameField.fill("Act 1 frame 1, renamed");
    await nameField.press("Enter");
    await expect(frameName).toContainText("Act 1 frame 1, renamed");
    await page.getByTestId("story-lightbox-close").click();
    await expect(page.getByTestId("story-lightbox")).toHaveCount(0);
    // The rename is written down as a shelf edit rather than only shown.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: { resources?: { images?: { name?: string }[] } };
          };
          return (body.moka?.resources?.images ?? []).some(
            (entry) => entry.name === "Act 1 frame 1, renamed",
          );
        }),
      )
      .toBe(true);

    // A drawn frame's own size must not push the attribute column aside: with
    // the picture in place the selects still hold their words whole, and the
    // frame itself stays a peek rather than widening the row.
    expect(await widthOf("story-kf-size-0")).toBeGreaterThan(80);
    expect(await widthOf("story-kf-move-0")).toBeGreaterThan(80);
    expect(await widthOf("story-kf-angle-0")).toBeGreaterThan(80);
    expect(await widthOf("story-kf-slot-0")).toBeLessThanOrEqual(160);
    await expect(
      firstAct.getByTestId("story-kf-slot-1-generate"),
    ).toBeEnabled();

    // A clip the reader already has does not wait for the frames: its two
    // sources stay open while the act's own ask is still held back.
    await expect(firstAct.getByTestId("story-act-video-go-0")).toBeDisabled();
    await firstAct.getByTestId("story-act-more-0").locator("summary").click();
    await expect(
      firstAct.getByTestId("story-act-video-library-0"),
    ).toBeEnabled();
    await expect(
      firstAct.getByTestId("story-act-video-upload-0"),
    ).toBeEnabled();
    await firstAct.getByTestId("story-act-video-library-0").click();
    await expect(page.getByTestId("story-library-empty")).toContainText(
      "no videos",
    );
    await page
      .getByTestId("story-library")
      .getByRole("button", { name: "Close" })
      .click();

    // The rest of the act at once: with every frame drawn, the act's clip is
    // one press away — the pictures are what the clip waits on, not their
    // agreements, and there is nothing per frame to agree to.
    await firstAct.getByTestId("story-act-draw-0").click();
    await expect(
      firstAct.getByTestId("story-kf-slot-1").locator("img"),
    ).toBeVisible({ timeout: 60_000 });
    await expect(firstAct.getByTestId("story-act-video-go-0")).toBeEnabled();

    // And the clip itself, which the stand-in's job hands back at once — but
    // not before the reader has seen, and may change, the whole ask that makes
    // it. What is written here is what the model is handed.
    const written = "A hand-written act: hold on the empty platform.";
    await firstAct.getByTestId("story-act-video-go-0").click();
    const askDialog = page.getByTestId("story-video-prompt-dialog");
    await expect(askDialog).toBeVisible();
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(/Shoot this act/);
    // Every shot is named at the second it opens, and the line said in one
    // stands with it rather than in a paragraph of its own.
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(
      /At 0s, camera pushIn: Rain over the platform[^\n]*The lamp flickers and goes out\.[^\n]*Keeper: "It stopped running years ago\."/,
    );
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(
      /At 3s, camera static: Traveller turns\. Traveller turns from the dark platform[^\n]*Traveller: "Then we walk\."/,
    );
    await askDialog.getByTestId("story-video-prompt-text-0").fill(written);
    await askDialog.getByTestId("story-video-prompt-send").click();
    await expect(firstAct.getByTestId("story-act-video-0")).toBeVisible({
      timeout: 60_000,
    });
    // The clip's preview leads with the name it was filed under, which begins
    // with its act, and the name is the reader's to change there too.
    await firstAct.getByTestId("story-act-video-0").click();
    const clipLightbox = page.getByTestId("story-lightbox");
    await expect(clipLightbox).toBeVisible();
    await expect(clipLightbox.getByTestId("story-lightbox-name")).toContainText(
      "Act 1-",
    );
    await expect(
      clipLightbox.getByRole("button", { name: /^Rename / }),
    ).toBeVisible();
    await page.getByTestId("story-lightbox-close").click();
    await expect(page.getByTestId("story-lightbox")).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/videos")
            .at(-1)?.prompt,
        { timeout: 30_000 },
      )
      .toBe(written);
    // The words are kept with the telling rather than only sent once.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                videoPromptOverrides?: Record<string, { prompt?: string }>;
              }[];
            };
          };
          return Object.values(
            body.moka?.stories?.[0]?.videoPromptOverrides ?? {},
          )
            .map((override) => override.prompt ?? "")
            .join("|");
        }),
      )
      .toBe(written);

    // A clip is not the last word: the ask that made it stands beside the
    // take, and asking again plays a fresh one in its place.
    const played = firstAct.getByTestId("story-act-video-0").locator("img");
    await expect(played).toHaveCSS("width", "160px");
    await expectPreviewPainted(played);
    await firstAct.getByTestId("story-act-video-0").click();
    const wasPlaying = await page
      .getByTestId("story-lightbox")
      .locator("video")
      .getAttribute("src");
    // Opening a preview is not pressing play: the clip waits for the reader.
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).not.toHaveAttribute("autoplay", "");
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveJSProperty("paused", true);
    // The trimmer is the only timeline, and its own transport really plays.
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveJSProperty("controls", false);
    await page.getByTestId("story-lightbox-toggle").click();
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveJSProperty("paused", false);
    await page.getByTestId("story-lightbox-toggle").click();
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveJSProperty("paused", true);

    // The clip on show is saved where the reader says, and the same window
    // trims what is played and what the cut will lay down.
    await page.getByTestId("story-lightbox-save").click();
    await expect(page.getByTestId("path-browser")).toBeVisible();
    await page.getByTestId("path-browser-choose").click();
    await expect(page.getByTestId("path-browser")).toHaveCount(0);

    const trimTrack = page.getByTestId("story-trim-track");
    await expect(trimTrack).toBeVisible();
    const trackBox = await trimTrack.boundingBox();
    const handleBox = await page.getByTestId("story-trim-in").boundingBox();
    if (trackBox === null || handleBox === null) {
      throw new Error("the trimmer is laid out");
    }
    await page.mouse.move(
      handleBox.x + handleBox.width / 2,
      handleBox.y + handleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      trackBox.x + trackBox.width * 0.2,
      trackBox.y + trackBox.height / 2,
      {
        steps: 8,
      },
    );
    await page.mouse.up();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: {
                  acts?: { video?: { takes?: { inMs?: number }[] } }[];
                }[];
              }[];
            };
          };
          return (
            body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.video?.takes?.at(
              -1,
            )?.inMs ?? 0
          );
        }),
      )
      .toBeGreaterThan(0);

    await page.getByTestId("story-lightbox-close").click();
    await expect(firstAct.getByTestId("story-act-video-again-0")).toHaveText(
      "Generate again",
    );
    await firstAct.getByTestId("story-act-video-again-0").click();
    // Every film press stands behind the prompt that will be sent, the
    // second one included.
    const againDialog = page.getByTestId("story-video-prompt-dialog");
    await expect(againDialog).toBeVisible();
    await againDialog.getByTestId("story-video-prompt-send").click();
    await expect(firstAct.getByTestId("story-act-video-again-0")).toBeEnabled();
    await firstAct.getByTestId("story-act-video-0").click();
    const lightboxVideo = page.getByTestId("story-lightbox").locator("video");
    await expect(lightboxVideo).not.toHaveAttribute("src", wasPlaying ?? "");
    const nowPlaying = await lightboxVideo.getAttribute("src");
    await page.getByTestId("story-lightbox-close").click();

    // Two takes are a choice, so the row that plays one also says which one:
    // every take is watched in its list, and keeping one is a press beside the
    // player, which answers clicks of its own.
    const takeOf = (url: string | null) =>
      url === null
        ? ""
        : (new URL(url, "http://localhost").pathname.split("/").pop() ?? "");
    const firstTake = takeOf(wasPlaying);
    const secondTake = takeOf(nowPlaying);
    const actActions = firstAct.locator(
      ".story-act-foot .story-act-clip-actions",
    );
    await expect(actActions).toHaveCSS("flex-direction", "column");
    // The retake, the takes to choose from, and the two sources a clip may
    // come from without being filmed stand beside one More.
    await firstAct.getByTestId("story-act-more-0").locator("summary").click();
    await expect(actActions.locator("button")).toHaveCount(4);
    await firstAct.getByTestId("story-act-video-pick-0").click();
    const archive = page.getByTestId("story-clip-picks");
    await expect(archive).toBeVisible();
    await expect(archive.locator(".story-pick-tile")).toHaveCount(2);
    await expect(
      archive.getByTestId(`story-clip-pick-${secondTake}`),
    ).toHaveClass(/is-current/);
    await archive.getByTestId(`story-clip-keep-${firstTake}`).click();
    await expect(page.getByTestId("story-clip-picks")).toHaveCount(0);
    await firstAct.getByTestId("story-act-video-0").click();
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveAttribute("src", wasPlaying ?? "");
    await page.getByTestId("story-lightbox-close").click();

    // A take no longer wanted leaves the list and the shelf with it, while the
    // take in use is not the list's to throw away.
    await firstAct.getByTestId("story-act-more-0").locator("summary").click();
    await firstAct.getByTestId("story-act-video-pick-0").click();
    await archive.getByTestId(`story-clip-pick-remove-${secondTake}`).click();
    await expect(page.getByTestId("story-pick-ask")).toBeVisible();
    await page.getByTestId("story-pick-remove-confirm").click();
    await expect(archive.locator(".story-pick-tile")).toHaveCount(1);
    await expect(
      archive.getByTestId(`story-clip-pick-remove-${firstTake}`),
    ).toHaveCount(0);
    // The removal is done when its ask is away: the files leave the shelf
    // after the document has settled, and Close would only dismiss the ask.
    await expect(page.getByTestId("story-pick-ask")).toHaveCount(0);
    await archive.getByRole("button", { name: "Close" }).click();

    // Handing the ask back to the board is a press too: the hand-written words
    // go with the tell, and the board's own words stand again.
    await firstAct.getByTestId("story-act-video-again-0").click();
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(written);
    await askDialog.getByTestId("story-video-prompt-reset-0").click();
    await askDialog.getByTestId("story-video-prompt-save").click();
    await expect(askDialog).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: { stories?: { videoPromptOverrides?: unknown }[] };
          };
          return Object.keys(
            (body.moka?.stories?.[0]?.videoPromptOverrides ?? {}) as Record<
              string,
              unknown
            >,
          ).length;
        }),
      )
      .toBe(0);

    // One act can be filmed its own way: the choice stands on its own card,
    // and switching over clips already made is a question scoped to this act.
    await firstAct.getByTestId("story-act-granularity-keyframe-0").click();
    const scoped = page.getByTestId("change-act-granularity-0");
    await expect(scoped).toBeVisible();
    await expect(scoped).toContainText("by shot");
    await page.getByTestId("change-act-granularity-0-confirm").click();
    await expect(firstAct.getByTestId("story-kf-video-0")).toBeVisible();
    await firstAct.getByTestId("story-kf-video-0").click();
    // A shot is filmed behind the same prompt the act is.
    const shotFilmDialog = page.getByTestId("story-video-prompt-dialog");
    await expect(shotFilmDialog).toBeVisible();
    await shotFilmDialog.getByTestId("story-video-prompt-send").click();
    await expect(firstAct.getByTestId("story-kf-video-again-0")).toBeVisible({
      timeout: 60_000,
    });
    const shotPreview = firstAct.getByTestId("story-kf-video-0").locator("img");
    await expect(shotPreview).toHaveCSS("width", "96px");
    await expectPreviewPainted(shotPreview);
    await firstAct.getByTestId("story-kf-video-0").click();
    await expect(
      page.getByTestId("story-lightbox").locator("video"),
    ).toHaveAttribute("src", /\/api\/v1\/projects\/current\/assets\/.+/);
    await page.getByTestId("story-lightbox-close").click();
    // The telling's default has not moved with the act beside it.
    await expect(page.getByTestId("story-granularity-act")).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // And back, from the same card, with the clip that was kept.
    await firstAct.getByTestId("story-act-granularity-act-0").click();
    await page.getByTestId("change-act-granularity-0-confirm").click();
    await expect(firstAct.getByTestId("story-act-video-again-0")).toBeVisible();

    // The fifth step's door waits on the board being finished — every act
    // framed and filmed — and the step's own press is what says what is left
    // and, once there is nothing left, what opens it.
    const secondAct = page.getByTestId("story-act-1");
    await page.getByTestId("story-confirm-storyboard").click();
    await expect(
      page.getByTestId("story-confirm-gaps-storyboard"),
    ).toContainText("1 acts have no clip yet");
    await expect(page.getByTestId("story-step-edit")).toBeDisabled();

    await secondAct.getByTestId("story-act-draw-1").click();
    await expect(
      secondAct.getByTestId("story-kf-slot-0").locator("img"),
    ).toBeVisible({ timeout: 60_000 });
    await filmAct(page, secondAct, 1);
    await expect(secondAct.getByTestId("story-act-video-1")).toBeVisible({
      timeout: 60_000,
    });

    // The step is put back where it was being read: stepping over to another
    // step and back does not strand the reader at the end of shorter work.
    const scroller = page.locator(".story-step-body");
    await scroller.evaluate((body) => {
      (body as unknown as { scrollTop: number }).scrollTop = 360;
    });
    await expect
      .poll(async () =>
        scroller.evaluate(
          (body) => (body as unknown as { scrollTop: number }).scrollTop,
        ),
      )
      .toBe(360);
    await page.getByTestId("story-step-outline").click();
    await expect(page.getByTestId("story-step-body-outline")).toBeVisible();
    await page.getByTestId("story-step-storyboard").click();
    await expect(page.getByTestId("story-step-body-storyboard")).toBeVisible();
    await expect
      .poll(async () =>
        scroller.evaluate(
          (body) => (body as unknown as { scrollTop: number }).scrollTop,
        ),
      )
      .toBe(360);

    await page.getByTestId("story-confirm-storyboard").click();
    await expect(page.getByTestId("story-step-body-edit")).toBeVisible();
    await expect(page.getByTestId("story-step-edit")).toBeEnabled();

    // The document is read back off the server, which is a flush behind the
    // window: what is asserted is what the server ends up holding.
    await expect.poll(async () => (await persistedBoard(page)).clips).toBe(2);
    const board = await persistedBoard(page);
    expect(board.acts).toBe(2);
    expect(board.frames).toBe(3);
    expect(board.drawn).toBe(3);

    // Returning from another room remounts the assistant below whichever step
    // is open. Following its transcript must not carry any of the five steps
    // to its end.
    for (const step of [
      "idea",
      "outline",
      "elements",
      "storyboard",
      "edit",
    ] as const) {
      await page.getByTestId(`story-step-${step}`).click();
      const body = page.getByTestId(`story-step-body-${step}`);
      await expect(body).toBeVisible();
      await body.evaluate((element) => {
        (element as unknown as { scrollTop: number }).scrollTop = 0;
      });
      await openAssetsRoom(page);
      await openStoryRoom(page);
      await expect(body).toBeVisible();
      await expect
        .poll(async () =>
          body.evaluate(
            (element) =>
              (element as unknown as { scrollTop: number }).scrollTop,
          ),
        )
        .toBe(0);
    }
  } finally {
    forgetHome(home);
  }
});

test("a board's folds are kept across the app being closed", async ({
  page,
}) => {
  const home = projectHome("story-fold-kept");
  await forgetProjects();
  try {
    await openSeededStory(page, home, false);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    // The strip of episodes and the first act are folded down.
    await page.getByTestId("story-board-strip-fold").click();
    await expect(page.getByTestId("story-board-strip-current")).toHaveCount(0);
    await firstAct.getByTestId("story-act-fold-0").click();
    await expect(firstAct.getByTestId("story-table")).toHaveCount(0);
    // The fold reaches the file before the app is closed.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/ui-prefs");
          const body = (await response.json()) as {
            storyActFolds?: Record<string, boolean>;
            storyStripFolds?: Record<string, boolean>;
          };
          return [
            Object.keys(body.storyActFolds ?? {}).length,
            Object.keys(body.storyStripFolds ?? {}).length,
          ];
        }),
      )
      .toEqual([1, 1]);

    // Closed and opened again, the project's board stands as it was left
    // rather than every act and every episode unfolded.
    await page.reload();
    await openRecent(page, "Story Seed", "Story");
    await page.getByTestId("story-face-stories").click();
    await page
      .locator(".story-row-name")
      .filter({ hasText: "Rain at Night" })
      .click();
    await page.getByTestId("story-face-steps").click();
    await page.getByTestId("story-step-storyboard").click();
    await expect(page.getByTestId("story-step-body-storyboard")).toBeVisible();
    const reopened = page.getByTestId("story-act-0");
    await expect(reopened).toBeVisible({ timeout: 30_000 });
    await expect(reopened.getByTestId("story-table")).toHaveCount(0);
    await expect(page.getByTestId("story-board-strip-current")).toHaveCount(0);

    // Unfolding brings both back, and the board is the reader's again.
    await page.getByTestId("story-board-strip-fold").click();
    await expect(page.getByTestId("story-board-chapter-0")).toBeVisible();
    await reopened.getByTestId("story-act-fold-0").click();
    await expect(reopened.getByTestId("story-table")).toBeVisible();
  } finally {
    forgetHome(home);
  }
});

test("a shot that needs no picture is still a moment of the clip", async ({
  page,
}) => {
  const home = projectHome("story-word-shot");
  await forgetProjects();
  await configureTheWholeStudio();
  try {
    await toTheBoard(page, home, "Word Shot");
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    // The reader closes the first shot without a picture: its words and its
    // three seconds stay on the board, and the act waits only on the frames
    // that are meant to be drawn. The choice stands behind the row's More,
    // beside the picture's own words.
    await firstAct.getByTestId("story-kf-more-0").locator("summary").click();
    await firstAct.getByTestId("story-kf-slot-0-not-needed").click();
    await expect(
      firstAct.getByTestId("story-kf-slot-0-not-needed-state"),
    ).toBeVisible();
    // The act is held to filming whole — by its own card and by the telling's
    // default — because a shot with no picture has no frame to film alone.
    await expect(
      firstAct.getByTestId("story-act-granularity-keyframe-0"),
    ).toBeDisabled();
    await expect(page.getByTestId("story-granularity-keyframe")).toBeDisabled();
    await firstAct.getByTestId("story-act-draw-0").click();
    await expect(
      firstAct.getByTestId("story-kf-slot-1").locator("img"),
    ).toBeVisible({ timeout: 60_000 });
    await expect(firstAct.getByTestId("story-act-video-go-0")).toBeEnabled();

    // The clip is filmed from the one picture there is, and its ask carries
    // the pictureless shot as a moment at its own second — words, line and
    // all — for the model to fill from the picture beside it.
    await firstAct.getByTestId("story-act-video-go-0").click();
    const dialog = page.getByTestId("story-video-prompt-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("story-video-prompt-text-0")).toHaveValue(
      /At 0s, camera pushIn: Rain over the platform, Keeper under the lamp\.[^\n]*Keeper: "It stopped running years ago\."/,
    );
    await expect(dialog.getByTestId("story-video-prompt-text-0")).toHaveValue(
      /At 3s, camera static: Traveller turns\.[^\n]*Traveller: "Then we walk\."/,
    );
    await dialog.getByTestId("story-video-prompt-send").click();
    await expect(firstAct.getByTestId("story-act-video-0")).toBeVisible({
      timeout: 60_000,
    });
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/videos")
            .at(-1)?.prompt,
        { timeout: 30_000 },
      )
      .toContain("At 0s, camera pushIn: Rain over the platform");
  } finally {
    forgetHome(home);
  }
});

/**
 * The first shot's first frame, as the server holds the pictures it has held.
 *
 * A frame may carry several takes, oldest first, and the newest is the one the
 * board shows.
 */
async function frameArtTakes(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: {
        stories?: {
          chapters?: {
            acts?: {
              keyframes?: { art?: { takes?: { assetIds?: string[] }[] } }[];
            }[];
          }[];
        }[];
      };
    };
    return (
      body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.keyframes?.[0]?.art
        ?.takes ?? []
    ).map((take) => take.assetIds?.[0] ?? "");
  });
}

test("a frame takes a picture from the shelf or this computer", async ({
  page,
}) => {
  const home = projectHome("story-frame-picture");
  await forgetProjects();
  try {
    await openSeededStory(page, home, false);
    await page.getByTestId("story-step-storyboard").click();
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    const before = await frameArtTakes(page);

    // A picture the shelf already holds is bound to the frame rather than only
    // being known to exist: the frame keeps it as its newest take.
    await firstAct.getByTestId("story-kf-more-0").locator("summary").click();
    await firstAct.getByTestId("story-kf-slot-0-library").click();
    const library = page.getByTestId("story-library");
    await expect(library).toBeVisible();
    // Anything but a picture the frame already carries proves the binding: a
    // file it never held is the one that has to be kept afresh.
    const tiles = library.locator(".story-pick");
    const shelves = await tiles.count();
    let tile = tiles.first();
    let picked = "";
    for (let at = 0; at < shelves; at += 1) {
      const candidate = tiles.nth(at);
      const id =
        (await candidate.getAttribute("data-testid"))?.replace(
          "story-library-",
          "",
        ) ?? "";
      if (id !== "" && !before.includes(id)) {
        tile = candidate;
        picked = id;
        break;
      }
    }
    expect(picked).not.toBe("");
    await tile.click();
    await expect(
      firstAct.getByTestId("story-kf-slot-0").locator("img"),
    ).toHaveAttribute("src", new RegExp(picked));
    await expect.poll(() => frameArtTakes(page)).toEqual([...before, picked]);

    // A file on this computer is filed on the shelf first and then kept here,
    // so the frame shows it and the shelf holds it under its own name.
    await firstAct.getByTestId("story-kf-slot-0-upload-input").setInputFiles({
      name: "frame.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect
      .poll(async () => (await frameArtTakes(page)).length)
      .toBe(before.length + 2);
    const taken = await frameArtTakes(page);
    const uploaded = taken.at(-1) ?? "";
    expect(uploaded).not.toBe(picked);
    await expect(
      firstAct.getByTestId("story-kf-slot-0").locator("img"),
    ).toHaveAttribute("src", new RegExp(uploaded));
    const shelved = await page.evaluate(async () => {
      const response = await fetch("/api/v1/projects/current");
      const body = (await response.json()) as {
        moka?: { resources?: { images?: { name?: string }[] } };
      };
      return (body.moka?.resources?.images ?? []).some(
        (entry) => entry.name === "frame.png",
      );
    });
    expect(shelved).toBe(true);
  } finally {
    forgetHome(home);
  }
});

test("an episode's board is rearranged by hand", async ({ page }) => {
  const home = projectHome("story-board-edit");
  await forgetProjects();
  await configureTheWholeStudio();
  try {
    await openSeededStory(page, home, false);

    // An act goes in at the seam the reader pointed at — above "The last
    // carriage", the act that stood second — and the room names it by the
    // place it took, with the act it pushed down keeping its own name.
    await expect(page.getByTestId("story-act-1")).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByTestId("story-act-1").getByTestId("story-act-title-1"),
    ).toHaveValue("The last carriage");
    await page.getByTestId("story-act-insert-1").click();
    await expect(page.getByTestId("story-act-2")).toBeVisible();
    await expect(
      page.getByTestId("story-act-1").getByTestId("story-act-title-1"),
    ).toHaveValue("Act 2");
    await expect(
      page.getByTestId("story-act-2").getByTestId("story-act-title-2"),
    ).toHaveValue("The last carriage");
    await expect.poll(async () => (await persistedBoard(page)).acts).toBe(3);

    // Moved up, the new act stands first, and the acts it passed are whole
    // where they were rather than read again.
    await page.getByTestId("story-act-up-1").click();
    await expect(
      page.getByTestId("story-act-0").getByTestId("story-act-title-0"),
    ).toHaveValue("Act 2");
    await expect(
      page.getByTestId("story-act-1").getByTestId("story-act-title-1"),
    ).toHaveValue("The platform");

    // Taken out again, once the reader has answered the question: what leaves
    // is the act, and the acts around it close up.
    await page.getByTestId("story-act-remove-0").click();
    const asked = page.getByTestId("remove-act");
    await expect(asked).toContainText("Act 2");
    await page.getByTestId("remove-act-confirm").click();
    await expect(page.getByTestId("story-act-1")).toBeVisible();
    await expect(page.getByTestId("story-act-2")).toHaveCount(0);

    // A shot is inserted above the row it belongs above and then moved: the
    // board is the reader's to order, not only to fill in.
    const firstAct = page.getByTestId("story-act-0");
    await firstAct.getByTestId("story-kf-insert-0").click();
    await expect.poll(async () => (await persistedBoard(page)).frames).toBe(4);
    // The shot nobody has written into yet is the one that moved: the shot it
    // was inserted above is the act's first again, and its words are its own.
    await firstAct.getByTestId("story-kf-down-0").click();
    await expect
      .poll(async () => (await persistedBoard(page)).contents)
      .toEqual([
        "Rain over the platform, `Keeper` under the lamp.",
        "",
        "`Traveller` turns.",
        "The `Old ticket` is held up to the light.",
      ]);

    // A shot is copied whole beneath itself: the same words stand in the row
    // below, and the shot that stood after it closes up behind the copy.
    await firstAct.getByTestId("story-kf-copy-0").click();
    await expect.poll(async () => (await persistedBoard(page)).frames).toBe(5);
    await expect
      .poll(async () => (await persistedBoard(page)).contents)
      .toEqual([
        "Rain over the platform, `Keeper` under the lamp.",
        "Rain over the platform, `Keeper` under the lamp.",
        "",
        "`Traveller` turns.",
        "The `Old ticket` is held up to the light.",
      ]);
    await firstAct.getByTestId("story-kf-remove-1").click();
    await expect.poll(async () => (await persistedBoard(page)).frames).toBe(4);

    // What the server ends up holding: two acts, four shots, none of them
    // drawn — nobody asked for a picture in any of this.
    const board = await persistedBoard(page);
    expect(board.acts).toBe(2);
    expect(board.titles).toEqual(["The platform", "The last carriage"]);
    expect(board.frames).toBe(4);
    expect(board.drawn).toBe(0);

    // A long act is cut in two at the seam between two of its shots: the
    // shots keep the acts they were written into, and the second half says
    // what it is. The words that describe the act whole stay with the first
    // half; the second is a new act with nothing said about it yet.
    const summary = "She waits under the one lamp still burning.";
    await expect(page.getByTestId("story-act-summary-0")).toHaveValue(summary);
    await firstAct.getByTestId("story-kf-split-1").click();
    await expect(page.getByTestId("story-act-2")).toBeVisible();
    await expect.poll(async () => (await persistedBoard(page)).acts).toBe(3);
    await expect(
      page.getByTestId("story-act-1").getByTestId("story-act-title-1"),
    ).toHaveValue("The platform (cont.)");
    await expect(page.getByTestId("story-act-summary-0")).toHaveValue(summary);
    await expect(page.getByTestId("story-act-summary-1")).toHaveValue("");

    // The two halves are joined back at the same seam, one act again — and the
    // description is said once rather than written over itself.
    await page.getByTestId("story-act-merge-1").click();
    await expect(page.getByTestId("story-act-2")).toHaveCount(0);
    await expect.poll(async () => (await persistedBoard(page)).acts).toBe(2);
    await expect(
      page.getByTestId("story-act-0").getByTestId("story-act-title-0"),
    ).toHaveValue("The platform");
    await expect(page.getByTestId("story-act-summary-0")).toHaveValue(summary);

    // A bridge stands between the two acts, waiting for the ends it is filmed
    // between: neither act has been drawn in this telling.
    await page.getByTestId("story-act-transition-1").click();
    const transition = page.getByTestId("story-transition-1");
    await expect(transition).toBeVisible();
    await expect
      .poll(async () => (await persistedBoard(page)).bridges)
      .toEqual([{ prompt: "", durationMs: 3_000 }]);
    await expect(
      transition.getByTestId("story-transition-video-go-1"),
    ).toBeDisabled();
    await expect(
      transition.getByTestId("story-transition-missing-1"),
    ).toContainText("ending frame");

    // The ends are the neighbours' own clips, and this telling has filmed
    // none: the card says which end it is short of rather than offering a
    // bridge it cannot take.
    await expect(
      transition.getByTestId("story-transition-missing-1"),
    ).toContainText("no clip");

    await transition
      .getByTestId("story-transition-prompt-1")
      .fill("Fade through the dark");
    await transition.getByTestId("story-transition-prompt-1").press("Tab");
    await transition.getByTestId("story-transition-seconds-1").fill("4");
    await transition.getByTestId("story-transition-seconds-1").press("Tab");
    await expect
      .poll(async () => (await persistedBoard(page)).bridges)
      .toEqual([
        {
          prompt: "Fade through the dark",
          durationMs: 4_000,
        },
      ]);

    // Taken away again, the two acts close up.
    await transition.getByTestId("story-transition-remove-1").click();
    await expect(page.getByTestId("story-transition-1")).toHaveCount(0);
    await expect.poll(async () => (await persistedBoard(page)).acts).toBe(2);
  } finally {
    forgetHome(home);
  }
});

/**
 * A clip's words, rewritten for the model's contract before they are sent.
 *
 * The video model speaks a protocol that declares a prompt contract, so the
 * press that films stands behind the dialog: the words as the board wrote
 * them are shown whole, the text model may be asked to rewrite them, what it
 * writes lands back in the field, and only the reader's own press sends.
 */
test("a clip's words are rewritten for the model's contract before it is filmed", async ({
  page,
}) => {
  const home = projectHome("story-prompt-rewrite");
  await forgetProjects();
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
    { id: "understudy", capability: "text", alias: "Understudy" },
    {
      id: VIDEOGRAPHER,
      capability: "video",
      alias: "Videographer",
      converter: "openaiH3",
    },
    { id: SPEAKER, capability: "speech", alias: "Speaker" },
    {
      id: MUSICIAN,
      capability: "music",
      alias: "Musician",
      converter: "bailianMusic",
    },
  ]);
  try {
    // A telling already boarded and drawn: what this checks is the ask that
    // stands in front of the film, not the walk to the board.
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    await expect(firstAct.getByTestId("story-act-video-go-0")).toBeEnabled();

    // The press films nothing yet: the words stand in front of it.
    await firstAct.getByTestId("story-act-video-go-0").click();
    const askDialog = page.getByTestId("story-video-prompt-dialog");
    await expect(askDialog).toBeVisible();
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(/Shoot this act/);

    // The rewrite is asked of the step's own text model until the reader names
    // another for this place.
    const rewriteModel = askDialog.getByTestId("story-video-prompt-model");
    await expect(rewriteModel).toHaveValue("");
    await rewriteModel.selectOption("understudy");

    // One ask of the chosen text model, and what it wrote is in the field.
    await askDialog
      .getByTestId("story-video-prompt-requirement")
      .fill("Keep the bus stop in the background.");
    await askDialog.getByTestId("story-video-prompt-rewrite").click();
    await expect(
      askDialog.getByTestId("story-video-prompt-text-0"),
    ).toHaveValue(SENTENCE, { timeout: 30_000 });
    // What the reader asked of the rewrite travels with the ask itself.
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/chat/completions")
            .at(-1)?.prompt ?? "",
        { timeout: 30_000 },
      )
      .toContain("Keep the bus stop in the background.");
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/chat/completions")
            .at(-1)?.model,
        { timeout: 30_000 },
      )
      .toBe("understudy");
    // The stand-in's answer dropped both lines the act says, and the dialog
    // names them rather than letting the loss travel.
    await expect(
      askDialog.getByTestId("story-video-prompt-issues"),
    ).toContainText("It stopped running years ago.");

    // The reader's own press is what sends, and it sends the words shown.
    await askDialog.getByTestId("story-video-prompt-send").click();
    await expect(firstAct.getByTestId("story-act-video-0")).toBeVisible({
      timeout: 60_000,
    });
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/videos")
            .at(-1)?.prompt,
        { timeout: 30_000 },
      )
      .toBe(SENTENCE);

    // A shot the reader empties keeps its empty list: what the act's cast
    // stands in for is not put back in the place of it, and the document says
    // so to the server rather than dropping the answer.
    const refs = firstAct.getByTestId("story-kf-refs-0");
    const kept = await refs.locator(".story-ref-item").count();
    expect(kept).toBeGreaterThan(0);
    for (let taken = 0; taken < kept; taken += 1) {
      await firstAct.getByTestId("story-kf-ref-remove-0-0").click();
    }
    await expect(refs.locator(".story-ref-item")).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: {
                  acts?: { keyframes?: { references?: unknown[] }[] }[];
                }[];
              }[];
            };
          };
          return body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]
            ?.keyframes?.[0]?.references;
        }),
      )
      .toEqual([]);
  } finally {
    forgetHome(home);
  }
});

/**
 * A picture's words, rewritten for the model's contract before they are drawn.
 *
 * The image model speaks a protocol that declares a prompt contract, so the
 * dialog shows the whole ask, the text model may be asked to rewrite it, what
 * it writes lands back in the field, and the reader's own press draws.
 */
test("a picture's words are rewritten for the model's contract before it is drawn", async ({
  page,
}) => {
  const home = projectHome("story-image-prompt-rewrite");
  await forgetProjects();
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
  ]);
  try {
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    // Drawing the frame again is the door the words are confirmed through.
    await firstAct.getByTestId("story-kf-slot-0-again").click();
    const dialog = page.getByTestId("story-image-prompt-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("story-image-prompt-text")).toHaveValue(
      /This shot/,
    );

    await dialog
      .getByTestId("story-image-prompt-requirement")
      .fill("Keep the umbrella in shot.");
    await dialog.getByTestId("story-image-prompt-rewrite").click();
    await expect(dialog.getByTestId("story-image-prompt-text")).toHaveValue(
      SENTENCE,
      { timeout: 30_000 },
    );

    // What the reader asked of the rewrite travels with the ask itself.
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path.includes("chat"))
            .at(-1)?.prompt ?? "",
        { timeout: 30_000 },
      )
      .toContain("Keep the umbrella in shot.");

    // Nothing is drawn until the reader presses the button over the words.
    await dialog.getByTestId("story-image-prompt-draw").click();
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path.startsWith("/v1/images/"))
            .at(-1)?.prompt,
        { timeout: 60_000 },
      )
      .toBe(SENTENCE);
  } finally {
    forgetHome(home);
  }
});

/**
 * A rewrite on its way belongs to the place, not to the dialog: the corner's
 * ✕ closes over it without taking it back, and cancel — offered only while it
 * is on its way — is what takes it back.
 */
test("a clip's rewrite is taken back on cancel, not on closing the dialog", async ({
  page,
}) => {
  const home = projectHome("story-prompt-rewrite-cancel");
  await forgetProjects();
  await configureModels([
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
    {
      id: VIDEOGRAPHER,
      capability: "video",
      alias: "Videographer",
      converter: "openaiH3",
    },
  ]);
  try {
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    await firstAct.getByTestId("story-act-video-go-0").click();
    const dialog = page.getByTestId("story-video-prompt-dialog");
    await expect(dialog).toBeVisible();

    // Nothing is on its way, so there is nothing to take back.
    await expect(dialog.getByTestId("story-video-prompt-cancel")).toHaveCount(
      0,
    );

    // Words the stand-in holds on their way, so the rewrite is still out
    // while the dialog is closed and opened again.
    await dialog
      .getByTestId("story-video-prompt-text-0")
      .fill("Hold the lantern. [hold]");
    await dialog.getByTestId("story-video-prompt-rewrite").click();
    await expect(dialog.getByTestId("story-video-prompt-cancel")).toBeVisible();
    await expect(
      dialog.getByTestId("story-video-prompt-rewrite"),
    ).toBeDisabled();

    // The corner closes over the ask without taking it back.
    await dialog.getByTestId("story-video-prompt-close").click();
    await expect(dialog).toHaveCount(0);
    await firstAct.getByTestId("story-act-video-go-0").click();
    await expect(dialog.getByTestId("story-video-prompt-rewrite")).toHaveText(
      "Rewriting…",
    );
    await expect(dialog.getByTestId("story-video-prompt-cancel")).toBeVisible();

    // Cancel takes the ask back: the words the reader had stay, and the
    // place is open to being asked again.
    await dialog.getByTestId("story-video-prompt-cancel").click();
    await expect(dialog.getByTestId("story-video-prompt-cancel")).toHaveCount(
      0,
    );
    await expect(
      dialog.getByTestId("story-video-prompt-rewrite"),
    ).toBeEnabled();
    await expect(dialog.getByTestId("story-video-prompt-text-0")).toHaveValue(
      "Hold the lantern. [hold]",
    );

    // The answer the cancelled ask would have written lands for nobody.
    await page.waitForTimeout(3_000);
    await expect(dialog.getByTestId("story-video-prompt-text-0")).toHaveValue(
      "Hold the lantern. [hold]",
    );
  } finally {
    forgetHome(home);
  }
});

/**
 * A picture's rewrite, gone on after the dialog is closed: clicking outside
 * puts the words aside without taking the ask back, the answer lands with the
 * dialog closed or open, and cancel is what takes a second ask back.
 */
test("a picture's rewrite goes on after the dialog is closed, and is taken back on cancel", async ({
  page,
}) => {
  const home = projectHome("story-image-prompt-rewrite-cancel");
  await forgetProjects();
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
  ]);
  try {
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    const openDialog = async () => {
      await firstAct.getByTestId("story-kf-slot-0-again").click();
      const dialog = page.getByTestId("story-image-prompt-dialog");
      await expect(dialog).toBeVisible();
      return dialog;
    };

    let dialog = await openDialog();
    await expect(dialog.getByTestId("story-image-prompt-cancel")).toHaveCount(
      0,
    );
    await dialog
      .getByTestId("story-image-prompt-text")
      .fill("A still frame of the lantern. [hold]");
    await dialog.getByTestId("story-image-prompt-rewrite").click();
    await expect(dialog.getByTestId("story-image-prompt-cancel")).toBeVisible();

    // Clicking outside closes the dialog without taking the ask back.
    await page.mouse.click(10, 10);
    await expect(dialog).toHaveCount(0);

    // Opened again, the rewrite is still on its way — and lands without
    // another press, the words the ask wrote read straight from the session.
    dialog = await openDialog();
    await expect(dialog.getByTestId("story-image-prompt-rewrite")).toHaveText(
      "Rewriting…",
    );
    await expect(dialog.getByTestId("story-image-prompt-text")).toHaveValue(
      SENTENCE,
      { timeout: 30_000 },
    );
    await expect(dialog.getByTestId("story-image-prompt-cancel")).toHaveCount(
      0,
    );

    // A second ask, taken back on cancel: the words stay as they stand, and
    // the answer the cancelled ask would have written lands for nobody.
    await dialog
      .getByTestId("story-image-prompt-text")
      .fill("A still frame of the lantern. [hold]");
    await dialog.getByTestId("story-image-prompt-rewrite").click();
    await expect(dialog.getByTestId("story-image-prompt-cancel")).toBeVisible();
    await dialog.getByTestId("story-image-prompt-cancel").click();
    await expect(dialog.getByTestId("story-image-prompt-cancel")).toHaveCount(
      0,
    );
    await expect(
      dialog.getByTestId("story-image-prompt-rewrite"),
    ).toBeEnabled();
    await page.waitForTimeout(3_000);
    await expect(dialog.getByTestId("story-image-prompt-text")).toHaveValue(
      "A still frame of the lantern. [hold]",
    );
  } finally {
    forgetHome(home);
  }
});

/**
 * A bulk press films a set of takes and leaves the choice on the card.
 *
 * The seed's act is one drawing short of a clip; the board's own press
 * finishes the picture, and the clips are asked for as a set of two.
 */
test("a bulk press films a set of takes and offers the choice", async ({
  page,
}) => {
  const home = projectHome("story-bulk-film");
  await forgetProjects();
  await configureTheWholeStudio();
  try {
    await openSeededStory(page, home);
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    // Every picture has to stand before the act is a clip the press offers:
    // the board's own drawing press finishes the one still missing.
    const draw = page.getByTestId("story-board-draw-missing");
    if ((await draw.count()) > 0) {
      await draw.click();
      await expect(draw).toHaveCount(0, { timeout: 60_000 });
    }

    const film = page.getByTestId("story-board-film-missing");
    await expect(film).toBeVisible();
    await page.getByTestId("story-board-film-missing-count").selectOption("2");
    await film.click();

    // Two takes come home and the preview itself opens their choice, with no
    // second button standing between the reader and the clips.
    const choice = firstAct.getByTestId("story-act-video-0");
    await expect(choice).toHaveAttribute("aria-label", "Choose main clip (2)", {
      timeout: 90_000,
    });
    await expect(page.getByTestId("story-act-main-clip-0")).toHaveCount(0);
    await expect(firstAct.getByTestId("story-act-video-again-0")).toBeVisible();

    await choice.click();
    const picks = page.getByTestId("story-clip-picks");
    await expect(picks).toBeVisible();
    await expect(picks.locator(".story-pick-tile")).toHaveCount(2);
    await picks.locator(".story-pick-keep").first().click();
    await expect(picks).toHaveCount(0);

    // The choice is settled and the other take is still there to come back
    // to, which is what asking for a set is for.
    await expect(choice).toHaveAttribute("aria-label", "Play this clip");
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: {
              stories?: {
                chapters?: { acts?: { video?: { takes?: unknown[] } }[] }[];
              }[];
            };
          };
          return (
            body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.video?.takes
              ?.length ?? 0
          );
        }),
      )
      .toBe(2);
  } finally {
    forgetHome(home);
  }
});

test("a clip prompt films its chosen count over fast and slow models", async ({
  page,
}) => {
  const home = projectHome("story-prompt-film-set");
  await forgetProjects();
  await configureTheWholeStudio();
  await configureModels([
    { id: VIDEOGRAPHER, capability: "video", alias: "Videographer" },
    {
      id: "slow-videographer",
      capability: "video",
      alias: "Slow Videographer",
    },
  ]);
  try {
    await openSeededStory(page, home);
    await page.getByTestId("story-model-video-toggle").click();
    await page.getByTestId(`story-model-video-option-${VIDEOGRAPHER}`).check();
    await page
      .getByTestId("story-model-video-option-slow-videographer")
      .check();
    const firstAct = page.getByTestId("story-act-0");
    const draw = page.getByTestId("story-board-draw-missing");
    if ((await draw.count()) > 0) {
      await draw.click();
      await expect(draw).toHaveCount(0, { timeout: 60_000 });
    }

    await firstAct.getByTestId("story-act-video-go-0").click();
    const dialog = page.getByTestId("story-video-prompt-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("story-video-prompt-count").selectOption("2");
    await dialog.getByTestId("story-video-prompt-send").click();

    const choice = firstAct.getByTestId("story-act-video-0");
    await expect(choice).toHaveAttribute("aria-label", "Choose main clip (2)", {
      timeout: 90_000,
    });
    const filmmakers = new Set(
      (await providerCalls())
        .filter((call) => call.path === "/v1/videos" && call.model !== "")
        .map((call) => call.model),
    );
    expect(filmmakers).toEqual(new Set([VIDEOGRAPHER, "slow-videographer"]));
    await choice.click();
    await expect(page.getByTestId("story-clip-picks")).toBeVisible();
    await expect(
      page.getByTestId("story-clip-picks").locator(".story-pick-tile"),
    ).toHaveCount(2);
  } finally {
    forgetHome(home);
  }
});

test("an element's enlarged picture keeps its file name and can be renamed", async ({
  page,
}) => {
  const home = projectHome("story-element-picture-name");
  await forgetProjects();
  try {
    await openSeededStory(page, home);
    await page.getByTestId("story-step-storyboard").click();
    const firstAct = page.getByTestId("story-act-0");
    await expect(firstAct.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });

    // What the enlarged picture is, as the shelf holds it: the same file name
    // the board's own lightbox shows.
    const picture = await page.evaluate(async () => {
      const response = await fetch("/api/v1/projects/current");
      const body = (await response.json()) as {
        moka?: {
          resources?: { images?: { id?: string; name?: string }[] };
          stories?: {
            elements?: {
              name?: string;
              main?: { takes?: { assetIds?: string[] }[] };
            }[];
          }[];
        };
      };
      const keeper = (body.moka?.stories?.[0]?.elements ?? []).find(
        (element) => element.name === "Keeper",
      );
      const file = keeper?.main?.takes?.at(-1)?.assetIds?.[0] ?? "";
      const entry = (body.moka?.resources?.images ?? []).find(
        (image) => image.id === file,
      );
      return { file, name: entry?.name ?? "" };
    });
    expect(picture.name).not.toBe("");

    await firstAct.getByTestId("story-ref-view-Keeper").click();
    const inspector = page.getByTestId("story-picture-inspector");
    await expect(inspector).toBeVisible();
    const name = inspector.getByTestId("story-inspector-picture-name");
    await expect(name).toContainText(picture.name);
    await name.getByRole("button", { name: /^Rename / }).click();
    const field = inspector.getByRole("textbox", { name: "File name" });
    await field.fill("Keeper portrait, renamed");
    await field.press("Enter");
    await expect(name).toContainText("Keeper portrait, renamed");

    // The rename is written down as a shelf edit rather than only shown.
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const response = await fetch("/api/v1/projects/current");
          const body = (await response.json()) as {
            moka?: { resources?: { images?: { name?: string }[] } };
          };
          return (body.moka?.resources?.images ?? []).some(
            (entry) => entry.name === "Keeper portrait, renamed",
          );
        }),
      )
      .toBe(true);
  } finally {
    forgetHome(home);
  }
});
