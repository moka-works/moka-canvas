import { deserialize, serialize } from "bson";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "./fixtures";
import {
  backToLauncher,
  createProject,
  forgetProjects,
  openRecent,
  projectHome,
} from "./helpers";
import { PROVIDER_ORIGIN, providerCalls } from "./mock-provider";

interface Served {
  moka: {
    stories: {
      id: string;
      edit: {
        chapterCuts?: { chapterId: string; timelineId: string }[];
      };
    }[];
    timelines: { id: string; name: string; clips: { id: string }[] }[];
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

test("the canvas says what an assembly would do, asks nobody, and lays the cut down", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });
  await openStory(page, "canvas-assembly", "Assembly");

  const askedBefore = (await providerCalls()).length;

  // The entry sits in a folded block beside the stage bar.
  const block = page.getByTestId("production-assemble");
  const opened = await block.evaluate(
    (node) => (node as HTMLDetailsElement).open,
  );
  if (!opened) await block.locator("summary").click();
  await page.getByTestId("production-assemble-chapter-chapter-first").click();

  const dialog = page.getByTestId("assembly-dialog");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("assembly-scope")).toContainText("Episode 1");
  // What the plan would lay down, said before anything is laid down.
  await expect(page.getByTestId("assembly-units")).toHaveText("2 clips");
  await expect(page.getByTestId("assembly-seconds")).toContainText("7");
  await expect(page.getByTestId("assembly-track-pictures")).toContainText("2");
  await expect(page.getByTestId("assembly-used-actVideo-0")).toContainText(
    "asset-act-video",
  );
  // The card whose result the story is not using is named, not used.
  await expect(
    page.getByTestId(
      "assembly-unarchived-00000000-0000-7000-8000-0000000000c9",
    ),
  ).toBeVisible();
  // A line nobody has read is a warning with a hand on it, not a refusal.
  await expect(page.getByTestId("assembly-warnings")).toContainText(
    "This line has no recording yet",
  );
  await expect(page.getByTestId("assembly-preview")).toBeEnabled();

  // Reading the document asks no model for anything.
  expect(await providerCalls(), "a preflight asks nobody").toHaveLength(
    askedBefore,
  );

  await page.getByTestId("assembly-preview").click();

  // The cutting room opens onto the timeline this episode owns, and that
  // timeline holds the clips the plan named.
  await expect(page.getByTestId("clip-page")).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(
      async () => {
        const document = await served(page);
        const cut = document.moka.stories[0].edit.chapterCuts?.find(
          (held) => held.chapterId === "chapter-first",
        );
        return cut === undefined
          ? null
          : (document.moka.timelines.find(
              (held) => held.id === cut.timelineId,
            ) ?? null);
      },
      { timeout: 60_000 },
    )
    .toMatchObject({ name: "雨夜列车 · Episode 1" });
  const document = await served(page);
  const cut = document.moka.stories[0].edit.chapterCuts!.find(
    (held) => held.chapterId === "chapter-first",
  )!;
  const timeline = document.moka.timelines.find(
    (held) => held.id === cut.timelineId,
  )!;
  expect(timeline.clips.length).toBeGreaterThan(0);
  await expect(
    page
      .getByRole("tablist", { name: "Timelines" })
      .getByRole("tab", { name: timeline.name }),
  ).toHaveAttribute("aria-selected", "true");
});
