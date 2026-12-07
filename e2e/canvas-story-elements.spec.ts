import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "./fixtures";
import {
  configureModels,
  createProject,
  forgetHome,
  forgetProjects,
  projectHome,
} from "./helpers";
import { PAINTER, providerCalls, SPEAKER, STORYTELLER } from "./mock-provider";

const RECORDING = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "fixtures", "voice.wav"),
);

test.describe.configure({ timeout: 120_000 });

async function persistedKeeper(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka: {
        stories?: Array<{
          elements: Array<{
            name: string;
            description: string;
            voice?: Record<string, unknown>;
            main: {
              takes: unknown[];
              pending?: { takes: unknown[]; count: number };
            };
            variants?: Array<{
              name: string;
              description: string;
              main: { takes: unknown[]; pending?: unknown };
            }>;
          }>;
        }>;
      };
    };
    return body.moka.stories?.[0]?.elements.find(
      (element) => element.name === "Keeper",
    );
  });
}

test("a production canvas extracts elements, binds a voice and generates missing assets", async ({
  page,
}) => {
  const home = projectHome("canvas-story-elements");
  await forgetProjects();
  await configureModels([
    { id: PAINTER, capability: "image", alias: "Painter" },
    { id: STORYTELLER, capability: "text", alias: "Storyteller" },
    { id: SPEAKER, capability: "speech", alias: "Speaker" },
  ]);
  try {
    await page.goto("/");
    await createProject(page, join(home, "project"), "Canvas Elements");
    await page
      .getByRole("button", { name: "New short drama", exact: true })
      .click();
    const dialog = page.getByTestId("new-short-drama-dialog");
    await dialog.getByLabel("Name").fill("Night Train");
    await dialog
      .getByLabel("Idea / premise")
      .fill("The keeper changes into a blue coat in the second chapter.");
    await dialog.getByRole("button", { name: "Create short drama" }).click();

    // Start with the C05 production script and accept its two previewed chapters.
    await page.getByTestId("script-outline-chapters").fill("2");
    await page.getByTestId("script-generate-outline").click();
    await expect(page.getByTestId("script-outline-preview")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("script-outline-accept").click();
    await expect(page.getByTestId("script-outline-preview")).toHaveCount(0);
    await expect(page.getByTestId("script-chapter-title-1")).toBeVisible();

    await page.getByTestId("script-area-elements").click();
    await page.getByTestId("script-elements-extract").click();
    await expect(
      page.locator(".script-element-groups .story-element"),
    ).toHaveCount(4, { timeout: 45_000 });
    await expect(page.getByTestId("story-page")).toHaveCount(0);
    await expect(page.getByTestId("canvas-host")).toBeVisible();

    // The existing card leaf writes model, voice, pace, pitch, manner and the
    // uploaded recording directly to the canvas-linked StoryDocument.
    await page.getByTestId("story-element-advanced-Keeper").click();
    await page
      .getByTestId("story-voice-Keeper-model")
      .getByRole("combobox")
      .selectOption(SPEAKER);
    await page.getByTestId("story-voice-Keeper-tone").fill("keeper-canvas");
    await page.getByTestId("story-voice-Keeper-tone").blur();
    await page.getByTestId("story-voice-Keeper-rate").fill("1.15");
    await page.getByTestId("story-voice-Keeper-rate").blur();
    await page.getByTestId("story-voice-Keeper-pitch").fill("0.95");
    await page.getByTestId("story-voice-Keeper-pitch").blur();
    await page
      .getByTestId("story-voice-Keeper-manner")
      .fill("Low and unhurried");
    await page.getByTestId("story-voice-Keeper-manner").blur();
    await page.getByTestId("story-voice-Keeper-reference-file").setInputFiles({
      name: "keeper-canvas.wav",
      mimeType: "audio/wav",
      buffer: RECORDING,
    });
    await expect
      .poll(async () => (await persistedKeeper(page))?.voice)
      .toMatchObject({
        model: SPEAKER,
        voice: "keeper-canvas",
        rate: 1.15,
        pitch: 0.95,
        instructions: "Low and unhurried",
      });
    await expect
      .poll(async () => (await persistedKeeper(page))?.voice?.referenceAssetId)
      .toBeTruthy();

    // Selected means every missing form of that element. Two pictures per view
    // stay pending until the reader chooses, all behind this one confirmation.
    await page.getByTestId("script-art-scope").selectOption("selected");
    await page.getByTestId("story-element-select-Keeper").check();
    await page.getByTestId("script-art-generate-count").selectOption("2");
    await expect(page.getByTestId("script-art-count")).toContainText(
      "2 views · 4 pictures",
    );
    await page.getByTestId("script-art-generate").click();
    const preflight = page.getByTestId("script-art-preflight");
    await expect(preflight).toBeVisible();
    await expect(preflight.locator("tbody tr")).toHaveCount(2);
    await expect(preflight).toContainText("Keeper · Blue coat");
    await expect(preflight).toContainText(
      "2 views · 4 pictures · 1 model waves",
    );
    await page.getByTestId("script-art-preflight-confirm").click();
    await expect(preflight).toHaveCount(0);

    const keeper = page.getByTestId("story-element-character-Keeper");
    await expect(keeper.getByTestId("story-slot-main-candidates")).toBeVisible({
      timeout: 60_000,
    });
    await keeper.getByTestId("story-slot-main-candidates").click();
    await page.getByTestId("story-candidate-0").click();
    await page.getByTestId("story-candidates-confirm").click();
    await expect
      .poll(async () => (await persistedKeeper(page))?.main.takes.length)
      .toBe(2);
    expect((await persistedKeeper(page))?.main.pending).toBeUndefined();

    await keeper
      .getByTestId("story-element-form-Keeper")
      .selectOption({ label: "Blue coat" });
    await expect(
      keeper.getByTestId("story-slot-main-candidates"),
    ).toBeVisible();
    await keeper.getByTestId("story-slot-main-candidates").click();
    await page.getByTestId("story-candidate-1").click();
    await page.getByTestId("story-candidates-confirm").click();
    await expect
      .poll(
        async () =>
          (await persistedKeeper(page))?.variants?.find(
            (variant) => variant.name === "Blue coat",
          )?.main.takes.length,
      )
      .toBe(2);

    // A prose edit is saved without any hidden redraw request.
    const before = (await providerCalls()).filter((call) =>
      call.path.includes("/images"),
    ).length;
    await keeper
      .getByTestId("story-element-description-Keeper")
      .fill("The same face, blue coat, black trousers and black shoes.");
    await keeper.getByTestId("story-element-description-Keeper").blur();
    await expect
      .poll(
        async () =>
          (await persistedKeeper(page))?.variants?.find(
            (variant) => variant.name === "Blue coat",
          )?.description,
      )
      .toContain("black trousers");
    expect(
      (await providerCalls()).filter((call) => call.path.includes("/images"))
        .length,
    ).toBe(before);
    await expect(page.getByTestId("story-page")).toHaveCount(0);
  } finally {
    forgetHome(home);
  }
});
