import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import {
  APP,
  createProject,
  forgetHome,
  forgetProjects,
  projectHome,
  showAssets,
} from "./helpers";
import { providerCalls } from "./mock-provider";

const HERE = dirname(fileURLToPath(import.meta.url));

interface Served {
  moka: {
    canvas: {
      id: string;
      nodes: {
        id: string;
        kind: string;
        title: string;
        data: { assetId?: string; generation?: { prompt?: string } };
      }[];
      edges: {
        id: string;
        source: { nodeId: string; portId: string };
        target: { nodeId: string; portId: string };
      }[];
    }[];
    resources: Record<
      string,
      { id: string; path: string; provenance?: unknown }[]
    >;
  };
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
 * the real decode says where its ffmpeg is with `MOKA_FFMPEG`.
 */
const RENDERER = process.env.MOKA_FFMPEG;
const HAS_RENDERER = Boolean(RENDERER) && !RENDERER!.includes("nonexistent");

/**
 * A frame taken out of a film, on the canvas beside the film it came from, and
 * then wired as the first frame of the shot that follows it.
 *
 * Nothing is asked of a model on the way: the film is decoded on this machine,
 * and connecting the picture is a wire and not a run — which is why the
 * stand-in provider is asked nothing at all by the end of it.
 *
 * The server has to be able to find ffmpeg for this to pass (`MOKA_FFMPEG`, or
 * `clip.ffmpegPath` in its config). Without one, the capture is refused with
 * FFMPEG_UNAVAILABLE and the bar says so in the server's own words — which is
 * the honest answer, and not the thing this case is here to prove.
 */
test("a captured frame becomes a picture card and then the next shot's first frame", async ({
  page,
}) => {
  test.skip(!HAS_RENDERER, "this run has no renderer for the server to reach");
  const home = projectHome("canvas-frames");
  await forgetProjects();
  await page.goto("/");
  await page.setViewportSize({ width: 1280, height: 720 });
  await createProject(page, join(home, "project"), "Reel");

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

  // The card offers the three frames its film can give, and "current" waits
  // until the card's own preview has shown the film and can say where it
  // stands — it is never a number the reader types.
  const bar = page.getByTestId("node-action-bar");
  await expect(bar).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("frame-capture-current")).toBeEnabled({
    timeout: 15_000,
  });
  // The card is on the canvas and on its way to the document; read the stored
  // copy only once it holds it.
  await expect
    .poll(async () => (await served()).moka.canvas[0].nodes.length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  const before = await served();
  const film = before.moka.canvas[0].nodes.find(
    (node) => node.kind === "video",
  )!;
  expect(film, "the film is on the canvas as a video card").toBeTruthy();
  // The stand-in provider is asked nothing on the way through, whatever the
  // rest of the suite has already asked it.
  const askedBefore = (await providerCalls()).length;

  // The last frame of the film, taken on the server and filed as a picture of
  // this project.
  await page.getByTestId("frame-capture-last").click();
  await expect
    .poll(async () => (await served()).moka.canvas[0].nodes.length, {
      timeout: 30_000,
    })
    .toBe(before.moka.canvas[0].nodes.length + 1);

  const captured = await served();
  const picture = captured.moka.canvas[0].nodes.find(
    (node) => node.kind === "image",
  );
  expect(picture, "the frame landed as a picture card of its own").toBeTruthy();
  expect(picture!.data.assetId).toBeTruthy();
  expect(
    captured.moka.resources.images.map((entry) => entry.id),
    "the frame is an ordinary picture of the project",
  ).toContain(picture!.data.assetId);
  // Beside the film, and not wired to anything yet.
  expect(
    captured.moka.canvas[0].edges.filter(
      (edge) => edge.target.portId === "firstFrame",
    ),
  ).toHaveLength(0);

  // The new card is the one chosen, and it is the only kind of card that is
  // offered the continuation.
  await expect(page.getByTestId("frame-continue")).toBeVisible({
    timeout: 10_000,
  });
  await page.getByTestId("frame-continue").click();
  const dialog = page.getByTestId("next-first-frame-dialog");
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  // This board has no card the story links, and the dialog says so rather than
  // passing an unrelated card off as the next shot.
  await expect(page.getByTestId("frame-targets-unlinked")).toBeVisible();
  await expect(page.getByTestId("frame-target")).toHaveCount(1);

  await page.getByTestId("frame-target").click();
  await expect(dialog).toHaveCount(0);

  // The wire is the reader's own edit, so it reaches the document a moment
  // after the dialog closes.
  await expect
    .poll(
      async () =>
        (await served()).moka.canvas[0].edges.filter(
          (edge) => edge.target.portId === "firstFrame",
        ).length,
      { timeout: 15_000 },
    )
    .toBe(1);

  const wired = await served();
  const arriving = wired.moka.canvas[0].edges.filter(
    (edge) => edge.target.portId === "firstFrame",
  );
  expect(arriving).toHaveLength(1);
  expect(arriving[0].source.nodeId).toBe(picture!.id);
  expect(arriving[0].target.nodeId).toBe(film.id);
  // The film's own ask was not touched, and nothing was generated.
  const shot = wired.moka.canvas[0].nodes.find((node) => node.id === film.id)!;
  expect(shot.data).toEqual(film.data);
  expect((await providerCalls()).length).toBe(askedBefore);

  forgetHome(home);
});

test("without a renderer the capture says so in the server's own words", async ({
  page,
}) => {
  test.skip(HAS_RENDERER, "this run has a renderer, so nothing is refused");
  const home = projectHome("canvas-frames-no-renderer");
  await forgetProjects();
  await page.goto("/");
  await page.setViewportSize({ width: 1280, height: 720 });
  await createProject(page, join(home, "project"), "Reel Without Renderer");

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
  await expect
    .poll(async () => (await served()).moka.canvas[0].nodes.length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  const before = await served();

  await page.getByTestId("frame-capture-last").click();
  // The whole of what the server said, and nothing added to the canvas.
  const refused = page.getByTestId("frame-capture-refused");
  await expect(refused).toBeVisible({ timeout: 20_000 });
  await expect(refused).toContainText("ffmpeg");
  expect((await served()).moka.canvas[0].nodes).toHaveLength(
    before.moka.canvas[0].nodes.length,
  );
});

/**
 * The frame the app files is the frame the renderer itself takes at that
 * moment, compared pixel for pixel rather than by eye.
 *
 * The app and this test ask the same ffmpeg for the same moment in the same
 * file; a picture that merely looked like a frame would still differ in the
 * pixels, and the difference is what this measures.
 */
test("a captured frame is the frame the renderer takes at that moment", async ({
  page,
}) => {
  test.skip(!HAS_RENDERER, "this run has no renderer for the server to reach");
  const home = projectHome("canvas-frames-content");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, join(home, "project"), "Frame Content");

  await showAssets(page);
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "clip.mp4",
    mimeType: "video/mp4",
    buffer: readFileSync(join(HERE, "fixtures", "clip.mp4")),
  });
  await page.getByTestId("asset-kind-video").click();
  await page.getByTestId("shelf-add-to-canvas").click();
  await expect
    .poll(async () => (await served()).moka.canvas[0].nodes.length, {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);

  const film = (await served()).moka.resources.videos[0];
  const captured = await fetch(
    `${APP}/api/v1/projects/current/assets/${film.id}/capture`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ at: { ms: 500 } }),
    },
  );
  expect(captured.status, await captured.clone().text()).toBe(201);
  const filed = (await captured.json()) as { entry: { path: string } };

  // The same moment, taken by this test rather than by the app.
  const reference = join(tmpdir(), `frame-reference-${Date.now()}.png`);
  execFileSync("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    "0.5",
    "-i",
    join(home, "project", film.path),
    "-frames:v",
    "1",
    reference,
  ]);

  const comparison = spawnSync("ffmpeg", [
    "-hide_banner",
    "-i",
    join(home, "project", filed.entry.path),
    "-i",
    reference,
    "-lavfi",
    "psnr",
    "-f",
    "null",
    "-",
  ]);
  const said = `${comparison.stderr?.toString() ?? ""}`;
  const average = /average:([\d.]+|inf)/.exec(said)?.[1];
  expect(average, said.slice(-400)).toBeTruthy();
  if (average !== "inf") {
    expect(Number(average), said.slice(-400)).toBeGreaterThan(38);
  }
});
