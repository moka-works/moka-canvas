import { join } from "node:path";
import { expect, test } from "./fixtures";
import {
  APP,
  configureModels,
  createProject,
  forgetHome,
  forgetProjects,
  openAssetsRoom,
  projectHome,
} from "./helpers";
import { PROVIDER_ORIGIN, providerCalls } from "./mock-provider";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * A vision model is asked only by the explicit tag tool.
 *
 * The stand-in answers the tagging prompt with tag JSON, so what is asserted
 * is the real seam: the picture travels as an image part, the answer becomes
 * auto: tags on the shelf, and importing the file alone spends nothing.
 */
test("auto tagging reads the picture and writes marked tags on demand", async ({
  page,
}) => {
  const home = projectHome("assets-auto-tag");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, join(home, "project"), "Auto Tag");
  await configureModels([
    { id: "vision-text", capability: "text", alias: "Vision" },
  ]);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });

  const form = new FormData();
  form.append("file", new Blob([TINY_PNG], { type: "image/png" }), "still.png");
  const upload = await fetch(`${APP}/api/v1/projects/current/assets`, {
    method: "POST",
    body: form,
  });
  expect(upload.ok).toBe(true);
  const uploaded = (await upload.json()) as { entry: { id: string } };
  expect(await providerCalls()).toHaveLength(0);

  const called = await fetch(`${APP}/api/v1/agent/tools/asset.auto_tag`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      input: { assetId: uploaded.entry.id, language: "zh" },
      acknowledgeRisk: true,
      actor: "cli",
    }),
  });
  expect(called.ok).toBe(true);
  const answer = (await called.json()) as {
    ok: boolean;
    data: { tags: string[]; summary: string };
  };
  expect(answer.ok).toBe(true);
  expect(answer.data.tags).toEqual(
    expect.arrayContaining(["auto:rain", "auto:street"]),
  );

  const calls = await providerCalls();
  expect(calls).toHaveLength(1);
  expect(calls[0].images).toBe(1);

  const project = (await (
    await fetch(`${APP}/api/v1/projects/current`)
  ).json()) as {
    moka: { resources: { images: { id: string; tags?: string[] }[] } };
  };
  const stored = project.moka.resources.images.find(
    (entry) => entry.id === uploaded.entry.id,
  );
  expect(stored?.tags).toEqual(
    expect.arrayContaining(["auto:rain", "auto:street"]),
  );

  forgetHome(home);
});

test("the asset inspector tags on one press and not before", async ({
  page,
}) => {
  const home = projectHome("assets-auto-tag-ui");
  await forgetProjects();
  await page.goto("/");
  await createProject(page, join(home, "project"), "Auto Tag UI");
  await configureModels([
    { id: "vision-text", capability: "text", alias: "Vision" },
  ]);
  await fetch(`${PROVIDER_ORIGIN}/__reset`, { method: "POST" });

  await openAssetsRoom(page);
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "still.png",
    mimeType: "image/png",
    buffer: TINY_PNG,
  });
  await page.getByRole("button", { name: /^still\.png / }).click();
  const button = page.getByRole("button", { name: "Tag this asset" });
  await expect(button).toBeVisible();
  expect(await providerCalls()).toHaveLength(0);

  await button.click();
  await expect(page.getByTestId("assets-words")).toContainText("auto:rain");
  await expect(page.getByText("Rainy street")).toBeVisible();
  expect((await providerCalls())[0].images).toBe(1);

  forgetHome(home);
});
