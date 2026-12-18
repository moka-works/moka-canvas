import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "./fixtures";
import {
  addNode,
  APP,
  configureModels,
  configureTextModel,
  createProject,
  forgetHome,
  projectHome,
  showAssets,
} from "./helpers";
import {
  musicBrief,
  PAINTER,
  PROVIDER_ORIGIN,
  providerCalls,
  SENTENCE,
  STORYTELLER,
  VIDEOGRAPHER,
} from "./mock-provider";

const HERE = dirname(fileURLToPath(import.meta.url));

interface ServedNode {
  id: string;
  kind: string;
  title: string;
  data: {
    content?: string;
    parameters?: Record<string, unknown>;
    extension?: {
      outputs?: Record<
        string,
        { type: string; text?: string; assetId?: string }[]
      >;
      bindings?: Record<string, string>;
    };
    resultSlots?: {
      id: string;
      text?: string;
      assetId?: string;
      isPrimary: boolean;
    }[];
  };
}

interface Served {
  root: string;
  moka: {
    metadata: { revision: number };
    canvas: {
      id: string;
      schemaVersion: number;
      nodes: ServedNode[];
      edges: { id: string; source: { nodeId: string; portId: string } }[];
    }[];
  };
}

async function served(): Promise<Served> {
  const response = await fetch(`${APP}/api/v1/projects/current`);
  if (!response.ok) throw new Error(`reading the project: ${response.status}`);
  return (await response.json()) as Served;
}

/** The extension node the menu inserted, whichever id it was given. */
function extensionNode(project: Served): ServedNode {
  const node = project.moka.canvas[0].nodes.find(
    (candidate) => candidate.kind === "extension",
  );
  if (!node) throw new Error("the extension node is not on the canvas");
  return node;
}

test("an installed extension node expands a text through its own model slot", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureTextModel(STORYTELLER);
  await page.goto("/");
  await createProject(
    page,
    join(projectHome("extension-nodes"), "project"),
    "Extension Nodes",
  );

  // A text card to feed the extension. The node is selected when it is made,
  // so Enter opens the body editor the reader would use.
  const surface = page.getByTestId("canvas-surface");
  const box = await surface.boundingBox();
  expect(box).not.toBeNull();
  // A blank corner away from the card the menu just placed.
  const blank = {
    x: box!.x + box!.width * 0.85,
    y: box!.y + box!.height * 0.18,
  };

  await addNode(page, "Text");
  await page.getByRole("button", { name: "Edit text", exact: true }).click();
  const body = page.getByLabel("Edit Text");
  await body.fill("A lighthouse at dusk");
  // Blur commits, which is what a reader clicking away does.
  await page.mouse.click(blank.x, blank.y);
  await expect
    .poll(
      async () => (await served()).moka.canvas[0].nodes[0]?.data.content ?? "",
    )
    .toBe("A lighthouse at dusk");

  // The menu reads the installed definitions on opening, so the built-in node
  // is offered without a restart.
  await page.mouse.dblclick(blank.x, blank.y);
  const menu = page.getByRole("menu", { name: "Add node" });
  // Definitions live one level down so a growing directory cannot stretch the
  // first menu past the window.
  await menu.getByRole("menuitem", { name: "Extension nodes" }).click();
  const submenu = page.getByRole("menu", { name: "Extension nodes" });
  await submenu
    .getByRole("menuitem", { name: "Expand image prompt", exact: true })
    .click({ timeout: 10_000 });

  // The configuration comes up under the node it configures, the way the
  // generation panel does; the inspector keeps the node's other attributes.
  const panel = page.getByTestId("extension-panel");
  await expect(panel).toBeVisible({ timeout: 10_000 });
  const section = page
    .locator(".inspector-section")
    .filter({ has: page.getByRole("heading", { name: "Extension node" }) });
  await expect(section).toBeVisible({ timeout: 10_000 });
  // The definition arrived from the directory endpoint, not from the document.
  await expect(section.getByText("Expand image prompt")).toBeVisible();
  await expect(section.getByText("Ready", { exact: true })).toBeVisible();

  // One slot, one model: the reader's choice is saved onto the node, and the
  // script never sees which protocol or endpoint stands behind it.
  await panel.getByLabel("Writer").selectOption(STORYTELLER);
  await expect
    .poll(
      async () =>
        (await served()).moka.canvas[0].nodes.find(
          (node) => node.kind === "extension",
        )?.data.extension?.bindings,
    )
    .toEqual({ writer: STORYTELLER });

  // The upstream edge is written through the document pipeline, the way the
  // canvas writes one. The panel is what a reader uses; the wire is what this
  // test needs to get a value onto the port without dragging a Leafer port.
  const before = await served();
  const canvas = before.moka.canvas[0];
  const text = canvas.nodes.find((node) => node.kind === "text")!;
  const extension = extensionNode(before);
  const response = await fetch(`${APP}/api/v1/projects/current/commands`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expectedRevision: before.moka.metadata.revision,
      commands: [
        {
          type: "addEdge",
          canvasId: canvas.id,
          edge: {
            id: "edge-extension",
            source: { nodeId: text.id, portId: "out" },
            target: { nodeId: extension.id, portId: "text" },
            createdAt: new Date().toISOString(),
          },
        },
      ],
    }),
  });
  expect(response.ok, await response.text()).toBe(true);

  await page.getByRole("button", { name: "Run this node" }).click();

  // The server writes the answer onto the node's port snapshot and its result
  // slots; the panel renders both.
  await expect
    .poll(
      async () =>
        (await served()).moka.canvas[0].nodes.find(
          (node) => node.kind === "extension",
        )?.data.extension?.outputs,
      { timeout: 30_000 },
    )
    .toEqual({
      prompt: [{ type: "text", text: SENTENCE }],
    });
  const written = extensionNode(await served());
  expect(written.data.resultSlots).toEqual([
    expect.objectContaining({ id: "prompt", text: SENTENCE, isPrimary: true }),
  ]);

  await expect(section.getByText(SENTENCE, { exact: false })).toBeVisible({
    timeout: 10_000,
  });
  await expect(
    section.getByText(/expanded \d+ characters in photographic style/),
  ).toBeVisible();

  // One text call, carrying the input and the definition's own direction. The
  // slot's model name is a display name in the log, never the endpoint.
  const calls = await providerCalls();
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/v1/chat/completions");
  expect(calls[0].prompt).toContain("A lighthouse at dusk");
  expect(calls[0].prompt).toContain("photographic");
  expect(calls[0].model).toBe(STORYTELLER);
});

/** A blank spot in the corner the quick-add menu can be opened on. */
async function blankSpot(page: Page): Promise<{ x: number; y: number }> {
  const surface = page.getByTestId("canvas-surface");
  const box = await surface.boundingBox();
  expect(box).not.toBeNull();
  return { x: box!.x + box!.width * 0.85, y: box!.y + box!.height * 0.18 };
}

/**
 * Sends one document command, the way the canvas writes a wire.
 *
 * A UI autosave may land between reading the revision and writing, which is a
 * conflict the document reports rather than a failure of the test; the command
 * is asked again against the revision that is current now.
 */
async function sendCommand(command: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await served();
    const response = await fetch(`${APP}/api/v1/projects/current/commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: before.moka.metadata.revision,
        commands: [command],
      }),
    });
    if (response.ok) return;
    const text = await response.text();
    if (response.status !== 409) {
      throw new Error(`writing commands: ${response.status} ${text}`);
    }
  }
  throw new Error("the document kept moving under the command");
}

async function connect(
  source: { nodeId: string; portId: string },
  target: { nodeId: string; portId: string },
): Promise<void> {
  const canvasId = (await served()).moka.canvas[0].id;
  await sendCommand({
    type: "addEdge",
    canvasId,
    edge: {
      id: `edge-${randomUUID()}`,
      source,
      target,
      createdAt: new Date().toISOString(),
    },
  });
}

/** A text card holding the given words, read back from the served document. */
async function textCard(
  page: Page,
  blank: { x: number; y: number },
  text: string,
): Promise<string> {
  await addNode(page, "Text");
  await page.getByRole("button", { name: "Edit text", exact: true }).click();
  await page.getByLabel("Edit Text").fill(text);
  await page.mouse.click(blank.x, blank.y);
  const held = async () =>
    (await served()).moka.canvas[0].nodes.find(
      (node) => node.kind === "text" && node.data.content === text,
    );
  await expect.poll(async () => (await held())?.id ?? null).not.toBeNull();
  return (await held())!.id;
}

/** Inserts an installed extension definition from the add menu. */
async function insertExtension(
  page: Page,
  blank: { x: number; y: number },
  name: string,
) {
  await page.mouse.dblclick(blank.x, blank.y);
  const menu = page.getByRole("menu", { name: "Add node" });
  await menu.getByRole("menuitem", { name: "Extension nodes" }).click();
  const submenu = page.getByRole("menu", { name: "Extension nodes" });
  await submenu
    .getByRole("menuitem", { name, exact: true })
    .click({ timeout: 10_000 });
  const panel = page.getByTestId("extension-panel");
  await expect(panel).toBeVisible({ timeout: 10_000 });
  return panel;
}

async function storedExtension(): Promise<ServedNode | undefined> {
  return (await served()).moka.canvas[0].nodes.find(
    (candidate) => candidate.kind === "extension",
  );
}

/** Waits until the inserted extension node has reached the served document. */
async function readyExtension(): Promise<ServedNode> {
  await expect
    .poll(async () => (await storedExtension())?.id ?? null, {
      timeout: 10_000,
    })
    .not.toBeNull();
  return (await storedExtension())!;
}

test("variant fan draws one picture per direction on one output port", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
  ]);
  await page.goto("/");
  const home = projectHome("extension-variant-fan");
  await createProject(page, join(home, "project"), "Variant Fan");

  const blank = await blankSpot(page);
  const text = await textCard(page, blank, "A lighthouse at dusk");
  const panel = await insertExtension(page, blank, "Variant fan");

  await panel.getByLabel("Painter").selectOption(PAINTER);
  await expect
    .poll(async () => (await storedExtension())?.data.extension?.bindings)
    .toEqual({ painter: PAINTER });

  // One extra direction per line: two lines mean two image calls, each
  // carrying its own direction on top of the shared prompt.
  await panel.getByLabel(/^Directions/).fill("rainy night\ngolden hour");
  await expect
    .poll(async () => (await storedExtension())?.data.parameters?.directions)
    .toBe("rainy night\ngolden hour");

  const extension = await readyExtension();
  await connect(
    { nodeId: text, portId: "out" },
    { nodeId: extension.id, portId: "prompt" },
  );

  await page.getByRole("button", { name: "Run this node" }).click();

  await expect
    .poll(
      async () =>
        (await storedExtension())?.data.extension?.outputs?.images?.length ?? 0,
      { timeout: 30_000 },
    )
    .toBe(2);
  const written = await readyExtension();
  expect(written.data.resultSlots).toHaveLength(2);
  expect(written.data.resultSlots?.map((slot) => slot.id)).toEqual([
    "images:0",
    "images:1",
  ]);
  expect(written.data.resultSlots?.[0]).toMatchObject({ isPrimary: true });
  expect(written.data.resultSlots?.[1]).toMatchObject({ isPrimary: false });
  for (const slot of written.data.resultSlots ?? []) {
    expect(slot.assetId).toBeTruthy();
  }

  const calls = await providerCalls();
  expect(calls).toHaveLength(2);
  expect(calls.every((call) => call.path === "/v1/images/generations")).toBe(
    true,
  );
  expect(calls[0].model).toBe(PAINTER);
  expect(calls[0].prompt).toContain("A lighthouse at dusk");
  expect(calls[0].prompt).toContain("rainy night");
  expect(calls[1].prompt).toContain("A lighthouse at dusk");
  expect(calls[1].prompt).toContain("golden hour");

  forgetHome(home);
});

test("music brief turns a scene into a prompt and its segments", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureTextModel(STORYTELLER);
  await page.goto("/");
  const home = projectHome("extension-music-brief");
  await createProject(page, join(home, "project"), "Music Brief");

  const blank = await blankSpot(page);
  const scene = "A quiet lakeside at dawn: a woman waits for a ferry.";
  const text = await textCard(page, blank, scene);
  const panel = await insertExtension(page, blank, "Music brief");

  await panel.getByLabel("Music writer").selectOption(STORYTELLER);
  await expect
    .poll(async () => (await storedExtension())?.data.extension?.bindings)
    .toEqual({ composer: STORYTELLER });

  await panel.getByLabel(/Segments/).fill("2");
  await expect
    .poll(async () => (await storedExtension())?.data.parameters?.segments)
    .toBe(2);

  const extension = await readyExtension();
  await connect(
    { nodeId: text, portId: "out" },
    { nodeId: extension.id, portId: "scene" },
  );

  await page.getByRole("button", { name: "Run this node" }).click();

  const expected = musicBrief(2);
  await expect
    .poll(async () => (await storedExtension())?.data.extension?.outputs, {
      timeout: 30_000,
    })
    .toEqual({
      prompt: [{ type: "text", text: expected.brief }],
      segments: expected.segments.map((text) => ({ type: "text", text })),
    });
  const written = await readyExtension();
  expect(written.data.resultSlots).toEqual([
    expect.objectContaining({
      id: "prompt",
      text: expected.brief,
      isPrimary: true,
    }),
    expect.objectContaining({ id: "segments:0", text: expected.segments[0] }),
    expect.objectContaining({ id: "segments:1", text: expected.segments[1] }),
  ]);

  const calls = await providerCalls();
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/v1/chat/completions");
  expect(calls[0].model).toBe(STORYTELLER);
  expect(calls[0].prompt).toContain(scene);
  expect(calls[0].prompt).toContain("Segments: 2");
  expect(calls[0].prompt).toContain("Genre: cinematic");
  expect(calls[0].prompt).toContain("Instrumental only");

  forgetHome(home);
});

test("shot bridge films a transition between the two frame cards", async ({
  page,
}) => {
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureModels([
    { id: VIDEOGRAPHER, capability: "video", alias: "Videographer" },
  ]);
  await page.goto("/");
  const home = projectHome("extension-shot-bridge");
  await createProject(page, join(home, "project"), "Shot Bridge");

  const blank = await blankSpot(page);
  const beat = "The lantern turns and the camera follows it across the water.";
  const text = await textCard(page, blank, beat);

  await showAssets(page);
  const picture = readFileSync(join(HERE, "fixtures", "lantern.png"));
  await page.getByLabel("Import files", { exact: true }).setInputFiles([
    { name: "tail.png", mimeType: "image/png", buffer: picture },
    { name: "head.png", mimeType: "image/png", buffer: picture },
  ]);
  await page.getByTestId("asset-kind-image").click();
  await page
    .getByRole("button", { name: "Add tail.png to the canvas", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add head.png to the canvas", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await served()).moka.canvas[0].nodes
          .filter((node) => node.kind === "image")
          .map((node) => node.title)
          .sort(),
      { timeout: 15_000 },
    )
    .toEqual(["head.png", "tail.png"]);
  const pictures = (await served()).moka.canvas[0].nodes;
  const tail = pictures.find(
    (node) => node.kind === "image" && node.title === "tail.png",
  )!;
  const head = pictures.find(
    (node) => node.kind === "image" && node.title === "head.png",
  )!;

  const panel = await insertExtension(page, blank, "Shot bridge");
  await panel.getByLabel("Motion model").selectOption(VIDEOGRAPHER);
  await expect
    .poll(async () => (await storedExtension())?.data.extension?.bindings)
    .toEqual({ camera: VIDEOGRAPHER });
  await panel.getByLabel(/Transition/).selectOption("whip pan");
  await panel.getByLabel(/Duration/).fill("5");
  await expect
    .poll(async () => (await storedExtension())?.data.parameters)
    .toMatchObject({ transition: "whip pan", seconds: 5 });

  const extension = await readyExtension();
  await connect(
    { nodeId: tail.id, portId: "out" },
    { nodeId: extension.id, portId: "tailFrame" },
  );
  await connect(
    { nodeId: head.id, portId: "out" },
    { nodeId: extension.id, portId: "headFrame" },
  );
  await connect(
    { nodeId: text, portId: "out" },
    { nodeId: extension.id, portId: "beat" },
  );

  await page.getByRole("button", { name: "Run this node" }).click();

  await expect
    .poll(
      async () =>
        (await storedExtension())?.data.extension?.outputs?.clip?.length ?? 0,
      { timeout: 60_000 },
    )
    .toBe(1);
  const written = await readyExtension();
  const clip = written.data.extension?.outputs?.clip?.[0];
  expect(clip?.type).toBe("video");
  expect(clip?.assetId).toBeTruthy();
  expect(written.data.resultSlots).toEqual([
    expect.objectContaining({
      id: "clip",
      assetId: clip?.assetId,
      isPrimary: true,
    }),
  ]);

  const calls = await providerCalls();
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe("/v1/videos");
  expect(calls[0].model).toBe(VIDEOGRAPHER);
  expect(calls[0].prompt).toContain("whip pan");
  expect(calls[0].prompt).toContain(beat);
  expect(calls[0].frames).toEqual(["first", "last"]);

  forgetHome(home);
});
