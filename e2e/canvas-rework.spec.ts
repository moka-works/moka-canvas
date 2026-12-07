import { deserialize, serialize } from "bson";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "./fixtures";
import {
  backToLauncher,
  configureWordsAndPictures,
  createProject,
  forgetProjects,
  openRecent,
  projectHome,
} from "./helpers";
import { PAINTER, PROVIDER_ORIGIN } from "./mock-provider";

interface ServedSlot {
  id: string;
  assetId?: string;
  isPrimary?: boolean;
  runId?: string;
  digest?: string;
  source?: { kind: string; tool: string; fromAssetId: string };
}

interface ServedNode {
  id: string;
  kind: string;
  title: string;
  data: Record<string, unknown>;
  run?: { digest: string };
  runDismissed?: string;
  story?: { target: { kind: string } };
}

interface Served {
  moka: {
    metadata: { revision: number };
    canvas: { id: string; nodes: ServedNode[] }[];
    stories: {
      elements: { id: string; main: { takes: { assetIds: string[] }[] } }[];
    }[];
  };
}

async function served(page: Page): Promise<Served> {
  return page.evaluate(async () => {
    const answer = await fetch("/api/v1/projects/current");
    return (await answer.json()) as unknown as Served;
  });
}

async function send(page: Page, commands: unknown[]): Promise<void> {
  const before = await served(page);
  const answer = await page.evaluate(
    async ({ revision, list }) => {
      const response = await fetch("/api/v1/projects/current/commands", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: revision, commands: list }),
      });
      return { status: response.status, body: await response.text() };
    },
    { revision: before.moka.metadata.revision, list: commands },
  );
  if (answer.status >= 300) {
    throw new Error(`writing commands: ${answer.status} ${answer.body}`);
  }
}

async function nodeOf(page: Page, nodeId: string): Promise<ServedNode> {
  const document = await served(page);
  return document.moka.canvas[0].nodes.find((held) => held.id === nodeId)!;
}

async function heroTakes(page: Page): Promise<string[][]> {
  const document = await served(page);
  const hero = document.moka.stories[0].elements.find(
    (element) => element.id === "element-hero",
  )!;
  return hero.main.takes.map((take) => take.assetIds);
}

function slotsOf(node: ServedNode): ServedSlot[] {
  return (node.data.resultSlots as ServedSlot[] | undefined) ?? [];
}

/** The story fixture, opened on its canvas, with the linked card selected. */
async function openStory(page: Page, slug: string, name: string) {
  const home = projectHome(slug);
  const root = join(home, "project");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, root, name);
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
  const entry = await page.evaluate(async (path) => {
    const answer = await fetch("/api/v1/recent-projects");
    const recents = (await answer.json()) as { name: string; path: string }[];
    return recents.find((held) => held.path === path) ?? null;
  }, root);
  await openRecent(page, entry!.name);
  await page
    .getByRole("button", { name: "Open with missing assets", exact: true })
    .click();
  await expect(page.getByTestId("canvas-surface")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("production-sync")).toBeEnabled({
    timeout: 30_000,
  });
  const node = (await served(page)).moka.canvas[0].nodes.find(
    (held) => held.story?.target.kind === "element",
  )!;
  return { root, nodeId: node.id };
}

async function reopen(page: Page, root: string): Promise<void> {
  await page.reload();
  const canvas = page.getByTestId("canvas-surface");
  const alreadyOpen = await canvas
    .waitFor({ state: "visible", timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!alreadyOpen) {
    const entry = await page.evaluate(async (path) => {
      const answer = await fetch("/api/v1/recent-projects");
      const recents = (await answer.json()) as { name: string; path: string }[];
      return recents.find((held) => held.path === path) ?? null;
    }, root);
    await openRecent(page, entry!.name);
  }
  const missing = page.getByRole("button", {
    name: "Open with missing assets",
    exact: true,
  });
  await expect(canvas.or(missing)).toBeVisible({ timeout: 20_000 });
  if (await missing.isVisible().catch(() => false)) await missing.click();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
}

async function selectLinkedCard(page: Page): Promise<void> {
  const surface = page.getByTestId("canvas-surface");
  const box = await surface.boundingBox();
  expect(box).not.toBeNull();
  await expect(async () => {
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(page.getByLabel("Node title")).toHaveValue("Reference image", {
      timeout: 500,
    });
  }).toPass({ timeout: 10_000 });
}

test("a cut becomes a candidate of the card it came from, and only a guarded choice makes it the story's take", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Rework Cut";
  const { root, nodeId } = await openStory(page, "canvas-rework-cut", name);
  const canvasId = (await served(page)).moka.canvas[0].id;
  const node = await nodeOf(page, nodeId);
  await send(page, [
    {
      type: "updateNode",
      canvasId,
      nodeId,
      patch: {
        data: {
          ...node.data,
          generation: {
            capability: "image",
            mode: "generate",
            model: PAINTER,
            prompt: "A lantern over a quiet lake.",
            inputMode: "manual",
            params: { size: "1024x1024", count: 1 },
            referenceNodeIds: [],
            updatedAt: new Date().toISOString(),
          },
        },
      },
    },
  ]);
  await reopen(page, root);
  await selectLinkedCard(page);

  // The card makes a picture, which the story takes as its own.
  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (1)")).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(async () => (await heroTakes(page)).length, { timeout: 20_000 })
    .toBe(2);
  const drawn = (await nodeOf(page, nodeId)).data.assetId as string;
  const stampBefore = (await nodeOf(page, nodeId)).run?.digest;
  expect(stampBefore, "the run stamped the card").toBeTruthy();

  // A cut of that picture is filed on the same card, as a candidate beside
  // the picture it was made from.
  await page
    .getByTestId("node-action-bar")
    .getByRole("button", { name: "Crop", exact: true })
    .click();
  const dialog = page.getByTestId("picture-tool-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByRole("button", { name: "1:1", exact: true }).click();
  await dialog.getByRole("button", { name: "Crop", exact: true }).click();
  // The dialog stays to say what was filed on the card.
  await expect(dialog).toContainText("1 candidate filed on this card", {
    timeout: 15_000,
  });
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toHaveCount(0, { timeout: 15_000 });

  await expect
    .poll(
      async () =>
        slotsOf(await nodeOf(page, nodeId)).filter(
          (slot) => slot.source !== undefined,
        ).length,
      { timeout: 20_000 },
    )
    .toBe(1);
  const afterCut = await nodeOf(page, nodeId);
  const slots = slotsOf(afterCut);
  const candidate = slots.find((slot) => slot.source !== undefined)!;
  expect(candidate.source?.kind).toBe("local");
  expect(candidate.source?.tool).toBe("crop");
  expect(candidate.source?.fromAssetId, "made from what the card shows").toBe(
    drawn,
  );
  expect(
    slots.find((slot) => slot.isPrimary)?.assetId,
    "the picture the card shows is left as it was",
  ).toBe(drawn);
  expect(afterCut.run?.digest, "and the card's stamp is untouched").toBe(
    stampBefore,
  );
  expect(
    (await heroTakes(page)).at(-1),
    "a local result never becomes the story's take by itself",
  ).toEqual([drawn]);

  // Only the guarded choice makes it the story's take.
  await page.getByTestId("local-candidate-adopt").click();
  await expect
    .poll(async () => (await heroTakes(page)).at(-1), { timeout: 20_000 })
    .toEqual([candidate.assetId]);

  // And one undo puts the story back on what it was showing.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect
    .poll(async () => (await heroTakes(page)).at(-1), { timeout: 20_000 })
    .toEqual([drawn]);
});
