import { deserialize, serialize } from "bson";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "./fixtures";
import {
  backToLauncher,
  createProject,
  forgetHome,
  forgetProjects,
  openRecent,
  projectHome,
} from "./helpers";

async function linkedNodes(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        canvas: {
          nodes: {
            id: string;
            kind: string;
            story?: unknown;
            run?: unknown;
            runDismissed?: unknown;
          }[];
        }[];
      };
    };
    return body.moka.canvas[0].nodes;
  });
}

test("duplicates become drafts and cutting a selection with a script deletes nothing", async ({
  page,
}) => {
  const home = projectHome("canvas-story-links");
  const root = join(home, "project");
  await forgetProjects();
  try {
    await page.goto("/");
    await createProject(page, root, "Link Clipboard");
    await backToLauncher(page);
    const fixture = readFileSync(join("fixtures", "canvas-story.canvas.moka"));
    const document = deserialize(fixture.subarray(4)) as {
      canvas: { viewport: { x: number; y: number; zoom: number } }[];
    };
    document.canvas[0].viewport = { x: -180, y: 270, zoom: 0.5 };
    writeFileSync(
      join(root, "canvas.moka"),
      Buffer.concat([fixture.subarray(0, 4), Buffer.from(serialize(document))]),
    );
    await openRecent(page, "Link Clipboard");
    await page
      .getByRole("button", { name: "Open with missing assets", exact: true })
      .click();

    const surface = page.getByTestId("canvas-surface");
    await expect(surface).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("production-sync")).toBeEnabled({
      timeout: 30_000,
    });
    const box = await surface.boundingBox();
    expect(box).not.toBeNull();
    await expect(async () => {
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await expect(page.getByLabel("Node title")).toHaveValue(
        "Reference image",
        { timeout: 500 },
      );
    }).toPass({ timeout: 10_000 });
    const before = await linkedNodes(page);
    await page.keyboard.press("Control+d");
    await expect
      .poll(async () => (await linkedNodes(page)).length)
      .toBe(before.length + 1);
    const duplicated = (await linkedNodes(page)).find(
      (node) => !before.some((held) => held.id === node.id),
    )!;
    expect(duplicated.story).toBeUndefined();
    expect(duplicated.run).toBeUndefined();
    expect(duplicated.runDismissed).toBeUndefined();

    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+x");
    await expect(page.locator(".toast").last()).toContainText(
      "A selection containing a script cannot be cut",
    );
    const after = await linkedNodes(page);
    expect(after.map((node) => node.id).sort()).toEqual(
      before
        .concat(duplicated)
        .map((node) => node.id)
        .sort(),
    );
    expect(after.some((node) => node.kind === "script")).toBe(true);
  } finally {
    forgetHome(home);
  }
});
