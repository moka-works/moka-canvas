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
import { PAINTER, PROVIDER_ORIGIN, providerCalls } from "./mock-provider";

interface ServedNode {
  id: string;
  kind: string;
  title: string;
  data: Record<string, unknown>;
  story?: { target: { kind: string }; mode?: string };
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

/** The takes the hero element is keeping, oldest first. */
async function heroTakes(page: Page): Promise<string[][]> {
  const document = await served(page);
  const hero = document.moka.stories[0].elements.find(
    (element) => element.id === "element-hero",
  )!;
  return hero.main.takes.map((take) => take.assetIds);
}

/** The hero element's waiting drawings, in the order the story lists them. */
async function heroPending(page: Page): Promise<string[][] | null> {
  return page.evaluate(async () => {
    const answer = await fetch("/api/v1/projects/current");
    const document = (await answer.json()) as {
      moka: {
        stories: {
          elements: {
            id: string;
            main: { pending?: { takes: { assetIds: string[] }[] } };
          }[];
        }[];
      };
    };
    const hero = document.moka.stories[0].elements.find(
      (element) => element.id === "element-hero",
    )!;
    const waiting = hero.main.pending;
    return waiting === undefined
      ? null
      : waiting.takes.map((take) => take.assetIds);
  });
}

/** What the run that just ended recorded about filing its result. */
async function lastArchiveOutcome(
  page: Page,
): Promise<{ archived: boolean; error: string | null } | null> {
  return page.evaluate(async () => {
    const answer = await fetch("/api/v1/projects/current/runs");
    const runs = (await answer.json()) as {
      steps: { archived?: boolean; archiveError?: string | null }[];
    }[];
    const step = runs[0]?.steps.at(-1);
    if (!step || step.archived === undefined) return null;
    return {
      archived: step.archived,
      error: step.archiveError ?? null,
    };
  });
}

/**
 * A project holding the story fixture, opened on its canvas.
 *
 * The linked picture card is the one this file is about: it stands for the
 * hero element's main picture, and it is already linked for production.
 */
async function openStory(
  page: Page,
  slug: string,
  name: string,
): Promise<{ nodeId: string; root: string }> {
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
  await openRecent(page, name);
  await page
    .getByRole("button", { name: "Open with missing assets", exact: true })
    .click();
  const surface = page.getByTestId("canvas-surface");
  await expect(surface).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("production-sync")).toBeEnabled({
    timeout: 30_000,
  });
  const node = (await served(page)).moka.canvas[0].nodes.find(
    (held) => held.story?.target.kind === "element",
  )!;
  return { nodeId: node.id, root };
}

/** Gives the linked card a spec that asks for `count` pictures. */
async function askForPictures(
  page: Page,
  nodeId: string,
  count: number,
): Promise<void> {
  const document = await served(page);
  const canvasId = document.moka.canvas[0].id;
  const node = document.moka.canvas[0].nodes.find(
    (held) => held.id === nodeId,
  )!;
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
            params: { size: "1024x1024", count },
            referenceNodeIds: [],
            updatedAt: new Date().toISOString(),
          },
        },
      },
    },
  ]);
}

async function reopen(page: Page, root: string): Promise<void> {
  await page.reload();
  const canvas = page.getByTestId("canvas-surface");
  // A reload may come back into the project that was open rather than onto
  // the launcher, so the canvas is waited for first and the recent list is
  // only asked for when it is not there.
  const alreadyOpen = await canvas
    .waitFor({ state: "visible", timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!alreadyOpen) {
    // The fixture carries its own project metadata, so once it has been opened
    // the recent entry is named after the fixture rather than after the name
    // this project was created with. The path is what still identifies it.
    const entry = await page.evaluate(async (path) => {
      const answer = await fetch("/api/v1/recent-projects");
      const recents = (await answer.json()) as { name: string; path: string }[];
      return recents.find((held) => held.path === path) ?? null;
    }, root);
    if (entry === null) {
      throw new Error(`no recent project at ${root}`);
    }
    await openRecent(page, entry.name);
  }
  const missing = page.getByRole("button", {
    name: "Open with missing assets",
    exact: true,
  });
  // The question about missing assets comes up on its own time, so whichever
  // of the two arrives first is waited for rather than asked about at once.
  await expect(canvas.or(missing)).toBeVisible({ timeout: 20_000 });
  if (await missing.isVisible().catch(() => false)) await missing.click();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("production-sync")).toBeEnabled({
    timeout: 30_000,
  });
}

/** Selects the linked card, which the fixture puts under the pointer. */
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

test("a production card's result is filed into the story when it lands", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();
  // Opening a story canvas and running a card on it takes its time.
  test.setTimeout(240_000);
  const name = "Archive Production";
  const { nodeId, root } = await openStory(
    page,
    "canvas-archive-production",
    name,
  );
  const before = await heroTakes(page);
  await askForPictures(page, nodeId, 1);
  await reopen(page, root);
  await selectLinkedCard(page);

  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (1)")).toBeVisible({
    timeout: 30_000,
  });

  // The card keeps what it made, and the story now uses it.
  const node = (await served(page)).moka.canvas[0].nodes.find(
    (held) => held.id === nodeId,
  )!;
  const made = node.data.assetId as string;
  await expect
    .poll(() => heroTakes(page), { timeout: 15_000 })
    .toEqual([...before, [made]]);
  await expect
    .poll(() => lastArchiveOutcome(page), { timeout: 15_000 })
    .toMatchObject({ archived: true });
});

test("a draft card's result is kept on the card and says why it was not filed", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();
  // Opening a story canvas and running a card on it takes its time.
  test.setTimeout(240_000);
  const name = "Archive Draft";
  const { nodeId, root } = await openStory(page, "canvas-archive-draft", name);
  const before = await heroTakes(page);
  await askForPictures(page, nodeId, 1);
  // The card is turned into a draft through its own link, the way a snapshot
  // or a copied card is.
  const document = await served(page);
  const canvasId = document.moka.canvas[0].id;
  const held = document.moka.canvas[0].nodes.find((one) => one.id === nodeId)!;
  await send(page, [
    { type: "removeNodes", canvasId, nodeIds: [nodeId] },
    {
      type: "addNode",
      canvasId,
      node: {
        ...held,
        story: { ...held.story, mode: "draft" },
      },
    },
  ]);
  await reopen(page, root);
  await selectLinkedCard(page);

  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (1)")).toBeVisible({
    timeout: 30_000,
  });

  // The picture exists and the story is untouched.
  await expect.poll(() => heroTakes(page), { timeout: 10_000 }).toEqual(before);
  const outcome = await lastArchiveOutcome(page);
  expect(outcome?.archived).toBe(false);
  expect(outcome?.error ?? "", "the reason is the server's own").toContain(
    "draft",
  );

  // A draft is never something the story takes, so the card is offered no
  // archive to retry: the reason lives on the run record, not on a button
  // that could only fail again.
  await expect(page.getByTestId("archive-unarchived")).toHaveCount(0);
  await expect(page.getByTestId("archive-retry")).toHaveCount(0);
});

test("several pictures wait for a choice, and the one picked becomes the story's take", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();
  // Opening a story canvas and running a card on it takes its time.
  test.setTimeout(240_000);
  const name = "Archive Pending";
  const { nodeId, root } = await openStory(
    page,
    "canvas-archive-pending",
    name,
  );
  const before = await heroTakes(page);
  await askForPictures(page, nodeId, 2);
  await reopen(page, root);
  await selectLinkedCard(page);

  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (2)")).toBeVisible({
    timeout: 30_000,
  });

  // Neither picture is the story's yet: they wait, and the place keeps what it
  // had.
  await expect
    .poll(async () => (await heroPending(page))?.length ?? null, {
      timeout: 15_000,
    })
    .toBe(2);
  const waiting = (await heroPending(page))!;
  expect(await heroTakes(page)).toEqual(before);
  await expect(page.getByTestId("archive-pending")).toBeVisible({
    timeout: 15_000,
  });

  await page.getByTestId("archive-pending-choose").click();
  const chooser = page.getByTestId("story-candidates");
  await expect(chooser).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("story-candidate-1").click();
  await page.getByTestId("story-candidates-confirm").click();

  // The choice is made: the drawing that was picked is the one in use, and
  // nothing is left waiting.
  await expect
    .poll(async () => (await heroTakes(page)).at(-1), { timeout: 15_000 })
    .toEqual(waiting[1]);
  await expect.poll(() => heroPending(page), { timeout: 15_000 }).toBeNull();
  expect(await providerCalls(), "choosing spends nothing").toHaveLength(1);
});
