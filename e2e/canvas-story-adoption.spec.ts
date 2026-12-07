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

async function currentAssetIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        stories: {
          elements: { id: string; main: { takes: { assetIds: string[] }[] } }[];
        }[];
      };
    };
    const hero = body.moka.stories[0].elements.find(
      (element) => element.id === "element-hero",
    )!;
    return hero.main.takes.at(-1)?.assetIds ?? [];
  });
}

test("a linked card adopts through the real menu and undoes in one step", async ({
  page,
}) => {
  const home = projectHome("canvas-story-adoption");
  const root = join(home, "project");
  await forgetProjects();
  try {
    await page.goto("/");
    await createProject(page, root, "Adopt UI");
    await backToLauncher(page);

    const fixture = readFileSync(join("fixtures", "canvas-story.canvas.moka"));
    const document = deserialize(fixture.subarray(4)) as {
      canvas: {
        viewport: { x: number; y: number; zoom: number };
        nodes: {
          story?: { target: { kind: string } };
          data: {
            assetId?: string;
            resultSlots?: { assetId?: string; digest?: string }[];
          };
          run?: unknown;
          runDismissed?: string;
        }[];
      }[];
    };
    const image = document.canvas[0].nodes.find(
      (node) => node.story?.target.kind === "element",
    )!;
    image.data.assetId = "asset-hero-sheet";
    // The card shows a result, and what gets adopted is the result the card
    // shows rather than a picture swapped in beside it.
    for (const slot of image.data.resultSlots ?? [])
      slot.assetId = "asset-hero-sheet";
    // This card stands for a document written before runs were stamped: its
    // picture predates input digests, so the freshness check has nothing to
    // compare and the menu adopts it as the plain card it is. Freshness rules
    // of stamped cards have their own specs; this one is about the menu and
    // its one-step undo.
    for (const slot of image.data.resultSlots ?? []) delete slot.digest;
    delete image.run;
    delete image.runDismissed;
    // Centre the linked image so the test presses the card itself, not a
    // coordinate that happens to work at one window size.
    document.canvas[0].viewport = { x: -180, y: 270, zoom: 0.5 };
    writeFileSync(
      join(root, "canvas.moka"),
      Buffer.concat([fixture.subarray(0, 4), Buffer.from(serialize(document))]),
    );
    await openRecent(page, "Adopt UI");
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
        {
          timeout: 500,
        },
      );
    }).toPass({ timeout: 10_000 });
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2, {
      button: "right",
    });
    await page
      .getByRole("menuitem", { name: "Adopt into story", exact: true })
      .click();
    await expect(page.locator(".toast").last()).toContainText(
      "Adopted into the story",
    );
    await expect
      .poll(() => currentAssetIds(page))
      .toEqual(["asset-hero-sheet"]);

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(() => currentAssetIds(page)).toEqual(["asset-hero-main"]);
  } finally {
    forgetHome(home);
  }
});
