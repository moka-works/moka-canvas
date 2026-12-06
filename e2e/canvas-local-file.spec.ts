import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import {
  APP,
  createProject,
  persistedNodeCount,
  projectHome,
  showAssets,
} from "./helpers";

const HERE = dirname(fileURLToPath(import.meta.url));
const PICTURE = readFileSync(join(HERE, "fixtures", "lantern.png"));

interface Served {
  moka: {
    canvas: {
      nodes: {
        kind: string;
        data: { assetId?: string };
      }[];
    }[];
    resources: Record<string, { id: string; name: string }[]>;
  };
}

/** The asset a picture node holds, as the server has it. */
async function heldPicture(): Promise<{ nodes: number; name?: string }> {
  const response = await fetch(`${APP}/api/v1/projects/current`);
  const document = (await response.json()) as Served;
  const canvas = document.moka.canvas[0];
  const assets = Object.values(document.moka.resources).flat();
  const node = canvas.nodes.find((entry) => entry.kind === "image");
  const assetId = node?.data.assetId;
  return {
    nodes: canvas.nodes.length,
    name: assets.find((entry) => entry.id === assetId)?.name,
  };
}

/**
 * A picture node's own panel offers the shelf and this machine side by side.
 *
 * A file chosen from this machine is filed like any import and then takes the
 * node's place, which is the same thing the shelf's own pick would have done:
 * the card stays where it is, holding the picture instead of gaining a second
 * one beside it.
 */
test("a picture node takes a file from this computer in place", async ({
  page,
}) => {
  await page.goto("/");
  await createProject(
    page,
    join(projectHome("local-picture"), "project"),
    "Picture From This Computer",
  );

  await showAssets(page);
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "lantern.png",
    mimeType: "image/png",
    buffer: PICTURE,
  });
  await page.getByTestId("shelf-add-to-canvas").click();
  // Let the card land and take the selection before the keyboard speaks: the
  // tray's press starts a save, and Escape and select-all would otherwise race
  // the card onto the board.
  await expect
    .poll(() => persistedNodeCount(page), { timeout: 10_000 })
    .toBe(1);
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+a");
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("prompt-panel");
  await expect(panel).toBeVisible({ timeout: 10_000 });

  const bar = page.getByTestId("reference-bar");
  await expect(
    bar.getByRole("button", { name: "From assets…", exact: true }),
  ).toBeVisible();
  await expect(
    bar.getByRole("button", { name: "From this computer…", exact: true }),
  ).toBeVisible();

  await bar.getByLabel("Choose a file on this machine").setInputFiles({
    name: "replacement.png",
    mimeType: "image/png",
    buffer: PICTURE,
  });

  // The shelf gains the file, and the node on the canvas holds it.
  await expect(
    page.getByRole("button", { name: /^replacement\.png / }),
  ).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(() => heldPicture(), { timeout: 10_000 })
    .toEqual({ nodes: 1, name: "replacement.png" });
});
