import { expect, test } from "./fixtures";
import { forgetHome, openSeededStory, projectHome } from "./helpers";

test("a story imports as a linked production canvas through the real planner", async ({
  page,
}) => {
  const home = projectHome("canvas-story-projection");
  try {
    await openSeededStory(page, home, true);
    await expect(page.getByTestId("story-import-canvas")).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId("story-import-canvas").click();
    const dialog = page.getByTestId("story-import-canvas-dialog");
    await dialog
      .getByTestId("story-import-canvas-dialog-name")
      .fill("Production Board");
    await expect(
      dialog.getByRole("radio", { name: /Production canvas/ }),
    ).toBeChecked();
    await dialog.getByTestId("story-import-canvas-dialog-confirm").click();

    await expect(page.getByTestId("canvas-surface")).toBeVisible({
      timeout: 20_000,
    });
    const produced = await page.evaluate(async () => {
      const response = await fetch("/api/v1/projects/current");
      const body = (await response.json()) as {
        moka: {
          canvas: {
            id: string;
            name: string;
            storyId?: string;
            nodes: {
              kind: string;
              story?: { mode: string; storyId: string };
            }[];
          }[];
          stories: { id: string }[];
        };
      };
      const canvas = body.moka.canvas.find(
        (held) => held.name === "Production Board",
      )!;
      return {
        linked: canvas.storyId === body.moka.stories[0].id,
        script: canvas.nodes.some((node) => node.kind === "script"),
        media: canvas.nodes.filter((node) => node.kind !== "script").length,
        // Act groups are the canvas's own structure, not story targets.
        production: canvas.nodes
          .filter((node) => node.kind !== "script" && node.kind !== "group")
          .every(
            (node) =>
              node.story?.mode === "production" &&
              node.story.storyId === canvas.storyId,
          ),
      };
    });
    expect(produced.linked).toBe(true);
    expect(produced.script).toBe(true);
    expect(produced.media).toBeGreaterThan(0);
    expect(produced.production).toBe(true);
  } finally {
    forgetHome(home);
  }
});
