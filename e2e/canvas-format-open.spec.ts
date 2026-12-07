import { deserialize, serialize } from "bson";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./fixtures";
import {
  backToLauncher,
  createProject,
  forgetHome,
  openRecent,
  projectHome,
} from "./helpers";

test("an old canvas keeps readable nodes, reports dropped parts and leaves its file alone", async ({
  page,
}) => {
  const home = projectHome("format-open");
  const root = join(home, "project");
  try {
    await page.goto("/");
    await createProject(page, root, "Format Open");
    await backToLauncher(page);

    const path = join(root, "canvas.moka");
    const original = readFileSync(path);
    const document = deserialize(original.subarray(4)) as {
      canvas: {
        nodes: Record<string, unknown>[];
        edges: Record<string, unknown>[];
      }[];
    };
    const now = "2026-01-01T00:00:00.000Z";
    document.canvas[0].nodes.push(
      {
        id: "readable-node",
        kind: "text",
        title: "Still here",
        bounds: { x: 0, y: 0, width: 280, height: 200 },
        zIndex: 0,
        ports: [],
        data: { content: "Readable content" },
        story: 42,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "future-node",
        kind: "futureKind",
        title: "Unknown",
        bounds: { x: 400, y: 0, width: 280, height: 200 },
        zIndex: 0,
        ports: [],
        data: {},
        createdAt: now,
        updatedAt: now,
      },
    );
    document.canvas[0].edges.push({
      id: "future-edge",
      source: { nodeId: "readable-node", portId: "out" },
      target: { nodeId: "future-node", portId: "text" },
      createdAt: now,
    });
    const damaged = Buffer.concat([
      original.subarray(0, 4),
      Buffer.from(serialize(document)),
    ]);
    writeFileSync(path, damaged);

    await openRecent(page, "Format Open");
    const dialog = page.getByTestId("format-drops-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("dropped 1 nodes, 1 edges and 1 fields");
    await expect(dialog).toContainText("future-node");
    await expect(dialog).toContainText("invalidField");
    expect(readFileSync(path).equals(damaged)).toBe(true);

    await dialog.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByTestId("canvas-surface")).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(readFileSync(path).equals(damaged)).toBe(true);

    const served = await page.evaluate(async () => {
      const response = await fetch("/api/v1/projects/current");
      return (await response.json()) as {
        moka: { canvas: { nodes: { id: string; story?: unknown }[] }[] };
      };
    });
    expect(served.moka.canvas[0].nodes.map((node) => node.id)).toEqual([
      "readable-node",
    ]);
    expect(served.moka.canvas[0].nodes[0].story).toBeUndefined();

    await page.getByTestId("format-report-button").click();
    await expect(page.getByTestId("format-drops-dialog")).toBeVisible();
    await page
      .getByTestId("format-drops-dialog")
      .getByRole("button", { name: "Continue" })
      .click();
    await expect(page.getByTestId("format-drops-dialog")).toHaveCount(0);
    expect(readFileSync(path).equals(damaged)).toBe(true);
  } finally {
    forgetHome(home);
  }
});
