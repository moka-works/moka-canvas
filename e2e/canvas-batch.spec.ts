import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "bson";
import { expect, type Page, test } from "./fixtures";
import {
  addNode,
  backToLauncher,
  configureWordsAndPictures,
  createProject,
  forgetProjects,
  openRecent,
  persistedNodeCount,
  projectHome,
} from "./helpers";
import {
  PAINTER,
  PROVIDER_ORIGIN,
  providerCalls,
  STORYTELLER,
} from "./mock-provider";

interface ServedNode {
  id: string;
  kind: string;
  title: string;
  data: Record<string, unknown>;
  bounds?: { x: number; y: number; width: number; height: number };
  run?: { digest: string };
}

interface Served {
  moka: {
    metadata: { revision: number };
    canvas: {
      id: string;
      viewport?: { x: number; y: number; zoom: number };
      nodes: ServedNode[];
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

/** Writes a node's whole data, as another window would. */
async function writeData(
  page: Page,
  nodeId: string,
  data: Record<string, unknown>,
): Promise<void> {
  const canvasId = (await served(page)).moka.canvas[0].id;
  await send(page, [{ type: "updateNode", canvasId, nodeId, patch: { data } }]);
}

async function writeSpec(
  page: Page,
  nodeId: string,
  spec: Record<string, unknown>,
): Promise<void> {
  const node = await nodeOf(page, nodeId);
  await writeData(page, nodeId, {
    ...node.data,
    generation: { ...spec, updatedAt: new Date().toISOString() },
  });
}

async function changeSpec(
  page: Page,
  nodeId: string,
  change: Record<string, unknown>,
): Promise<void> {
  const node = await nodeOf(page, nodeId);
  await writeData(page, nodeId, {
    ...node.data,
    generation: {
      ...(node.data.generation as Record<string, unknown>),
      ...change,
      updatedAt: new Date().toISOString(),
    },
  });
}

/**
 * Puts one card exactly in the middle of the fitted selection, so the pointer
 * at the middle of the surface is on it.
 */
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
    // A project written from a fixture carries that fixture's own metadata, so
    // once it has been opened the recent entry is named after the fixture. The
    // path is what still identifies it.
    const entry = await page.evaluate(async (path) => {
      const answer = await fetch("/api/v1/recent-projects");
      const recents = (await answer.json()) as { name: string; path: string }[];
      return recents.find((held) => held.path === path) ?? null;
    }, root);
    if (entry === null) throw new Error(`no recent project at ${root}`);
    await openRecent(page, entry.name);
  }
  const missing = page.getByRole("button", {
    name: "Open with missing assets",
    exact: true,
  });
  await expect(canvas.or(missing)).toBeVisible({ timeout: 20_000 });
  if (await missing.isVisible().catch(() => false)) await missing.click();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
}

/**
 * Asks for the batch menu on the selection.
 *
 * Where a card sits on screen is the client's own camera, which no document
 * field describes and no shortcut in this build moves, so the pointer is tried
 * across the surface until a card answers with its menu. The selection is taken
 * again before every attempt: a right click on a card that is not part of the
 * selection would narrow it to that one card, and the batch entries are only
 * offered for a selection of several.
 */
async function openBatchMenu(page: Page, label: string): Promise<void> {
  const surface = await page.getByTestId("canvas-surface").boundingBox();
  expect(surface).not.toBeNull();
  const item = page.getByRole("menuitem", { name: label, exact: true });
  const tried: string[] = [];
  for (const fy of [0.5, 0.3, 0.7, 0.15, 0.85]) {
    for (const fx of [0.5, 0.2, 0.8, 0.35, 0.65]) {
      await page.keyboard.press("Control+a");
      const x = surface!.x + surface!.width * fx;
      const y = surface!.y + surface!.height * fy;
      tried.push(`${fx},${fy}`);
      await page.mouse.click(x, y, { button: "right" });
      try {
        await item.click({ timeout: 700 });
        await expect(page.getByTestId("batch-plan-dialog")).toBeVisible({
          timeout: 15_000,
        });
        return;
      } catch {
        // A menu without the entry, or no menu at all: close whatever came up
        // and try the next spot.
        await page.keyboard.press("Escape");
      }
    }
  }
  await page.screenshot({ path: "/tmp/batch-menu-fail.png" });
  const menus = await page.getByRole("menu").allTextContents();
  throw new Error(
    `no "${label}" entry anywhere on the canvas. Menus: ${JSON.stringify(menus)}. ` +
      `tried: ${tried.join(" ")}. surface: ${JSON.stringify(surface)}.`,
  );
}

/**
 * A node of one kind, read from a scratch project that holds exactly one.
 *
 * Nodes are then made through the command endpoint from this template rather
 * than through the quick-add menu: a card lands where the pointer was, and a
 * canvas that has to hold several cards of known kinds is not what that menu
 * is for.
 */
const templates = new Map<string, ServedNode>();

async function template(
  page: Page,
  kind: "Image" | "Text",
): Promise<ServedNode> {
  const held = templates.get(kind);
  if (held) return held;
  await page.goto("/");
  await createProject(
    page,
    join(projectHome(`canvas-batch-template-${kind.toLowerCase()}`), "project"),
    `Template ${kind}`,
  );
  await addNode(page, kind);
  await page.keyboard.press("Escape");
  await expect
    .poll(() => persistedNodeCount(page), { timeout: 10_000 })
    .toBe(1);
  const node = (await served(page)).moka.canvas[0].nodes[0];
  templates.set(kind, node);
  return node;
}

async function aProject(
  page: Page,
  slug: string,
  name: string,
  kinds: ("Image" | "Text")[],
): Promise<{ ids: string[]; root: string }> {
  // Read before the project under test is made, so the scratch projects never
  // share a document with it. One at a time: they all drive the same page.
  const shapes: ServedNode[] = [];
  for (const kind of kinds) shapes.push(await template(page, kind));

  await page.goto("/");
  const root = join(projectHome(slug), "project");
  await createProject(page, root, name);
  await expect(page.getByTestId("canvas-surface")).toBeVisible({
    timeout: 15_000,
  });
  const canvasId = (await served(page)).moka.canvas[0].id;
  const ids = await page.evaluate(
    async ({ list, id }) => {
      const made: string[] = [];
      for (const shape of list) {
        const nodeId = crypto.randomUUID();
        made.push(nodeId);
        const response = await fetch("/api/v1/projects/current/commands", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expectedRevision: (
              (await (await fetch("/api/v1/projects/current")).json()) as {
                moka: { metadata: { revision: number } };
              }
            ).moka.metadata.revision,
            commands: [
              {
                type: "addNode",
                canvasId: id,
                node: {
                  ...shape,
                  id: nodeId,
                  title: `${shape.title} ${made.length}`,
                },
              },
            ],
          }),
        });
        if (!response.ok) {
          throw new Error(
            `adding a node: ${response.status} ${await response.text()}`,
          );
        }
      }
      return made;
    },
    { list: shapes, id: canvasId },
  );
  await expect
    .poll(() => persistedNodeCount(page), { timeout: 10_000 })
    .toBe(kinds.length);
  return { ids, root };
}

/** Puts every card on one spot, so the middle of the fitted view is a card. */
async function stack(page: Page, ids: string[]): Promise<void> {
  const canvasId = (await served(page)).moka.canvas[0].id;
  const positions: Record<string, { x: number; y: number }> = {};
  for (const id of ids) positions[id] = { x: 0, y: 0 };
  await send(page, [{ type: "moveNodes", canvasId, positions }]);
}

test("a batch runs what is missing once, and a later plan names only what changed", async ({
  page,
}) => {
  // Finding a card by trying the surface takes as long as it takes.
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Batch Missing";
  const { ids, root } = await aProject(page, "canvas-batch-missing", name, [
    "Text",
    "Image",
    "Image",
  ]);
  const [text, ...images] = ids;
  expect(images).toHaveLength(2);

  await writeSpec(page, text, {
    capability: "text",
    mode: "generate",
    model: STORYTELLER,
    prompt: "One sentence about a lantern on a lake.",
    inputMode: "manual",
    params: {},
    referenceNodeIds: [],
  });
  for (const image of images) {
    await writeSpec(page, image, {
      capability: "image",
      mode: "generate",
      model: PAINTER,
      prompt: "A lantern over a quiet lake.",
      inputMode: "manual",
      params: { size: "1024x1024", count: 1 },
      // Picked by hand rather than wired: a run does not fetch a manual
      // reference on its own, so the plan has to name it.
      referenceNodeIds: [text],
    });
  }
  await stack(page, [text, ...images]);
  await reopen(page, root);

  await openBatchMenu(page, "Generate what is missing");
  const dialog = page.getByTestId("batch-plan-dialog");
  await expect(dialog).toContainText("Will generate 3 nodes");
  // The card both pictures read is one call, not one per reader.
  const calls = page.getByTestId("batch-plan-calls");
  await expect(calls).toContainText("storyteller");
  await expect(calls).toContainText("painter");
  await expect(page.getByTestId("batch-plan-confirm")).toBeEnabled();
  expect(await providerCalls(), "a plan spends nothing").toHaveLength(0);

  await page.getByTestId("batch-plan-confirm").click();
  await expect(dialog).toHaveCount(0);

  // Every node ran through the ordinary runner, the upstream once.
  await expect
    .poll(async () => (await providerCalls()).length, { timeout: 30_000 })
    .toBe(3);
  await page.getByTestId("right-tab-batch").click();
  const panel = page.getByTestId("batch-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("3 done", { timeout: 30_000 });

  // Nothing is missing any more, so the same ask plans nothing and cannot be
  // confirmed into an empty run.
  await openBatchMenu(page, "Generate what is missing");
  await expect(page.getByTestId("batch-plan-empty")).toContainText(
    "Nothing is missing here",
  );
  await expect(page.getByTestId("batch-plan-confirm")).toBeDisabled();
  await page.getByTestId("batch-plan-cancel").click();

  // Changing the upstream prompt makes that one card stale; the two readers
  // still hold answers made from the words that are on the card.
  await changeSpec(page, text, {
    prompt: "One sentence about two lanterns on a lake.",
  });
  await reopen(page, root);
  await openBatchMenu(page, "Recalculate what is out of date");
  await expect(page.getByTestId("batch-plan-dialog")).toContainText(
    "Will generate 1 node",
  );
  expect(await providerCalls(), "planning spends nothing").toHaveLength(3);
  await page.getByTestId("batch-plan-cancel").click();
});

test("a card the server cannot resolve is blocked with its real reason, and the rest still runs", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Batch Blocked";
  const { ids: images, root } = await aProject(
    page,
    "canvas-batch-blocked",
    name,
    ["Image", "Image"],
  );
  expect(images).toHaveLength(2);

  await writeSpec(page, images[0], {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await writeSpec(page, images[1], {
    capability: "image",
    mode: "generate",
    model: "a-model-that-is-not-configured",
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await stack(page, images);
  await reopen(page, root);

  await openBatchMenu(page, "Generate what is missing");

  const dialog = page.getByTestId("batch-plan-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toContainText("Will generate 1 node");
  const blocked = page.getByTestId("batch-plan-blocked");
  await expect(blocked).toBeVisible();
  await expect(blocked).toContainText("a-model-that-is-not-configured");

  await page.getByTestId("batch-plan-confirm").click();
  await expect
    .poll(async () => (await providerCalls()).length, { timeout: 30_000 })
    .toBe(1);
  await page.getByTestId("right-tab-batch").click();
  await expect(page.getByTestId("batch-panel")).toContainText("1 done", {
    timeout: 30_000,
  });
});

test("a dependency that fails blocks only what reads it", async ({ page }) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Batch Failure";
  const {
    ids: [text, reader, alone],
    root,
  } = await aProject(page, "canvas-batch-failure", name, [
    "Text",
    "Image",
    "Image",
  ]);
  await writeSpec(page, text, {
    capability: "text",
    mode: "generate",
    model: STORYTELLER,
    // The marker is a direction to the stand-in: this ask is refused.
    prompt: "Say one sentence about a lantern on a lake. [refuse]",
    inputMode: "manual",
    params: {},
    referenceNodeIds: [],
  });
  await writeSpec(page, reader, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [text],
  });
  await writeSpec(page, alone, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "Two lanterns over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await stack(page, [text, reader, alone]);
  await reopen(page, root);

  await openBatchMenu(page, "Generate what is missing");
  await expect(page.getByTestId("batch-plan-dialog")).toContainText(
    "Will generate 3 nodes",
  );
  await page.getByTestId("batch-plan-confirm").click();
  await page.getByTestId("right-tab-batch").click();

  const panel = page.getByTestId("batch-panel");
  // The card that reads the failed answer is never asked; the one beside it is.
  await expect(panel).toContainText("1 done", { timeout: 60_000 });
  await expect(panel).toContainText("1 failed");
  await expect(panel).toContainText("1 blocked");
  await expect(page.getByTestId(`batch-item-${reader}`)).toContainText(
    "Blocked by a failed dependency",
  );
  await expect(page.getByTestId(`batch-item-error-${text}`)).toContainText(
    "the stand-in will not paint that",
  );

  const calls = await providerCalls();
  expect(
    calls.filter((call) => call.path === "/v1/images/generations"),
    "the blocked card was never asked",
  ).toHaveLength(1);
  const node = await nodeOf(page, reader);
  expect(
    node.data.assetId,
    "and it holds nothing it did not make",
  ).toBeUndefined();
});

test("a queued node can be cancelled before it starts", async ({ page }) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Batch Cancel";
  const {
    ids: [text, reader, alone],
    root,
  } = await aProject(page, "canvas-batch-cancel", name, [
    "Text",
    "Image",
    "Image",
  ]);
  await writeSpec(page, text, {
    capability: "text",
    mode: "generate",
    model: STORYTELLER,
    // Held on its way long enough for the queued card to be cancelled.
    prompt: "Say one sentence about a lantern on a lake. [hold]",
    inputMode: "manual",
    params: {},
    referenceNodeIds: [],
  });
  await writeSpec(page, reader, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [text],
  });
  await writeSpec(page, alone, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "Two lanterns over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await stack(page, [text, reader, alone]);
  await reopen(page, root);

  await openBatchMenu(page, "Generate what is missing");
  await page.getByTestId("batch-plan-confirm").click();
  await page.getByTestId("right-tab-batch").click();

  // While the words are still being waited on, the card that reads them is
  // cancelled: it is queued, so nothing was asked for it yet.
  await page.getByTestId(`batch-cancel-${reader}`).click();
  await expect(page.getByTestId(`batch-item-${reader}`)).toContainText(
    "Cancelled",
    { timeout: 15_000 },
  );

  await expect(page.getByTestId("batch-panel")).toContainText("1 done", {
    timeout: 60_000,
  });
  const calls = await providerCalls();
  expect(
    calls.filter((call) => call.path === "/v1/images/generations"),
    "the cancelled card was never asked",
  ).toHaveLength(1);
});

/**
 * A story canvas with two picture cards that stand for the act's keyframes.
 *
 * The fixture's own linked card stands for an element rather than a shot, so
 * two cards are added to the document before it is written: an act batch is
 * about the shots of an act.
 */
async function openStoryWithShots(
  page: Page,
  slug: string,
  name: string,
): Promise<{ root: string; shots: string[] }> {
  const home = projectHome(slug);
  const root = join(home, "project");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, root, name);
  await backToLauncher(page);
  const fixture = readFileSync(join("fixtures", "canvas-story.canvas.moka"));
  const document = deserialize(fixture.subarray(4)) as {
    canvas: {
      viewport: { x: number; y: number; zoom: number };
      nodes: Record<string, unknown>[];
    }[];
  };
  document.canvas[0].viewport = { x: -180, y: 270, zoom: 0.5 };
  const template = document.canvas[0].nodes.find(
    (node) => (node as { kind?: string }).kind === "image",
  ) as Record<string, unknown>;
  const shots: string[] = [];
  for (const keyframeId of ["frame-1", "frame-2"]) {
    const id = crypto.randomUUID();
    shots.push(id);
    // A shot that has never been drawn: nothing the fixture's own card holds
    // may make it look like it already has an answer.
    const data = { ...(template.data as Record<string, unknown>) };
    for (const field of [
      "assetId",
      "posterAssetId",
      "resultSlots",
      "resultNodeIds",
    ]) {
      delete data[field];
    }
    const card: Record<string, unknown> = {
      ...template,
      id,
      title: `Shot ${keyframeId}`,
      data,
      story: {
        storyId: "story-1",
        target: {
          kind: "keyframe",
          chapterId: "chapter-first",
          actId: "act-1",
          keyframeId,
        },
        mode: "production",
      },
    };
    delete card.run;
    delete card.runDismissed;
    document.canvas[0].nodes.push(card);
  }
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
  return { root, shots };
}

/** What one keyframe of the first act is showing, newest take last. */
async function shotTakes(page: Page, keyframeId: string): Promise<string[][]> {
  return page.evaluate(async (id) => {
    const answer = await fetch("/api/v1/projects/current");
    const document = (await answer.json()) as {
      moka: {
        stories: {
          chapters: {
            acts: {
              keyframes: {
                id: string;
                art: { takes: { assetIds: string[] }[] };
              }[];
            }[];
          }[];
        }[];
      };
    };
    const act = document.moka.stories[0].chapters[0].acts[0];
    const frame = act.keyframes.find((held) => held.id === id)!;
    return frame.art.takes.map((take) => take.assetIds);
  }, keyframeId);
}

test("an act batch draws every shot of the act and files each into its story slot", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Batch Act";
  const { root, shots } = await openStoryWithShots(
    page,
    "canvas-batch-act",
    name,
  );
  const before = {
    "frame-1": await shotTakes(page, "frame-1"),
    "frame-2": await shotTakes(page, "frame-2"),
  };
  for (const shot of shots) {
    await writeSpec(page, shot, {
      capability: "image",
      mode: "generate",
      model: PAINTER,
      prompt: "A lantern over a quiet lake.",
      inputMode: "manual",
      params: { size: "1024x1024", count: 1 },
      referenceNodeIds: [],
    });
  }
  // The specs were written behind the page's back, so the page is reopened on
  // the document that holds them.
  await reopen(page, root);

  // The batch entries live in a folded block beside the stage bar.
  const block = page.getByTestId("production-batch");
  const open = await block.evaluate(
    (node) => (node as HTMLDetailsElement).open,
  );
  if (!open) await block.locator("summary").click();
  await page.getByTestId("production-batch-act-act-1-missing").click();
  const dialog = page.getByTestId("batch-plan-dialog");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toContainText("Will generate 2 nodes");
  expect(await providerCalls(), "a plan spends nothing").toHaveLength(0);
  await page.getByTestId("batch-plan-confirm").click();

  await expect
    .poll(
      async () =>
        (await providerCalls()).filter(
          (call) => call.path === "/v1/images/generations",
        ).length,
      { timeout: 60_000 },
    )
    .toBe(2);

  // Each drawing is filed into the shot it was made for.
  for (const [index, keyframeId] of ["frame-1", "frame-2"].entries()) {
    const node = await nodeOf(page, shots[index]);
    const made = node.data.assetId as string;
    await expect
      .poll(() => shotTakes(page, keyframeId), { timeout: 20_000 })
      .toEqual([...before[keyframeId as "frame-1"], [made]]);
  }
});
