import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "./fixtures";
import { designPoints, designX } from "./clip-pointer";
import {
  createProject,
  forgetHome,
  forgetProjects,
  newTimeline,
  openClipRoom,
  projectHome,
} from "./helpers";

// A tiny valid PNG (1x1 transparent pixel), as the media shelf spec uses.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSET_DRAG_MIME = "application/x-moka-asset";

/**
 * Positions the gestures are measured in, at the room's design scale.
 *
 * The scale is 60px/s, so a hundred pixels is five seconds of cut and the
 * arithmetic in the assertions reads straight off them: a picture dropped at
 * 300 starts at 5,000ms and is four seconds long, and one dropped at 600
 * starts at 10,000ms — two seconds past its tail. The room draws at whatever
 * scale and scroll it has, so every position is run through `designX` before
 * it becomes a pointer coordinate; a moment past a narrow canvas is brought
 * into view by zooming out first.
 */
const PX_PER_SEC = 60;
const DROP_X = 300;
const SECOND_DROP_X = 600;
/** A press in the middle of a block, clear of either edge's six pixels. */
const CLIP_BODY_X = 400;
const SECOND_BODY_X = 630;
/** How far the second block is dragged to bring its head 50ms off the tail. */
const SNAP_SHIFT_MS = 950;

/** The browser's drag data, as much of it as this suite uses. */
interface DragData {
  setData(type: string, value: string): void;
}

/**
 * Drops a shelf asset on the canvas by dispatch rather than by mouse.
 *
 * A real drag from the shelf is the platform's own machinery, and a synthetic
 * one states exactly what the room reads: the id under the shelf's type, and
 * the pointer where the reader let go. This is the same helper the edits spec
 * uses; the gestures below are the real mouse, since a canvas pointer session
 * is not HTML5 drag and drop.
 */
async function dropAssetOnTimeline(
  page: Page,
  assetId: string,
  at: { x: number; y: number },
) {
  const box = await canvasBox(page);
  await page.evaluate(
    ({ assetId, clientX, clientY, mime }) => {
      const Browser = globalThis as unknown as {
        DataTransfer: new () => DragData;
        DragEvent: new (type: string, init: Record<string, unknown>) => unknown;
        document: {
          querySelector(selector: string): {
            dispatchEvent(event: unknown): boolean;
          } | null;
        };
      };
      const canvas = Browser.document.querySelector(".clip-tl-canvas");
      if (!canvas) throw new Error("the timeline canvas is not there");
      const data = new Browser.DataTransfer();
      data.setData(mime, assetId);
      const init = {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        dataTransfer: data,
      };
      canvas.dispatchEvent(new Browser.DragEvent("dragover", init));
      canvas.dispatchEvent(new Browser.DragEvent("drop", init));
    },
    {
      assetId,
      clientX: box.x + at.x,
      clientY: box.y + at.y,
      mime: ASSET_DRAG_MIME,
    },
  );
}

function timeline(page: Page) {
  return page.locator(".clip-timeline");
}

async function canvasBox(page: Page) {
  const box = await page.locator(".clip-tl-canvas").boundingBox();
  if (!box) throw new Error("the timeline canvas is not there");
  return box;
}

/** Where a row's centre sits on the page, read off the header drawn beside it. */
async function rowCenter(page: Page, trackName: string) {
  const box = await page
    .locator(".clip-tl-header-row", { hasText: trackName })
    .boundingBox();
  if (!box) throw new Error(`the ${trackName} header is not there`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** One block as the test seam writes it: `id@trackId:start:duration`. */
interface Span {
  id: string;
  trackId: string;
  startMs: number;
  durationMs: number;
}

async function spans(page: Page): Promise<Span[]> {
  const raw = (await timeline(page).getAttribute("data-clip-spans")) ?? "";
  return raw
    .split(";")
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [id, rest] = entry.split("@");
      const [trackId, start, duration] = rest.split(":");
      return {
        id,
        trackId,
        startMs: Number(start),
        durationMs: Number(duration),
      };
    });
}

/** The block at a start time, within the frame a pointer lands on. */
function atStart(list: Span[], startMs: number): Span | undefined {
  return list.find((span) => Math.abs(span.startMs - startMs) <= 50);
}

/** A fresh project already standing in the cutting room, with room to cut in. */
async function clipRoom(page: Page, name: string): Promise<string> {
  const home = projectHome("clip-editing");
  await forgetProjects();
  // A window tall enough that four rows and the ruler are all on screen:
  // the rows are addressed by their header's own box, which is only true of
  // a row that has not been scrolled under the toolbar.
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto("/");
  await createProject(page, join(home, "project"), name);
  await openClipRoom(page);
  return home;
}

/** Imports one picture through the shelf's own input, and waits for its row. */
async function importPicture(page: Page, name: string) {
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name,
    mimeType: "image/png",
    buffer: TINY_PNG,
  });
  await expect(
    page.getByRole("button", {
      name: new RegExp(`^${name.replace(/\./g, "\\.")} `),
    }),
  ).toBeVisible({ timeout: 10_000 });
}

/** The id the document filed the picture under, read from the server. */
async function filedId(page: Page, name: string): Promise<string> {
  return page.evaluate(async (wanted) => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: { resources?: Record<string, { id: string; name: string }[]> };
    };
    const books = Object.values(body.moka?.resources ?? {});
    for (const entries of books) {
      const found = entries.find((entry) => entry.name === wanted);
      if (found) return found.id;
    }
    return "";
  }, name);
}

/** A drag of the real mouse, in steps: a session needs the moves between. */
async function drag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

/** Drops one picture at the given canvas x, on the Video 1 row. */
async function dropOne(page: Page, name: string, canvasX: number) {
  await importPicture(page, name);
  const assetId = await filedId(page, name);
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  await dropAssetOnTimeline(page, assetId, {
    x: await designX(page, canvasX),
    y: video.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");
  return assetId;
}

test("a block dragged along its row moves by the pointer's own distance", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Drag");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  // 120px at 60px/s is two seconds; the magnet has nothing to catch on, so
  // the block lands on the frame the pointer's distance names. A pointer
  // coordinate rounds to a device pixel, hence the frame's own tolerance.
  const toX = await designX(page, CLIP_BODY_X + 120);
  const fromX = await designX(page, CLIP_BODY_X);
  await drag(
    page,
    { x: box.x + fromX, y: video.y },
    { x: box.x + toX, y: video.y },
  );
  await expect
    .poll(async () => atStart(await spans(page), 7_000))
    .toBeDefined();
  expect((await spans(page))[0].startMs).not.toBe(5_000);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await spans(page))[0]?.startMs).toBe(5_000);

  forgetHome(home);
});

test("the right edge pulled left shortens the block", async ({ page }) => {
  const home = await clipRoom(page, "Editing Trim");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  const start = (await spans(page))[0].startMs;
  const end = start + (await spans(page))[0].durationMs;
  const endX = (end / 1_000) * PX_PER_SEC;
  // The margin inside the tail: a press exactly on the edge reads as the
  // empty space past it, so the grab is a few pixels in from it. 120px at
  // 60px/s takes two of the four seconds away, within a frame.
  const [edgeX, shorterX] = await designPoints(page, [endX, endX - 120]);
  await drag(
    page,
    { x: box.x + edgeX - 4, y: video.y },
    { x: box.x + shorterX - 4, y: video.y },
  );
  await expect
    .poll(async () => {
      const clip = (await spans(page))[0];
      return clip === undefined
        ? false
        : Math.abs(clip.startMs + clip.durationMs - 7_000) <= 50;
    })
    .toBe(true);
  await expect
    .poll(async () =>
      Math.abs(((await spans(page))[0]?.durationMs ?? 0) - 2_000),
    )
    .toBeLessThanOrEqual(50);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await spans(page))[0]?.durationMs).toBe(4_000);

  forgetHome(home);
});

/**
 * A small valid WAV: a header, then a few seconds of silence.
 *
 * A file with a real length, which the server's probe measures on import —
 * what a trim is bounded by is part of what the test below is about.
 */
function toneWav(seconds: number): Buffer {
  const rate = 8000;
  const samples = rate * seconds;
  const dataBytes = samples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}

/** The block's own window into its file, as the document has it written down. */
interface ClipWindow {
  startMs: number;
  durationMs: number;
  inPointMs: number;
  outPointMs: number;
}

async function clipWindow(page: Page): Promise<ClipWindow | null> {
  return page.evaluate(async () => {
    const response = await fetch("/api/v1/projects/current");
    const body = (await response.json()) as {
      moka?: {
        timelines?: {
          clips?: {
            startMs: number;
            durationMs: number;
            inPointMs: number;
            outPointMs: number;
          }[];
        }[];
      };
    };
    const clip = body.moka?.timelines?.[0]?.clips?.[0];
    return clip
      ? {
          startMs: clip.startMs,
          durationMs: clip.durationMs,
          inPointMs: clip.inPointMs,
          outPointMs: clip.outPointMs,
        }
      : null;
  });
}

/** Waits for the document to read the block's window as wanted, within a frame. */
async function expectWindow(
  page: Page,
  wanted: Partial<ClipWindow>,
): Promise<void> {
  const keys = Object.keys(wanted) as (keyof ClipWindow)[];
  await expect
    .poll(async () => {
      const window = await clipWindow(page);
      if (!window) return false;
      return keys.every((key) => Math.abs(window[key] - wanted[key]!) <= 40);
    })
    .toBe(true);
}

test("a sound block is trimmed to a piece of its own file", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Sound Trim");
  await newTimeline(page, "Timeline 1");
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "tone.wav",
    mimeType: "audio/wav",
    buffer: toneWav(5),
  });
  await page.getByTestId("asset-kind-audio").click();
  await expect(page.getByRole("button", { name: /^tone\.wav / })).toBeVisible({
    timeout: 10_000,
  });
  const assetId = await filedId(page, "tone.wav");
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const audio = await rowCenter(page, "Audio 1");
  await dropAssetOnTimeline(page, assetId, {
    x: await designX(page, DROP_X),
    y: audio.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");

  // Dropped whole: the block reads its file from head to tail.
  await expectWindow(page, { inPointMs: 0, outPointMs: 5_000 });
  const dropped = (await clipWindow(page))!;
  expect(dropped.startMs).toBe(5_000);
  // Both edges are written at the design scale; a shift is another place on
  // that scale, converted together with the edge so the drag's two ends
  // always come from one view.
  const tailDesign = (window: ClipWindow) =>
    ((window.startMs + window.durationMs) / 1_000) * PX_PER_SEC;
  const headDesign = (window: ClipWindow) =>
    (window.startMs / 1_000) * PX_PER_SEC;

  // The tail pulled left leaves the block reading less of the file: the
  // block shrinks and the window's far end moves in with it.
  {
    const [from, to] = await designPoints(page, [
      tailDesign(dropped),
      tailDesign(dropped) - 120,
    ]);
    await drag(
      page,
      { x: box.x + from - 4, y: audio.y },
      { x: box.x + to - 4, y: audio.y },
    );
  }
  await expectWindow(page, {
    startMs: 5_000,
    inPointMs: 0,
    outPointMs: 3_000,
  });

  // The same edge pulled right stops at the file's own end, whatever the
  // pointer asks for.
  const shortened = (await clipWindow(page))!;
  {
    const [from, to] = await designPoints(page, [
      tailDesign(shortened),
      tailDesign(shortened) + 240,
    ]);
    await drag(
      page,
      { x: box.x + from - 4, y: audio.y },
      { x: box.x + to - 4, y: audio.y },
    );
  }
  await expectWindow(page, { outPointMs: 5_000, durationMs: 5_000 });

  // The head pulled right skips into the file: the block starts later on
  // the cut and reads from further in...
  const whole = (await clipWindow(page))!;
  {
    const [from, to] = await designPoints(page, [
      headDesign(whole),
      headDesign(whole) + 60,
    ]);
    await drag(
      page,
      { x: box.x + from + 4, y: audio.y },
      { x: box.x + to + 4, y: audio.y },
    );
  }
  await expectWindow(page, {
    startMs: 6_000,
    durationMs: 4_000,
    inPointMs: 1_000,
    outPointMs: 5_000,
  });

  // ...and pulled left it stops where the file's own head is.
  const skipped = (await clipWindow(page))!;
  {
    const [from, to] = await designPoints(page, [
      headDesign(skipped),
      headDesign(skipped) - 120,
    ]);
    await drag(
      page,
      { x: box.x + from + 4, y: audio.y },
      { x: box.x + to + 4, y: audio.y },
    );
  }
  await expectWindow(page, { startMs: 5_000, inPointMs: 0 });

  forgetHome(home);
});

test("a block is dragged onto another row of the same kind", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Cross Track");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  // The corner's plus grows the cut a row; it lands at the top of the stack.
  await page.getByTestId("track-add").click();
  await page
    .getByRole("menu", { name: "Add track" })
    .getByRole("menuitem", { name: "Video track", exact: true })
    .click();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "4");
  const secondId = await page
    .locator(".clip-tl-header-row", { hasText: "Video 2" })
    .getAttribute("data-track-id");
  expect(secondId).not.toBeNull();

  const box = await canvasBox(page);
  const first = await rowCenter(page, "Video 1");
  const second = await rowCenter(page, "Video 2");
  const bodyX = await designX(page, CLIP_BODY_X);
  await drag(
    page,
    { x: box.x + bodyX, y: first.y },
    { x: box.x + bodyX, y: second.y },
  );
  await expect.poll(async () => (await spans(page))[0]?.trackId).toBe(secondId);

  forgetHome(home);
});

test("the magnet catches a head on the block ahead, and its absence does not", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Snap");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);
  // A second picture lands two seconds past the first one's tail. The canvas
  // is only as wide as the room leaves it, so both blocks and the drag are
  // measured inside the same screenful.
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  await importPicture(page, "two.png");
  const second = await filedId(page, "two.png");
  await dropAssetOnTimeline(page, second, {
    x: await designX(page, SECOND_DROP_X),
    y: video.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");
  await expect
    .poll(async () => (await spans(page)).map((span) => span.startMs))
    .toContain(10_000);

  // The drag leaves the second head 50ms past the first tail — inside the
  // eight pixels the magnet reaches — so the release lands exactly on it.
  const shiftPx = (SNAP_SHIFT_MS / 1_000) * PX_PER_SEC;
  const [snapFrom, snapTo] = await designPoints(page, [
    SECOND_BODY_X,
    SECOND_BODY_X - shiftPx,
  ]);
  await drag(
    page,
    { x: box.x + snapFrom, y: video.y },
    { x: box.x + snapTo, y: video.y },
  );
  await expect
    .poll(async () =>
      (await spans(page)).some((span) => span.startMs === 9_000),
    )
    .toBe(true);
  expect((await spans(page)).some((span) => span.startMs === 5_000)).toBe(true);

  // With the magnet off the same drag lands where the pointer left it.
  await page.getByTestId("clip-snap").click();
  await expect(page.getByTestId("clip-snap")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await drag(
    page,
    { x: box.x + snapTo, y: video.y },
    { x: box.x + snapFrom, y: video.y },
  );
  await expect
    .poll(async () =>
      (await spans(page)).some((span) => Math.abs(span.startMs - 9_950) <= 50),
    )
    .toBe(true);
  expect((await spans(page)).some((span) => span.startMs === 9_000)).toBe(
    false,
  );

  forgetHome(home);
});

/**
 * Hangs one shelf file over the canvas at a point, the way a drag would.
 *
 * The drag states itself the way a real one does: begun on the row that
 * carries the file, its data riding the shelf's own type. What the room
 * writes down as the block it would land as is read back after the frame
 * that draws it.
 */
async function hoverAssetOnTimeline(
  page: Page,
  assetId: string,
  at: { x: number; y: number },
): Promise<string> {
  const box = await canvasBox(page);
  return page.evaluate(
    async ({ assetId, clientX, clientY }) => {
      const Browser = globalThis as unknown as {
        DataTransfer: new () => DragData;
        DragEvent: new (type: string, init: Record<string, unknown>) => unknown;
        document: {
          querySelector(selector: string): {
            dispatchEvent(event: unknown): boolean;
            getAttribute(name: string): string | null;
          } | null;
        };
        requestAnimationFrame(callback: () => void): number;
      };
      const row = Browser.document.querySelector(
        `[data-asset-id="${assetId}"]`,
      );
      const canvas = Browser.document.querySelector(".clip-tl-canvas");
      const room = Browser.document.querySelector(".clip-timeline");
      if (!row || !canvas || !room) {
        throw new Error("the row or the timeline is not there");
      }
      const data = new Browser.DataTransfer();
      row.dispatchEvent(
        new Browser.DragEvent("dragstart", {
          bubbles: true,
          dataTransfer: data,
        }),
      );
      canvas.dispatchEvent(
        new Browser.DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          clientX,
          clientY,
          dataTransfer: data,
        }),
      );
      // The ghost is drawn on the frame the room schedules; this is that frame.
      await new Promise<void>((settle) =>
        Browser.requestAnimationFrame(() => settle()),
      );
      return room.getAttribute("data-drop-preview") ?? "";
    },
    { assetId, clientX: box.x + at.x, clientY: box.y + at.y },
  );
}

test("a file dragged over the rows wears the block it would land as", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Ghost");
  await newTimeline(page, "Timeline 1");
  await importPicture(page, "one.png");
  const assetId = await filedId(page, "one.png");
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  const at = (canvasX: number) => ({ x: canvasX, y: video.y - box.y });

  // The pointer's own frame, and the picture's own four seconds.
  const drawn = await hoverAssetOnTimeline(
    page,
    assetId,
    at(await designX(page, DROP_X)),
  );
  const [trackId, startMs, durationMs] = drawn.split(":");
  expect(trackId).not.toBe("");
  expect(Math.abs(Number(startMs) - 5_000)).toBeLessThanOrEqual(50);
  expect(Number(durationMs)).toBe(4_000);

  // The ghost follows the pointer, and the release lands the very block it
  // wore — not a block a frame away from it.
  const secondX = await designX(page, SECOND_DROP_X);
  const moved = await hoverAssetOnTimeline(page, assetId, at(secondX));
  expect(Math.abs(Number(moved.split(":")[1]) - 10_000)).toBeLessThanOrEqual(
    50,
  );
  await dropAssetOnTimeline(page, assetId, at(secondX));
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");
  const landed = (await spans(page))[0];
  expect(`${landed.trackId}:${landed.startMs}:${landed.durationMs}`).toBe(
    moved,
  );
  await expect(timeline(page)).toHaveAttribute("data-drop-preview", "");

  forgetHome(home);
});

test("a marquee catches the blocks it covers, and Delete clears them", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Marquee");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);
  await importPicture(page, "two.png");
  const second = await filedId(page, "two.png");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  await dropAssetOnTimeline(page, second, {
    x: await designX(page, SECOND_DROP_X),
    y: video.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");

  // From the empty space ahead of the first block, across both of them,
  // staying inside the screenful the canvas holds.
  const [fromX, toX] = await designPoints(page, [200, 660]);
  await drag(
    page,
    { x: box.x + fromX, y: video.y },
    { x: box.x + toX, y: video.y },
  );
  await expect
    .poll(
      async () =>
        ((await timeline(page).getAttribute("data-selected-clip-ids")) ?? "")
          .split(",")
          .filter(Boolean).length,
    )
    .toBe(2);

  await page.keyboard.press("Delete");
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "0");
  await page.keyboard.press("Control+z");
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");

  forgetHome(home);
});

test("a locked row refuses the drag until it is unlocked", async ({ page }) => {
  const home = await clipRoom(page, "Editing Lock");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);
  const before = await timeline(page).getAttribute("data-clip-spans");

  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  const lock = page
    .locator(".clip-tl-header-row", { hasText: "Video 1" })
    .getByTestId("track-lock");
  await lock.click();
  await expect(lock).toHaveAttribute("aria-pressed", "true");

  const [lockFrom, lockTo] = await designPoints(page, [
    CLIP_BODY_X,
    CLIP_BODY_X + 120,
  ]);
  await drag(
    page,
    { x: box.x + lockFrom, y: video.y },
    { x: box.x + lockTo, y: video.y },
  );
  await expect(page.locator(".toast").first()).toContainText(
    "That track is locked",
  );
  expect(await timeline(page).getAttribute("data-clip-spans")).toBe(before);

  await lock.click();
  await expect(lock).toHaveAttribute("aria-pressed", "false");
  await drag(
    page,
    { x: box.x + lockFrom, y: video.y },
    { x: box.x + lockTo, y: video.y },
  );
  await expect
    .poll(async () => ((await spans(page))[0]?.startMs ?? 0) > 6_500)
    .toBe(true);

  forgetHome(home);
});

test("the right-click menus duplicate a block and grow the stack", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Menus");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  await page.mouse.click(box.x + (await designX(page, CLIP_BODY_X)), video.y, {
    button: "right",
  });
  const clipMenu = page.getByRole("menu", { name: "Timeline menu" });
  await expect(clipMenu).toBeVisible();
  await clipMenu
    .getByRole("menuitem", { name: "Duplicate", exact: true })
    .click();
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");

  // A right-click on the empty space ahead offers the whole cut; the header's
  // own menu renames the row in place and grows the stack.
  await page.mouse.click(box.x + 100, video.y, { button: "right" });
  await expect(clipMenu).toBeVisible();
  await clipMenu
    .getByRole("menuitem", { name: "Select all", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        ((await timeline(page).getAttribute("data-selected-clip-ids")) ?? "")
          .split(",")
          .filter(Boolean).length,
    )
    .toBe(2);

  const header = page.locator(".clip-tl-header-row", { hasText: "Video 1" });
  await header.click({ button: "right" });
  const trackMenu = page.getByRole("menu", { name: "Track menu" });
  await expect(trackMenu).toBeVisible();
  await trackMenu
    .getByRole("menuitem", { name: "Add track above", exact: true })
    .click();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "4");

  await page
    .locator(".clip-tl-header-row", { hasText: "Video 1" })
    .click({ button: "right" });
  await trackMenu
    .getByRole("menuitem", { name: "Rename…", exact: true })
    .click();
  const nameField = page.getByLabel("Track name");
  await nameField.fill("Main");
  await nameField.press("Enter");
  await expect(
    page.locator(".clip-tl-header-row", { hasText: "Main" }),
  ).toBeVisible();

  forgetHome(home);
});

test("a drop inserts by default, and the toolbar can overwrite instead", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Insert");
  await newTimeline(page, "Timeline 1");
  await importPicture(page, "one.png");
  const assetId = await filedId(page, "one.png");
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  const at = { x: await designX(page, DROP_X), y: video.y - box.y };

  await dropAssetOnTimeline(page, assetId, at);
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");
  const first = (await spans(page))[0];

  // The same place again: the default insert moves the first block along
  // rather than refusing the drop.
  await dropAssetOnTimeline(page, assetId, at);
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");
  const inserted = (await spans(page)).sort((a, b) => a.startMs - b.startMs);
  expect(inserted).toHaveLength(2);
  expect(Math.abs(inserted[0].startMs - first.startMs)).toBeLessThanOrEqual(50);
  expect(
    Math.abs(inserted[1].startMs - (first.startMs + first.durationMs)),
  ).toBeLessThanOrEqual(50);

  // The toolbar switches the same drop to overwrite: the block it lands on is
  // taken out, so the cut still holds two blocks and nothing was pushed on.
  await page.getByTestId("clip-placement-overwrite").click();
  await expect(page.getByTestId("clip-placement-overwrite")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await dropAssetOnTimeline(page, assetId, at);
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");
  const overwritten = (await spans(page)).sort((a, b) => a.startMs - b.startMs);
  expect(overwritten).toHaveLength(2);
  expect(
    Math.abs(overwritten[1].startMs - (first.startMs + first.durationMs)),
  ).toBeLessThanOrEqual(50);

  forgetHome(home);
});

test("copy and paste put a second block at the playhead", async ({ page }) => {
  const home = await clipRoom(page, "Editing Clipboard");
  await newTimeline(page, "Timeline 1");
  await importPicture(page, "one.png");
  const assetId = await filedId(page, "one.png");
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  await dropAssetOnTimeline(page, assetId, {
    x: await designX(page, DROP_X),
    y: video.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");

  await page.locator(".clip-tl-canvas").click({
    position: { x: await designX(page, CLIP_BODY_X), y: video.y - box.y },
  });
  await page.keyboard.press("Control+c");

  // The ruler click places the playhead ten seconds along, where the paste
  // lands the copy.
  await page.locator(".clip-tl-canvas").click({
    position: { x: await designX(page, 600), y: 10 },
  });
  await page.keyboard.press("Control+v");
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");
  const starts = (await spans(page)).map((span) => span.startMs);
  expect(starts.some((start) => Math.abs(start - 10_000) <= 50)).toBe(true);

  forgetHome(home);
});

test("M names a moment, and I and O mark the working range", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Markers");
  await newTimeline(page, "Timeline 1");

  await page.locator(".clip-tl-canvas").click({
    position: { x: await designX(page, 300), y: 10 },
  });
  await page.keyboard.press("m");
  await expect
    .poll(() => timeline(page).getAttribute("data-markers"))
    .toContain("@5000:Marker 1:white");

  await page.keyboard.press("i");
  await page.locator(".clip-tl-canvas").click({
    position: { x: await designX(page, 600), y: 10 },
  });
  await page.keyboard.press("o");
  await expect
    .poll(() => timeline(page).getAttribute("data-range"))
    .toBe("5000:10000");

  await page.keyboard.press("Shift+x");
  await expect.poll(() => timeline(page).getAttribute("data-range")).toBe(":");

  forgetHome(home);
});

test("a row is soloed and levelled from its header", async ({ page }) => {
  const home = await clipRoom(page, "Editing Track Mix");
  await newTimeline(page, "Timeline 1");

  const audioHeader = page.locator(".clip-tl-header-row", {
    hasText: "Audio 1",
  });
  const solo = audioHeader.getByTestId("track-solo");
  await solo.click();
  await expect(solo).toHaveAttribute("aria-pressed", "true");

  const gain = audioHeader.getByTestId("track-gain");
  await gain.fill("-6");
  await gain.blur();
  await expect(gain).toHaveValue("-6.0");
  await expect(solo).toHaveAttribute("aria-pressed", "true");

  // A second sound row can duck under the first; the choice is one command.
  await audioHeader.click({ button: "right" });
  await page
    .getByRole("menu", { name: "Track menu" })
    .getByRole("menuitem", { name: "Add track above", exact: true })
    .click();
  const second = page.locator(".clip-tl-header-row").filter({
    has: page.locator(".clip-tl-track-name", { hasText: /^Audio 2$/ }),
  });
  const duck = second.getByTestId("track-duck");
  await duck.selectOption({ label: "Audio 1" });
  await expect(duck).not.toHaveValue("");

  const headerBox = await second.boundingBox();
  if (!headerBox) throw new Error("the audio header is not there");
  const controlBoxes = await second
    .locator("button, input, select")
    .evaluateAll((controls) =>
      controls.map((control) => {
        const box = control.getBoundingClientRect();
        return {
          name: control.getAttribute("data-testid"),
          left: box.left,
          top: box.top,
          right: box.right,
          bottom: box.bottom,
        };
      }),
    );
  for (const box of controlBoxes) {
    expect(
      box.left >= headerBox.x &&
        box.top >= headerBox.y &&
        box.right <= headerBox.x + headerBox.width &&
        box.bottom <= headerBox.y + headerBox.height,
      `${box.name} stays inside its track header`,
    ).toBe(true);
  }
  for (let first = 0; first < controlBoxes.length; first += 1) {
    for (let second = first + 1; second < controlBoxes.length; second += 1) {
      const a = controlBoxes[first];
      const b = controlBoxes[second];
      expect(
        a.right <= b.left ||
          b.right <= a.left ||
          a.bottom <= b.top ||
          b.bottom <= a.top,
        `${a.name} and ${b.name} do not overlap`,
      ).toBe(true);
    }
  }

  forgetHome(home);
});

test("a fade dot dragged from a clip's head sets its fade in", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Fades");
  await newTimeline(page, "Timeline 1");
  await importPicture(page, "one.png");
  const assetId = await filedId(page, "one.png");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  const at = (x: number) => ({ x, y: video.y - box.y });
  const [headX, afterX] = await designPoints(page, [DROP_X, DROP_X + 60]);
  await dropAssetOnTimeline(page, assetId, at(headX));
  await page.locator(".clip-tl-canvas").click({
    position: at(await designX(page, CLIP_BODY_X)),
  });

  // The fade dot sits on the clip's head; a drag of a second to the right
  // makes a one-second fade in, and the release is when it is written.
  const videoHeader = await page
    .locator(".clip-tl-header-row", { hasText: "Video 1" })
    .boundingBox();
  if (!videoHeader) throw new Error("the video header is not there");
  const y = videoHeader.y - box.y + 7;
  await page.mouse.move(box.x + headX, box.y + y);
  await page.mouse.down();
  await page.mouse.move(box.x + afterX, box.y + y, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(() => timeline(page).getAttribute("data-fades"))
    .toContain("@1000:");

  forgetHome(home);
});

test("the right-click menu inserts a video into the nearest gap", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Insert Video");
  await newTimeline(page, "Timeline 1");
  await page.getByLabel("Import files", { exact: true }).setInputFiles({
    name: "clip.mp4",
    mimeType: "video/mp4",
    buffer: readFileSync(join(HERE, "fixtures", "clip.mp4")),
  });
  // The shelf files it under videos; the picker reads the project, so the row
  // does not have to be on screen for the menu's question to find it.
  await expect.poll(() => filedId(page, "clip.mp4")).not.toBe("");

  const assetId = await filedId(page, "clip.mp4");
  expect(assetId).not.toBe("");
  const box = await canvasBox(page);
  const video = await rowCenter(page, "Video 1");
  // Two blocks five and ten seconds in: the gap between them is where the
  // menu's insertion has to land.
  await dropAssetOnTimeline(page, assetId, {
    x: await designX(page, DROP_X),
    y: video.y - box.y,
  });
  await dropAssetOnTimeline(page, assetId, {
    x: await designX(page, SECOND_DROP_X),
    y: video.y - box.y,
  });
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "2");

  await page.mouse.click(box.x + (await designX(page, 540)), video.y, {
    button: "right",
  });
  const menu = page.getByRole("menu", { name: "Timeline menu" });
  await menu
    .getByRole("menuitem", { name: "Insert video here", exact: true })
    .click();

  const picker = page.getByTestId("asset-picker");
  await expect(picker).toBeVisible();
  await picker.getByTestId(`asset-pick-${assetId}`).check();
  await picker.getByRole("button", { name: "Insert", exact: true }).click();

  await expect(timeline(page)).toHaveAttribute("data-clip-count", "3");
  const sorted = (await spans(page)).sort((a, b) => a.startMs - b.startMs);
  // The pointer stood at 9s inside the gap on a 60px/s scale; the block
  // after the gap moves by the three-second video's length.
  expect(Math.abs(sorted[0].startMs - 5_000)).toBeLessThanOrEqual(50);
  expect(Math.abs(sorted[1].startMs - 9_000)).toBeLessThanOrEqual(50);
  expect(Math.abs(sorted[2].startMs - 13_000)).toBeLessThanOrEqual(50);

  // The mode buttons carry two characters each, so they are wider than the
  // square every icon button gets — the words never wrap into one another.
  const placement = await page
    .getByTestId("clip-placement-insert")
    .boundingBox();
  expect(placement?.width ?? 0).toBeGreaterThan(28);

  forgetHome(home);
});

test("a track header chooses its row, and the trash takes an empty one out", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Track Select");
  await newTimeline(page, "Timeline 1");

  // A second audio row is the one this test takes out: it holds nothing, so
  // the trash acts at once and leaves the cut's own rows alone.
  await page.getByTestId("track-add").click();
  await page
    .getByRole("menu", { name: "Add track" })
    .getByRole("menuitem", { name: "Audio track", exact: true })
    .click();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "4");
  const row = page.locator(".clip-tl-header-row").filter({
    has: page.locator(".clip-tl-track-name", { hasText: /^Audio 2$/ }),
  });
  await row.click({ position: { x: 40, y: 10 } });
  await expect(row).toHaveClass(/is-selected/);
  // The row's name keeps its own line beside the fold, above the switches.
  const name = row.locator(".clip-tl-track-name");
  await expect(name).toBeVisible();
  expect((await name.boundingBox())?.width ?? 0).toBeGreaterThan(20);
  await expect(row.getByTestId("track-mute")).toBeVisible();
  const trash = page.getByTestId("clip-delete");
  await expect(trash).toBeEnabled();

  await trash.click();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "3");
  await expect(row).toHaveCount(0);

  forgetHome(home);
});

test("a folded row is a thin strip that cannot be edited until it opens", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Track Fold");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  const row = page.locator(".clip-tl-header-row").filter({
    has: page.locator(".clip-tl-track-name", { hasText: /^Video 1$/ }),
  });
  const trackId = await row.getAttribute("data-track-id");
  expect(trackId).not.toBeNull();

  await row.getByTestId("track-collapse").click();
  await expect(row).toHaveAttribute("data-collapsed", "true");
  const folded = await row.boundingBox();
  expect(folded?.height ?? 100).toBeLessThan(24);

  // The strip stands for the row: a click chooses the track, and the clip
  // stays in the cut but cannot be picked or dragged.
  const box = await canvasBox(page);
  const strip = await row.boundingBox();
  if (!strip) throw new Error("the folded row is not there");
  const [foldFrom, foldTo] = await designPoints(page, [
    CLIP_BODY_X,
    CLIP_BODY_X + 120,
  ]);
  await page.mouse.click(box.x + foldFrom, strip.y + strip.height / 2);
  await expect(timeline(page)).toHaveAttribute(
    "data-selected-track-id",
    trackId!,
  );
  await expect(timeline(page)).toHaveAttribute("data-selected-clip-ids", "");

  await drag(
    page,
    { x: box.x + foldFrom, y: strip.y + strip.height / 2 },
    { x: box.x + foldTo, y: strip.y + strip.height / 2 },
  );
  const held = await spans(page);
  expect(held).toHaveLength(1);
  expect(Math.abs(held[0].startMs - 5_000)).toBeLessThanOrEqual(50);

  await row.getByTestId("track-collapse").click();
  await expect(row).toHaveAttribute("data-collapsed", "false");
  const opened = await row.boundingBox();
  expect(opened?.height ?? 0).toBeGreaterThan(36);
  const video = await rowCenter(page, "Video 1");
  await page.mouse.click(box.x + (await designX(page, CLIP_BODY_X)), video.y);
  await expect(timeline(page)).toHaveAttribute(
    "data-selected-clip-ids",
    held[0].id,
  );

  forgetHome(home);
});

test("removing a row that holds clips asks first, and one undo restores both", async ({
  page,
}) => {
  const home = await clipRoom(page, "Editing Track Remove");
  await newTimeline(page, "Timeline 1");
  await dropOne(page, "one.png", DROP_X);

  const row = page.locator(".clip-tl-header-row").filter({
    has: page.locator(".clip-tl-track-name", { hasText: /^Video 1$/ }),
  });
  await row.click({ position: { x: 40, y: 10 } });
  await expect(row).toHaveClass(/is-selected/);
  await expect(row.locator(".clip-tl-track-name")).toBeVisible();
  await page.getByTestId("clip-delete").click();

  const dialog = page.getByTestId("remove-track-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("1 clip");
  await dialog.getByRole("button", { name: "Remove track" }).click();

  await expect(dialog).toBeHidden();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "2");
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "0");

  await page.getByTestId("clip-undo").click();
  await expect(timeline(page)).toHaveAttribute("data-track-count", "3");
  await expect(timeline(page)).toHaveAttribute("data-clip-count", "1");
  await expect(row).toHaveCount(1);

  forgetHome(home);
});
