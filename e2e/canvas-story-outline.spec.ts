import { join } from "node:path";
import { expect, test, type Page } from "./fixtures";
import {
  configureTextModel,
  createProject,
  forgetHome,
  forgetProjects,
  projectHome,
} from "./helpers";
import { STORYTELLER } from "./mock-provider";

async function persistedOutline(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        stories?: Array<{
          chapters: Array<{ title: string; outlineLocked?: boolean }>;
          confirmedSteps: string[];
        }>;
      };
    };
    const story = body.moka.stories?.[0];
    return {
      titles: story?.chapters.map((chapter) => chapter.title) ?? [],
      locked: story?.chapters.every(
        (chapter) => chapter.outlineLocked === true,
      ),
      confirmed: story?.confirmedSteps ?? [],
    };
  });
}

test("a canvas story reviews and accepts a mock outline without StoryPage", async ({
  page,
}) => {
  const home = projectHome("canvas-story-outline");
  await forgetProjects();
  await configureTextModel(STORYTELLER);
  try {
    await page.goto("/");
    await createProject(page, join(home, "project"), "Canvas Outline");
    await page
      .getByRole("button", { name: "New short drama", exact: true })
      .click();
    const dialog = page.getByTestId("new-short-drama-dialog");
    await dialog.getByLabel("Name").fill("Night Train");
    await dialog
      .getByLabel("Idea / premise")
      .fill("A passenger vanishes between stations on the last train.");
    await dialog.getByRole("button", { name: "Create short drama" }).click();

    const panel = page.getByTestId("script-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByLabel("Idea / premise")).toHaveValue(
      "A passenger vanishes between stations on the last train.",
    );
    await panel.getByTestId("script-generate-outline").click();

    // The model's answer is a proposal only. Nothing reaches the document and
    // no story-room page is opened while the reader inspects the additions.
    await expect(page.getByTestId("script-outline-preview")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("script-outline-diff-summary")).toContainText(
      /[1-9]\d* added/,
    );
    expect((await persistedOutline(page)).titles).toEqual([]);
    await expect(page.getByTestId("story-page")).toHaveCount(0);
    await expect(page.getByTestId("canvas-host")).toBeVisible();

    await page.getByTestId("script-outline-accept").click();
    await expect(page.getByTestId("script-outline-preview")).toHaveCount(0);
    await expect
      .poll(async () => (await persistedOutline(page)).titles)
      .toEqual(["Chapter 1", "Chapter 2"]);

    // Confirmation and locking are also native to the canvas, with no goStep.
    await page.getByTestId("story-confirm-outline").click();
    await expect
      .poll(async () => (await persistedOutline(page)).locked)
      .toBe(true);
    expect((await persistedOutline(page)).confirmed).toContain("outline");
    await expect(page.getByTestId("story-page")).toHaveCount(0);
    await expect(page.getByTestId("canvas-host")).toBeVisible();
  } finally {
    forgetHome(home);
  }
});
