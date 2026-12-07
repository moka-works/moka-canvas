import { deserialize, serialize } from "bson";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "./fixtures";
import {
  backToLauncher,
  configureModels,
  createProject,
  forgetProjects,
  openRecent,
  projectHome,
} from "./helpers";
import { PROVIDER_ORIGIN, providerCalls, SPEAKER } from "./mock-provider";

interface Served {
  moka: {
    metadata: { revision: number };
    canvas: {
      id: string;
      nodes: { id: string; kind: string; title: string }[];
    }[];
    stories: {
      chapters: {
        id: string;
        acts: {
          id: string;
          keyframes: {
            id: string;
            dialogue: { id: string }[];
            voices?: { lineId: string; slot: { takes: unknown[] } }[];
          }[];
        }[];
      }[];
    }[];
  };
}

async function served(page: Page): Promise<Served> {
  return page.evaluate(async () => {
    const answer = await fetch("/api/v1/projects/current");
    return (await answer.json()) as unknown as Served;
  });
}

/** The story fixture, opened on the canvas that is linked to it. */
async function openStory(
  page: Page,
  slug: string,
  name: string,
): Promise<void> {
  const home = projectHome(slug);
  const root = join(home, "project");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, root, name);
  await backToLauncher(page);
  const fixture = readFileSync(join("fixtures", "canvas-story.canvas.moka"));
  const parsed = deserialize(fixture.subarray(4)) as {
    canvas: { viewport: { x: number; y: number; zoom: number } }[];
  };
  parsed.canvas[0].viewport = { x: -180, y: 270, zoom: 0.5 };
  writeFileSync(
    join(root, "canvas.moka"),
    Buffer.concat([fixture.subarray(0, 4), Buffer.from(serialize(parsed))]),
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
}

/** The first act's lines, and whether each already has a current recording. */
async function linesOf(
  page: Page,
): Promise<{ id: string; recorded: boolean }[]> {
  const document = await served(page);
  const act = document.moka.stories[0].chapters[0].acts[0];
  return act.keyframes.flatMap((frame) =>
    frame.dialogue.map((line) => ({
      id: line.id,
      recorded: (frame.voices ?? []).some(
        (voice) => voice.lineId === line.id && voice.slot.takes.length > 0,
      ),
    })),
  );
}

async function audioCards(page: Page): Promise<number> {
  const document = await served(page);
  return document.moka.canvas[0].nodes.filter((node) => node.kind === "audio")
    .length;
}

test("one ask reads an act's lines aloud, and the result says what happened to each", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureModels([
    { id: SPEAKER, capability: "speech", alias: "Speaker" },
  ]);
  await openStory(page, "canvas-voice-batch", "Voice Batch");

  const before = await linesOf(page);
  expect(before.length, "the act has lines to read").toBeGreaterThan(0);
  const askedBefore = (await providerCalls()).length;

  // The entry sits in a folded block beside the stage bar.
  const block = page.getByTestId("production-dubbing");
  const open = await block.evaluate(
    (node) => (node as HTMLDetailsElement).open,
  );
  if (!open) await block.locator("summary").click();
  await page.getByTestId("production-dub-act-act-1").click();

  const dialog = page.getByTestId("voice-batch-dialog");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("voice-batch-lines")).toContainText(
    `${before.length} line`,
  );
  // The plan says what the resolver fell back to, and asks nobody yet.
  await expect(page.getByTestId("voice-batch-fallbacks")).toBeVisible();
  expect(await providerCalls(), "a plan asks nobody").toHaveLength(askedBefore);

  await page.getByTestId("voice-batch-confirm").click();

  // Every line gets its own status, and the story ends up holding a recording
  // for each of them.
  await expect(
    page.locator('[data-testid^="voice-batch-status-"]'),
  ).toHaveCount(before.length, { timeout: 60_000 });
  await expect
    .poll(
      async () => (await linesOf(page)).filter((line) => line.recorded).length,
      { timeout: 60_000 },
    )
    .toBe(before.length);
});

test("dubbing is folded to one row per shot until the reader expands it", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await configureModels([
    { id: SPEAKER, capability: "speech", alias: "Speaker" },
  ]);
  await openStory(page, "canvas-voice-rows", "Voice Rows");

  const cardsBefore = await audioCards(page);

  // One row for the shot, saying how many of its lines are recorded, and no
  // per-line card made for the reader to wade through.
  await expect(page.getByTestId("voice-row-frame-1")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId("voice-row-recorded-frame-1")).toBeVisible();
  await expect(page.getByTestId("voice-row-missing-frame-1")).toBeVisible();
  expect(await audioCards(page), "folding makes no cards").toBe(cardsBefore);

  // Expanding shows that shot's lines; folding again takes none of them away.
  await page.getByTestId("voice-row-toggle-frame-1").click();
  await expect
    .poll(() => audioCards(page), { timeout: 20_000 })
    .toBeGreaterThan(cardsBefore);
  const expanded = await audioCards(page);
  await page.getByTestId("voice-row-toggle-frame-1").click();
  await expect.poll(() => audioCards(page), { timeout: 20_000 }).toBe(expanded);
});
