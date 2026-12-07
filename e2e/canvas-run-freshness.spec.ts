import { join } from "node:path";
import { expect, type Page, test } from "./fixtures";
import {
  addNode,
  configureWordsAndPictures,
  createProject,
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
  data: Record<string, unknown>;
  run?: { digest: string; at: string };
  runDismissed?: string;
}

interface Served {
  moka: {
    metadata: { revision: number };
    canvas: { id: string; nodes: ServedNode[] }[];
  };
}

async function served(page: Page): Promise<Served> {
  return page.evaluate(async () => {
    const answer = await fetch("/api/v1/projects/current");
    return (await answer.json()) as unknown as Served;
  });
}

async function nodeOf(page: Page, nodeId: string): Promise<ServedNode> {
  const document = await served(page);
  return document.moka.canvas[0].nodes.find((held) => held.id === nodeId)!;
}

/** Writes the node's whole data behind the page's back, as another window would. */
async function writeData(
  page: Page,
  nodeId: string,
  data: Record<string, unknown>,
): Promise<void> {
  const before = await served(page);
  const answer = await page.evaluate(
    async ({ revision, canvasId, id, next }) => {
      const response = await fetch("/api/v1/projects/current/commands", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expectedRevision: revision,
          commands: [
            {
              type: "updateNode",
              canvasId,
              nodeId: id,
              patch: { data: next },
            },
          ],
        }),
      });
      return { status: response.status, body: await response.text() };
    },
    {
      revision: before.moka.metadata.revision,
      canvasId: before.moka.canvas[0].id,
      id: nodeId,
      next: data,
    },
  );
  if (answer.status >= 300) {
    throw new Error(`writing the node: ${answer.status} ${answer.body}`);
  }
}

/** Gives the project's only node a generation spec, prompt included. */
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

/** Changes one field of the spec the node already holds. */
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
 * Reopens the project and selects its only node.
 *
 * The reload is not ceremony: the spec was written behind the page's back, so
 * the page holds a revision that has moved on, and reopening is what a user
 * does to see a document somebody else changed.
 */
async function reopen(page: Page, name: string): Promise<void> {
  await page.reload();
  await openRecent(page, name);
  await expect(
    page.getByRole("banner").getByText(name, { exact: true }),
  ).toBeVisible({ timeout: 10_000 });
  // The canvas is a Leafer surface with nothing a locator can point at, and the
  // document holds exactly one node, so selecting everything selects it.
  await page.keyboard.press("Control+a");
  await expect(
    page.getByRole("heading", { name: "Generation", exact: true }),
  ).toBeVisible({ timeout: 10_000 });
}

async function aProject(
  page: Page,
  slug: string,
  name: string,
  kind: "Image" | "Text",
): Promise<string> {
  await page.goto("/");
  await createProject(page, join(projectHome(slug), "project"), name);
  await addNode(page, kind);
  await page.keyboard.press("Escape");
  // Autosave is debounced, and a spec written against a revision the node has
  // not reached yet is refused.
  await expect
    .poll(() => persistedNodeCount(page), { timeout: 10_000 })
    .toBe(1);
  return (await served(page)).moka.canvas[0].nodes[0].id;
}

test("an edited prompt marks the result stale, and ignoring hides exactly that input", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Freshness";
  const nodeId = await aProject(page, "canvas-run-freshness", name, "Image");
  await writeSpec(page, nodeId, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await reopen(page, name);

  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (1)")).toBeVisible({
    timeout: 20_000,
  });
  expect(await providerCalls()).toHaveLength(1);

  // The result is stamped with the inputs that made it, and nothing about
  // those inputs has changed since.
  await expect
    .poll(async () => (await nodeOf(page, nodeId)).run?.digest ?? null, {
      timeout: 10_000,
    })
    .not.toBeNull();
  await expect(page.getByTestId("freshness-result")).toHaveCount(0);

  // Changing the prompt changes the input identity, and the card says so
  // without asking anybody for anything.
  await changeSpec(page, nodeId, { prompt: "Two lanterns over a quiet lake." });
  await reopen(page, name);
  const stale = page.getByTestId("freshness-result");
  await expect(stale).toBeVisible({ timeout: 15_000 });
  await expect(stale).toContainText("Result needs recalculation");
  expect(await providerCalls(), "marking stale spends nothing").toHaveLength(1);

  // Ignoring hides the warning for exactly this input, and writes nothing but
  // the dismissal.
  await stale.getByRole("button", { name: "Ignore", exact: true }).click();
  await expect(stale).toHaveCount(0, { timeout: 15_000 });
  await expect
    .poll(async () => (await nodeOf(page, nodeId)).runDismissed ?? null, {
      timeout: 10_000,
    })
    .not.toBeNull();
  expect(await providerCalls(), "ignoring a warning runs nothing").toHaveLength(
    1,
  );

  // The next input is another digest, so the old dismissal no longer covers it.
  await changeSpec(page, nodeId, {
    prompt: "Three lanterns over a quiet lake.",
  });
  await reopen(page, name);
  await expect(page.getByTestId("freshness-result")).toBeVisible({
    timeout: 15_000,
  });
  expect(await providerCalls()).toHaveLength(1);
});

test("a card whose input the server cannot resolve says so rather than reading fresh", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Unanswered Digest";
  const nodeId = await aProject(page, "canvas-run-digest-gap", name, "Image");
  await writeSpec(page, nodeId, {
    capability: "image",
    mode: "generate",
    model: PAINTER,
    prompt: "A lantern over a quiet lake.",
    inputMode: "manual",
    params: { size: "1024x1024", count: 1 },
    referenceNodeIds: [],
  });
  await reopen(page, name);

  await page
    .getByRole("button", { name: "Run this node", exact: false })
    .click();
  await expect(page.getByText("Filed under Images (1)")).toBeVisible({
    timeout: 20_000,
  });

  // The card holds an answer, and the model it now names is not configured:
  // the server can describe the canvas but not this card's request.
  await changeSpec(page, nodeId, { model: "a-model-that-is-not-configured" });
  await reopen(page, name);

  await expect(page.getByTestId("freshness-digest-gap")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId("freshness-result")).toHaveCount(0);
  expect(await providerCalls()).toHaveLength(1);
});

test("asking a node that is already generating joins the task instead of paying twice", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureWordsAndPictures();

  const name = "Already Running";
  const nodeId = await aProject(page, "canvas-run-guard", name, "Text");
  // The marker holds the answer on its way long enough for a second ask to
  // arrive while the first is still being waited on.
  await writeSpec(page, nodeId, {
    capability: "text",
    mode: "generate",
    model: STORYTELLER,
    prompt: "Say one sentence about a lantern on a lake. [hold]",
    inputMode: "manual",
    params: {},
    referenceNodeIds: [],
  });
  await reopen(page, name);

  const canvasId = (await served(page)).moka.canvas[0].id;
  const answers = await page.evaluate(
    async ({ id, node }) => {
      const start = () =>
        fetch("/api/v1/projects/current/runs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ canvasId: id, nodeIds: [node] }),
        });
      const first = await start();
      const firstBody = (await first.json()) as { id?: string };
      const second = await start();
      const secondBody = (await second.json()) as {
        id?: string;
        code?: string;
      };
      return {
        firstId: firstBody.id ?? null,
        secondId: secondBody.id ?? null,
        secondCode: secondBody.code ?? null,
      };
    },
    { id: canvasId, node: nodeId },
  );

  expect(answers.firstId, "the first ask started a run").not.toBeNull();
  expect(
    answers.secondCode,
    "the same ask is answered with the run that has it",
  ).toBeNull();
  expect(answers.secondId).toBe(answers.firstId);
  await expect
    .poll(async () => (await providerCalls()).length, { timeout: 20_000 })
    .toBe(1);
});
