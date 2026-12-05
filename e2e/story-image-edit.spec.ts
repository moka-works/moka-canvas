import type { Page } from "./fixtures";
import { expect, test } from "./fixtures";
import {
  configureModels,
  forgetHome,
  forgetProjects,
  openSeededStory,
  projectHome,
} from "./helpers";
import { PAINTER, providerCalls } from "./mock-provider";

test.describe.configure({ timeout: 90_000 });

/** The first shot's drawn takes, in the order the slot keeps them. */
async function frameTakes(page: Page): Promise<string[]> {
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
    const keyframe =
      body.moka?.stories?.[0]?.chapters?.[0]?.acts?.[0]?.keyframes?.[0];
    return (keyframe?.art?.takes ?? []).map((take) => take.assetIds?.[0] ?? "");
  });
}

test("a drawn frame is edited from its own more menu", async ({ page }) => {
  const home = projectHome("story-image-edit");
  await forgetProjects();
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
  ]);
  try {
    await openSeededStory(page, home);
    const act = page.getByTestId("story-act-0");
    await expect(act.getByTestId("story-table")).toBeVisible({
      timeout: 30_000,
    });
    const before = await frameTakes(page);
    expect(before.length).toBeGreaterThan(0);

    await act.getByTestId("story-kf-more-0").locator("summary").click();
    await act.getByTestId("story-kf-slot-0-edit-image").click();
    const dialog = page.getByTestId("story-image-edit-dialog");
    await expect(dialog).toBeVisible();

    // The picture being edited stands in the dialog as the reference, and the
    // model that may carry the change is the reader's to choose.
    await expect(
      dialog.getByTestId("story-image-edit-reference"),
    ).toHaveAttribute("src", new RegExp(before.at(-1) ?? ""));
    await dialog.getByTestId("story-image-edit-model").selectOption(PAINTER);

    // Nothing is sent on empty words.
    await dialog.getByTestId("story-image-edit-send").click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Describe what to change first",
    );

    const instruction = "Turn the umbrella canopy red.";
    await dialog.getByTestId("story-image-edit-instruction").fill(instruction);
    await dialog.getByTestId("story-image-edit-send").click();
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    // The words and the picture travel as one edit ask rather than a fresh
    // drawing, and what comes back joins the place as its newest take.
    await expect
      .poll(
        async () =>
          (await providerCalls())
            .filter((call) => call.path === "/v1/images/edits")
            .at(-1)?.prompt ?? "",
        { timeout: 60_000 },
      )
      .toBe(instruction);
    await expect
      .poll(async () => (await frameTakes(page)).length, { timeout: 60_000 })
      .toBe(before.length + 1);
    const after = await frameTakes(page);
    expect(after.at(-1)).not.toBe(before.at(-1));
  } finally {
    forgetHome(home);
  }
});
