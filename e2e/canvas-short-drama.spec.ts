import { join } from "node:path";
import { expect, test } from "./fixtures";
import { createProject, persistedStoryNames, projectHome } from "./helpers";

interface ProductionDocument {
  stories?: {
    id: string;
    name: string;
    brief: { idea: string; aspect: string };
  }[];
  canvas: {
    id: string;
    name: string;
    storyId?: string;
    nodes: { kind: string }[];
  }[];
}

async function productionDocument(page: Parameters<typeof createProject>[0]) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    return (await response.json()) as { moka: ProductionDocument };
  });
}

test("a short drama is created, undone, redone and edited on its canvas", async ({
  page,
}) => {
  await page.goto("/");
  await createProject(
    page,
    join(projectHome("short-drama"), "project"),
    "Canvas Production",
  );

  await page
    .getByRole("button", { name: "New short drama", exact: true })
    .click();
  const dialog = page.getByTestId("new-short-drama-dialog");
  await dialog.getByLabel("Name").fill("Night Train");
  await dialog
    .getByLabel("Idea / premise")
    .fill("A passenger vanishes between stations");
  await dialog.getByRole("button", { name: "Create short drama" }).click();

  const panel = page.getByTestId("script-panel");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("script-empty")).toBeVisible();
  await expect(panel.getByLabel("Idea / premise")).toHaveValue(
    "A passenger vanishes between stations",
  );
  await expect(page.getByRole("button", { name: /Run this node/ })).toHaveCount(
    0,
  );
  await expect.poll(() => persistedStoryNames(page)).toEqual(["Night Train"]);

  // The toolbar's first undo is the creation itself, not an openCanvas boundary.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => persistedStoryNames(page)).toEqual([]);
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect.poll(() => persistedStoryNames(page)).toEqual(["Night Train"]);

  // Redo restored the document. Open its row, then exercise the keyboard path.
  await page.getByRole("button", { name: "Night Train", exact: true }).click();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();

  await panel.getByLabel("Story name").fill("Last Stop");
  await panel.getByLabel("Story name").press("Tab");
  await panel.getByLabel("Idea / premise").fill("The last train has no driver");
  await panel.getByLabel("Idea / premise").press("Tab");
  await panel.getByLabel("Aspect ratio").selectOption("9:16");
  await expect.poll(() => persistedStoryNames(page)).toEqual(["Last Stop"]);
  await expect
    .poll(async () => {
      const document = await productionDocument(page);
      const story = document.moka.stories?.find(
        (held) => held.name === "Last Stop",
      );
      const canvas = document.moka.canvas.find(
        (held) => held.name === "Night Train",
      );
      return {
        idea: story?.brief.idea,
        aspect: story?.brief.aspect,
        linked: canvas?.storyId === story?.id,
        script: canvas?.nodes.length === 1 && canvas.nodes[0].kind === "script",
      };
    })
    .toEqual({
      idea: "The last train has no driver",
      aspect: "9:16",
      linked: true,
      script: true,
    });
});
