import { expect, type Page } from "./fixtures";

/**
 * The scale the clip specs write their positions in: the room's default.
 *
 * A spec says "this block starts at 5,000ms" and writes 300px; the room may
 * draw at another scale or have been scrolled, so the pixel a pointer has to
 * stand at is computed from the live view instead of assumed.
 */
const DESIGN_PX_PER_SEC = 60;

export interface ClipView {
  pxPerSec: number;
  scrollLeftPx: number;
  width: number;
}

/** The scale and the scroll the timeline is drawing with right now. */
export async function clipView(page: Page): Promise<ClipView> {
  const pxPerSec = Number(
    await page.locator(".clip-timeline").getAttribute("data-px-per-sec"),
  );
  const scrollLeftPx = Number(
    await page
      .locator(".clip-tl-viewport")
      .evaluate((element) => (element as { scrollLeft: number }).scrollLeft),
  );
  const box = await page.locator(".clip-tl-canvas").boundingBox();
  return { pxPerSec, scrollLeftPx, width: box?.width ?? 0 };
}

/**
 * The canvas x for positions written at the room's design scale.
 *
 * A moment past the canvas's right edge cannot be clicked or dragged to, so
 * a narrow room is first zoomed out — one step at a time — until the farthest
 * of the asked positions fits. Every position is then converted against the
 * one view, so a gesture's two ends cannot come from two different scales.
 * The caller's own arithmetic and the times the document ends up holding do
 * not change: the design scale is the same 60px/s at every zoom.
 */
export async function designPoints(
  page: Page,
  designs: number[],
  margin = 24,
): Promise<number[]> {
  const farthest = Math.max(...designs);
  let view = await clipView(page);
  let x = (farthest / DESIGN_PX_PER_SEC) * view.pxPerSec - view.scrollLeftPx;
  for (
    let step = 0;
    step < 20 && view.width > 0 && x > view.width - margin;
    step += 1
  ) {
    const zoomOut = page.getByTestId("clip-zoom-out");
    if (await zoomOut.isDisabled()) break;
    const before = view.pxPerSec;
    await zoomOut.click();
    await expect
      .poll(async () => (await clipView(page)).pxPerSec)
      .not.toBe(before);
    view = await clipView(page);
    x = (farthest / DESIGN_PX_PER_SEC) * view.pxPerSec - view.scrollLeftPx;
  }
  return designs.map(
    (design) =>
      (design / DESIGN_PX_PER_SEC) * view.pxPerSec - view.scrollLeftPx,
  );
}

/** The canvas x for one position written at the room's design scale. */
export async function designX(page: Page, designX: number): Promise<number> {
  return (await designPoints(page, [designX]))[0];
}
