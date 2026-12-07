import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "./fixtures";
import {
  APP,
  CHANNEL_KEY,
  createProject,
  forgetHome,
  forgetProjects,
  projectHome,
  showAssets,
} from "./helpers";
import { PROVIDER_ORIGIN } from "./mock-provider";

const HERE = dirname(fileURLToPath(import.meta.url));

interface Served {
  moka: {
    canvas: {
      id: string;
      nodes: {
        id: string;
        kind: string;
        data: {
          assetId?: string;
          resultSlots?: {
            id: string;
            assetId?: string;
            isPrimary?: boolean;
            source?: { kind?: string; tool?: string; fromAssetId?: string };
          }[];
        };
      }[];
    }[];
    resources: Record<string, { id: string; name: string }[]>;
  };
}

/** Writes document commands behind the page's back, as another window would. */
async function send(page: Page, commands: unknown[]): Promise<void> {
  const before = await served();
  const answer = await page.evaluate(
    async ({ revision, list }) => {
      const response = await fetch("/api/v1/projects/current/commands", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: revision, commands: list }),
      });
      return { status: response.status, body: await response.text() };
    },
    {
      revision: (
        before as unknown as { moka: { metadata: { revision: number } } }
      ).moka.metadata.revision,
      list: commands,
    },
  );
  if (answer.status >= 300) {
    throw new Error(`writing commands: ${answer.status} ${answer.body}`);
  }
}

/** Gives the film card an ask that names the model it would be asked through. */
async function nameModelOnFilm(page: Page, model: string): Promise<void> {
  const document = await served();
  const film = document.moka.canvas[0].nodes.find(
    (node) => node.kind === "video",
  )!;
  await send(page, [
    {
      type: "updateNode",
      canvasId: document.moka.canvas[0].id,
      nodeId: film.id,
      patch: {
        data: {
          ...film.data,
          generation: {
            capability: "video",
            mode: "generate",
            model,
            prompt: "A lantern over a quiet lake.",
            inputMode: "manual",
            params: {},
            referenceNodeIds: [],
            updatedAt: new Date().toISOString(),
          },
        },
      },
    },
  ]);
}

/** The document as the server holds it, which is the only copy that counts. */
async function served(): Promise<Served> {
  const response = await fetch(`${APP}/api/v1/projects/current`);
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as Served;
}

/**
 * Whether this run has a renderer the server can reach.
 *
 * The suite's launcher points ffmpeg at a path that is never there on purpose,
 * so that the "no renderer" path is the same on every machine; a run that wants
 * the real cut and splice says where its ffmpeg is with `MOKA_FFMPEG`.
 */
const RENDERER = process.env.MOKA_FFMPEG;
const HAS_RENDERER = Boolean(RENDERER) && !RENDERER!.includes("nonexistent");

/**
 * A video protocol that declares a way to repaint a window of a film.
 *
 * The entry is only offered where a converter promises it — a model that does
 * not declare `videoEdit` is not offered the button at all — so this run has to
 * find a converter that does before the card can be asked. None is a statement
 * about this build's converters, not a failure of the interface, and the case
 * says so rather than pressing a button that is not there.
 */
async function declaringVideoProtocol(): Promise<{
  id: string;
  path: string;
} | null> {
  const response = await fetch(`${APP}/api/v1/converter/protocols`);
  if (!response.ok) return null;
  const body = (await response.json()) as {
    protocols: Record<
      string,
      Record<
        string,
        { urlExample?: string; features?: Record<string, unknown> }
      >
    >;
  };
  const video = body.protocols.video ?? {};
  for (const [id, entry] of Object.entries(video)) {
    const features = entry.features ?? {};
    if (features.videoEdit !== true) {
      continue;
    }
    let path = "/v1/videos";
    try {
      path = new URL(entry.urlExample ?? "").pathname || path;
    } catch {
      // An example that is not an address leaves the category's own shape.
    }
    return { id, path };
  }
  return null;
}

/** Points one video model at the stand-in, speaking the protocol given. */
async function configureVideoModel(
  id: string,
  protocol: string,
  path: string,
): Promise<void> {
  const put = await fetch(`${APP}/api/v1/models`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      category: "video",
      protocol,
      url: `${PROVIDER_ORIGIN}${path}`,
      model: id,
      displayName: "Videographer",
      enabled: true,
      apiKey: CHANNEL_KEY,
    }),
  });
  if (!put.ok) {
    throw new Error(`configuring the model: ${put.status} ${await put.text()}`);
  }
  const patched = await fetch(`${APP}/api/v1/models/defaults`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ video: id }),
  });
  if (!patched.ok) {
    throw new Error(`defaulting the model: ${patched.status}`);
  }
}

/** A project with one real film on its board, as a video card. */
async function boardWithFilm(page: Page) {
  await showAssets(page);
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "clip.mp4",
    mimeType: "video/mp4",
    buffer: readFileSync(join(HERE, "fixtures", "clip.mp4")),
  });
  await page.getByTestId("asset-kind-video").click();
  await page.getByTestId("shelf-add-to-canvas").click();
  await expect(page.getByTestId("video-card-face")).toBeVisible({
    timeout: 10_000,
  });
  // The card is on the canvas and on its way to the document; read the stored
  // copy only once it holds it.
  await expect
    .poll(async () => (await served()).moka.canvas[0].nodes.length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
}

/**
 * A marked window of a real film repainted into a candidate on the card it was
 * asked about, with the film the card shows left exactly as it was.
 *
 * The server needs a renderer to cut the window out and splice it back
 * (`MOKA_FFMPEG`, or `clip.ffmpegPath` in its config), and a converter that
 * declares a way to repaint a window; without either this case says so instead
 * of proving something else.
 */
test("a marked window is repainted into a candidate and the film on the card stays", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const protocol = await declaringVideoProtocol();
  test.skip(
    !HAS_RENDERER,
    "this run has no renderer for the server to cut and splice with",
  );
  test.skip(
    protocol === null,
    "no video converter on this machine declares a way to repaint a window",
  );
  const home = projectHome("canvas-segment");
  await forgetProjects();
  await page.goto("/");
  await page.setViewportSize({ width: 1280, height: 720 });
  await createProject(page, join(home, "project"), "Reel");
  await configureVideoModel("videographer", protocol!.id, protocol!.path);
  await boardWithFilm(page);

  const before = await served();
  const film = before.moka.canvas[0].nodes.find(
    (node) => node.kind === "video",
  )!;
  expect(film, "the film is on the canvas as a video card").toBeTruthy();
  const filmAssetId = film.data.assetId!;

  // The entry is offered because the model declares a way to do it.
  const bar = page.getByTestId("node-action-bar");
  await expect(bar).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("segment-open")).toBeEnabled({
    timeout: 15_000,
  });
  await page.getByTestId("segment-open").click();
  const dialog = page.getByTestId("segment-dialog");
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  // A window inside the film, typed rather than dragged: what the dialog sends
  // is the window the film holds.
  await dialog.getByTestId("segment-in-value").fill("1000");
  await dialog.getByTestId("segment-out-value").fill("2000");

  // What the server answers before anything is spent: the path, the film, the
  // window, the model, the length that comes back, and its warnings.
  await expect(dialog.getByTestId("segment-preflight")).toBeVisible({
    timeout: 30_000,
  });
  await expect(dialog.getByTestId("segment-path")).not.toBeEmpty();
  await expect(dialog.getByTestId("segment-source")).not.toBeEmpty();
  await expect(dialog.getByTestId("segment-window")).toContainText("1000 ms");
  await expect(dialog.getByTestId("segment-model")).not.toBeEmpty();
  await expect(dialog.getByTestId("segment-expected")).toContainText("ms");

  // One confirm runs it.
  await dialog.getByTestId("segment-confirm").click();
  const candidates = dialog.getByTestId("local-candidates");
  await expect(candidates).toBeVisible({ timeout: 180_000 });
  await expect(candidates).toContainText("Segment repaint");

  const after = await served();
  const card = after.moka.canvas[0].nodes.find((node) => node.id === film.id)!;
  // The complete new film is a candidate on this same card, and no card was
  // added for it.
  expect(after.moka.canvas[0].nodes).toHaveLength(
    before.moka.canvas[0].nodes.length,
  );
  const slots = card.data.resultSlots ?? [];
  const spliced = slots.find((slot) => slot.source?.tool === "segmentSplice");
  expect(spliced, "the repaint was filed as a candidate").toBeTruthy();
  expect(spliced!.source?.fromAssetId).toBe(filmAssetId);
  expect(
    after.moka.resources.videos.map((entry) => entry.id),
    "the new film is an ordinary film of the project",
  ).toContain(spliced!.assetId);
  // The film the card shows is still the film it was showing.
  expect(card.data.assetId).toBe(filmAssetId);
  await expect(
    page.getByTestId("video-card-face").locator("video"),
  ).toHaveAttribute("src", new RegExp(filmAssetId));

  forgetHome(home);
});

test("a model that declares no way to repaint a window is not offered the entry", async ({
  page,
}) => {
  const home = projectHome("canvas-segment-unsupported");
  await forgetProjects();
  await page.goto("/");
  await page.setViewportSize({ width: 1280, height: 720 });
  await createProject(page, join(home, "project"), "Reel Without A Model");
  // A video model speaking a protocol that promises nothing about windows.
  await configureVideoModel("plain-videographer", "openaiVideos", "/v1/videos");
  await boardWithFilm(page);
  await nameModelOnFilm(page, "plain-videographer");
  await page.reload();
  const canvas = page.getByTestId("canvas-surface");
  const alreadyOpen = await canvas
    .waitFor({ state: "visible", timeout: 20_000 })
    .then(() => true)
    .catch(() => false);
  if (!alreadyOpen) {
    const entry = await page.evaluate(async () => {
      const answer = await fetch("/api/v1/recent-projects");
      const recents = (await answer.json()) as { name: string; path: string }[];
      return recents[0]?.name ?? null;
    });
    await page
      .locator("button.launcher-recent")
      .filter({ hasText: entry ?? "" })
      .first()
      .click();
    await page
      .getByRole("group", { name: `Open ${entry}`, exact: true })
      .getByRole("button", { name: "Canvas", exact: true })
      .click();
  }
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press("Control+a");

  await expect(page.getByTestId("node-action-bar")).toBeVisible({
    timeout: 10_000,
  });
  const entry = page.getByTestId("segment-open");
  await expect(entry).toBeVisible({ timeout: 15_000 });
  await expect(entry).toBeDisabled();
  // The reason is on the button rather than left to be discovered by pressing
  // it, and it names what the model declares instead.
  const said = await entry.getAttribute("title");
  expect(said).toContain("videoEdit");

  forgetHome(home);
});
