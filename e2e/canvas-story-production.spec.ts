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

test.describe.configure({ timeout: 120_000 });

async function persistedBoard(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        stories?: Array<{
          chapters: Array<{
            acts: Array<{
              id: string;
              title: string;
              plan?: string;
              keyframes: Array<{
                id: string;
                title: string;
                cameraMove: string;
                dialogue: Array<{
                  speaker: string;
                  text: string;
                  tone?: string;
                }>;
              }>;
            }>;
          }>;
        }>;
      };
    };
    return body.moka.stories?.[0]?.chapters[0];
  });
}

async function persistedProduction(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        canvas: Array<{
          storyId?: string;
          nodes: Array<{
            id: string;
            kind: string;
            data: { assetId?: string };
            story?: { mode: string; target: { kind: string } };
          }>;
          groups: Array<{ groupId: string; childNodeIds: string[] }>;
        }>;
      };
    };
    const canvas = body.moka.canvas.find((held) => held.storyId !== undefined)!;
    return {
      nodes: canvas.nodes,
      groups: canvas.groups,
    };
  });
}

test("a canvas story reaches an idempotent grouped production board without StoryPage", async ({
  page,
}) => {
  const home = projectHome("canvas-story-production");
  await forgetProjects();
  await configureTextModel(STORYTELLER);
  try {
    await page.goto("/");
    await createProject(page, join(home, "project"), "Canvas Storyboard");
    await page
      .getByRole("button", { name: "New short drama", exact: true })
      .click();
    const dialog = page.getByTestId("new-short-drama-dialog");
    await dialog.getByLabel("Name").fill("Night Train");
    await dialog
      .getByLabel("Idea / premise")
      .fill("A keeper and a traveller meet on the last train.");
    await dialog.getByRole("button", { name: "Create short drama" }).click();

    // C05: the outline remains a preview until it is accepted on the canvas.
    await page.getByTestId("script-outline-chapters").fill("2");
    await page.getByTestId("script-generate-outline").click();
    await expect(page.getByTestId("script-outline-preview")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("script-outline-accept").click();
    await expect(page.getByTestId("script-chapter-title-1")).toBeVisible();

    // C06: recurring elements are ready for act cast and dialogue speakers.
    await page.getByTestId("script-area-elements").click();
    await page.getByTestId("script-elements-extract").click();
    await expect(
      page.locator(".script-element-groups .story-element"),
    ).toHaveCount(4, { timeout: 45_000 });

    await page.getByTestId("script-area-storyboard").click();
    await expect(page.getByTestId("script-board-generate-scope")).toContainText(
      "three total",
    );
    await page.getByTestId("script-board-plan-acts").click();
    await expect(page.getByTestId("script-board-preview")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("script-board-diff-summary")).toContainText(
      "Acts: 2 added",
    );
    expect((await persistedBoard(page))?.acts ?? []).toEqual([]);
    await page.getByTestId("script-board-accept").click();
    await expect(page.getByTestId("script-board-preview")).toHaveCount(0);
    await expect
      .poll(async () => (await persistedBoard(page))?.acts.length)
      .toBe(2);
    const plannedActIds = (await persistedBoard(page))!.acts.map(
      (act) => act.id,
    );

    // Storyboard generation uses the planned stable act ids and is also only a
    // proposal. Accepting it is the single write that creates the shots.
    await page.getByTestId("script-board-generate").click();
    await expect(page.getByTestId("script-board-preview")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("script-board-diff-summary")).toContainText(
      "Acts: 0 added · 2 modified · 0 deleted",
    );
    await page.getByTestId("script-board-accept").click();
    await expect(page.getByTestId("script-board-preview")).toHaveCount(0);
    await expect
      .poll(async () =>
        (await persistedBoard(page))?.acts.every(
          (act) => act.keyframes.length === 1,
        ),
      )
      .toBe(true);
    expect((await persistedBoard(page))!.acts.map((act) => act.id)).toEqual(
      plannedActIds,
    );

    const firstAct = page.getByTestId("story-act-0");
    await firstAct.getByTestId("story-kf-title-0").fill("The last warning");
    await firstAct.getByTestId("story-kf-title-0").blur();
    await firstAct.getByTestId("story-kf-move-0").selectOption("pushIn");
    await firstAct.getByTestId("story-kf-dialogue-0").click();
    await firstAct.getByTestId("story-line-add").click();
    await firstAct
      .getByTestId("story-line-role-0")
      .selectOption({ label: "Keeper" });
    await firstAct
      .getByTestId("story-line-text-0")
      .fill("The next station does not exist.");
    await firstAct.getByTestId("story-line-tone-0").fill("barely audible");
    await firstAct.getByTestId("story-line-done").click();

    await expect
      .poll(async () => (await persistedBoard(page))?.acts[0]?.keyframes[0])
      .toMatchObject({
        title: "The last warning",
        cameraMove: "pushIn",
        dialogue: [
          {
            speaker: "Keeper",
            text: "The next station does not exist.",
            tone: "barely audible",
          },
        ],
      });
    await expect(page.getByTestId("production-bar")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(async () => (await persistedProduction(page)).groups.length, {
        timeout: 30_000,
      })
      .toBe(2);
    const beforeSync = await persistedProduction(page);
    expect(
      beforeSync.nodes.filter((node) => node.story?.target.kind === "keyframe"),
    ).toHaveLength(2);
    expect(
      beforeSync.nodes.every(
        (node) => node.story === undefined || node.story.mode === "production",
      ),
    ).toBe(true);
    expect(
      beforeSync.nodes.every((node) => node.data.assetId === undefined),
    ).toBe(true);

    await page.getByTestId("production-sync").click();
    await expect(page.locator(".toast").last()).toContainText(
      "Story projection is already current",
      { timeout: 15_000 },
    );
    const afterSync = await persistedProduction(page);
    expect(afterSync.nodes.map((node) => node.id)).toEqual(
      beforeSync.nodes.map((node) => node.id),
    );
    expect(afterSync.groups).toEqual(beforeSync.groups);

    await page.getByTestId("production-stage-pictures").click();
    await expect(
      page.getByTestId("production-stage-pictures-missing"),
    ).not.toHaveText("0 missing");
    await page
      .getByTestId("production-filter-act")
      .selectOption(plannedActIds[0]);
    await expect(page.getByTestId("production-filters")).toBeVisible();
    await expect(page.getByTestId("story-page")).toHaveCount(0);
    await expect(page.getByTestId("canvas-host")).toBeVisible();
  } finally {
    forgetHome(home);
  }
});
