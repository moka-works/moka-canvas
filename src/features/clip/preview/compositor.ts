import type {
  ClipAdjust,
  ClipId,
  ClipTransform,
  Rect,
  TextClipData,
  TimelineClip,
  TimelineDocument,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { drawTransition, seamAt, type SeamMoment } from "./blend";
import { clipLook } from "./looks";
import { drawTextClip } from "./text";
import { LutRenderer, type CubeLut } from "./lut";

/**
 * The frame the playhead is standing on, drawn.
 *
 * Everything below this is a reading of the document at one moment: the frame
 * is filled with the timeline's background, then each track draws what covers
 * the moment in the order the tracks are held — the last track is the top of
 * the stack. A clip draws its picture contained and centred, carrying its
 * opacity, its fades, its grade and its preset; a text clip draws its words.
 * Nothing here waits on the document: a moment with no clips on it is a frame
 * of background, which is the honest preview of a gap rather than an empty
 * state.
 */

/** A picture ready to be drawn, with the size it wants to be drawn at. */
export interface ClipPicture {
  source: CanvasImageSource;
  width: number;
  height: number;
  /** How far the file stored the picture turned; 0 for a picture that is upright. */
  rotationDeg: number;
}

/** What a source could give for a clip's moment. */
export type FramePicture =
  { kind: "picture"; picture: ClipPicture } | { kind: "waiting" };

export interface FrameSources {
  /**
   * The picture a material clip reads at its material moment.
   *
   * `waiting` is a file on its way — the frame is drawn as loading rather than
   * as black — and null is a file that cannot be read at all.
   */
  frameFor(
    clip: TimelineClip,
    materialMs: number,
  ): Promise<FramePicture | null>;
  /**
   * Told before a frame's pictures are read.
   *
   * A composition is the unit a caller can be sure of: everything asked for
   * between one frame and the next belongs to the same picture, which is what
   * tells a second reader of one file — the far side of a seam — from the
   * next piece of a cut. Optional, so a test's own sources need not care.
   */
  beginFrame?(): void;
}

export interface ComposeFrameOptions {
  /** The canvas's size in its own pixels; the timeline's shape is assumed to match. */
  width: number;
  height: number;
  timeline: TimelineDocument;
  atMs: number;
  sources: FrameSources;
  /** Whether the canvas takes a filter string; without it grades and looks are left off. */
  filter: boolean;
  /**
   * The grade a reader is dragging, standing in for the document's own.
   *
   * A clip the draft names wears the draft's adjust in this frame rather than
   * the grade the document holds, so the picture answers a held slider before
   * any command has been sent. Passed in rather than read from a store: the
   * composition stays a pure reading of what it is handed.
   */
  adjustDraft?: { clipIds: readonly ClipId[]; adjust: ClipAdjust } | null;
  /**
   * The words a reader is editing, standing in for the document's own.
   *
   * A text clip the draft names wears the draft's words and style in this
   * frame rather than what the document holds, so the picture answers the
   * keyboard before any command has been sent. Like the grade draft, it is
   * passed in rather than read from a store: the composition stays a pure
   * reading of what it is handed.
   */
  textDraft?: { clipIds: readonly ClipId[]; text: TextClipData } | null;
  /** The LUT tables the chosen clips name, already read from the project. */
  luts?: ReadonlyMap<string, CubeLut>;
  /**
   * Asked once the pictures are in hand and before anything is drawn: a frame
   * the reader has already moved past is dropped rather than painted.
   */
  isCurrent?: () => boolean;
  /**
   * Whether a picture still on its way holds the frame rather than being
   * answered with a loading place.
   *
   * While the clock runs, a picture a frame or two late is a still to keep:
   * the frame already on the canvas stands until the coming picture is in
   * hand, so a cut reads as one continuous picture rather than as a flash.
   * The stage passes true only once it has painted something, so a cold start
   * still shows the loading place rather than an empty canvas.
   */
  holdForWaiting?: boolean;
}

export interface FrameReport {
  /** The clips the frame read, in the order they were drawn, topmost last. */
  clips: TimelineClip[];
  /** Whether an ungraded picture was drawn because the canvas cannot filter. */
  coloursSkipped: boolean;
  /** Whether a LUT clip was drawn ungraded because no lookup could run. */
  lutSkipped: boolean;
  /** Whether words were set with a line height the burn-in cannot spell. */
  lineHeightApprox: boolean;
  /** Whether a mask's feather was left out of the preview. */
  maskApprox: boolean;
  /**
   * The material moment of the last video picture drawn, or null when the
   * frame drew none.
   *
   * This is what the picture on screen is actually showing — the fact a
   * stutter hides, since the clock and the picture part ways without saying
   * so. Reported for the stage to publish rather than kept private.
   */
  materialMs: number | null;
  /** Whether a clip with no picture yet was drawn as loading. */
  waiting: boolean;
}

/**
 * The clip a track shows at a moment, outside any seam window.
 *
 * When two clips start together, the one the document orders first is the
 * leader. A seam's own moment is `seamAt`'s business — this is the plain
 * reading, and the fallback for a moment a window does not cover.
 */
function leaderAt(
  timeline: TimelineDocument,
  trackId: string,
  atMs: number,
): TimelineClip | null {
  let leader: TimelineClip | null = null;
  for (const clip of timeline.clips) {
    if (clip.trackId !== trackId) continue;
    if (atMs < clip.startMs || atMs >= clip.startMs + clip.durationMs) continue;
    if (
      leader === null ||
      clip.startMs < leader.startMs ||
      (clip.startMs === leader.startMs && clip.id < leader.id)
    )
      leader = clip;
  }
  return leader;
}

/** The moment of the material a clip reads, by its own clock and its speed. */
export function materialMoment(clip: TimelineClip, atMs: number): number {
  if (clip.freeze === true) return clip.inPointMs;
  const offset = (atMs - clip.startMs) * clip.speed;
  if (clip.reversed === true)
    return Math.max(clip.inPointMs, Math.round(clip.outPointMs - 1 - offset));
  return Math.max(0, Math.round(clip.inPointMs + offset));
}

/** The scale and position a clip wears at one moment, keyed or static. */
export function transformAt(
  clip: TimelineClip,
  atMs: number,
): ClipTransform | undefined {
  const keys = clip.keyframes;
  if (keys === undefined || keys.length === 0) return clip.transform;
  const base = clip.transform ?? { scale: 1, x: 0, y: 0, rotation: 0 };
  const time = Math.max(0, Math.min(clip.durationMs, atMs - clip.startMs));
  const field = (name: "scale" | "x" | "y", fallback: number): number => {
    const points = keys.map((key) => ({
      at: key.atMs,
      value: key[name] ?? fallback,
    }));
    if (time <= points[0].at) return points[0].value;
    for (let index = 1; index < points.length; index += 1) {
      const left = points[index - 1];
      const right = points[index];
      if (time <= right.at) {
        const share = (time - left.at) / (right.at - left.at);
        return left.value + (right.value - left.value) * share;
      }
    }
    return points[points.length - 1].value;
  };
  return {
    scale: field("scale", base.scale),
    x: field("x", base.x),
    y: field("y", base.y),
    rotation: base.rotation,
    ...(base.crop ? { crop: base.crop } : {}),
  };
}

/** How much of a clip's own presence a moment shows, from its two fades. */
export function fadeFactor(clip: TimelineClip, atMs: number): number {
  const rise = clip.fadeInMs > 0 ? (atMs - clip.startMs) / clip.fadeInMs : 1;
  const fall =
    clip.fadeOutMs > 0
      ? (clip.startMs + clip.durationMs - atMs) / clip.fadeOutMs
      : 1;
  return Math.max(0, Math.min(1, rise, fall));
}

/** The largest box of the picture's own shape that fits the frame, centred in it. */
export function containRect(
  sourceWidth: number,
  sourceHeight: number,
  frameWidth: number,
  frameHeight: number,
): Rect {
  if (sourceWidth <= 0 || sourceHeight <= 0)
    return { x: 0, y: 0, width: frameWidth, height: frameHeight };
  const scale = Math.min(frameWidth / sourceWidth, frameHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    x: (frameWidth - width) / 2,
    y: (frameHeight - height) / 2,
    width,
    height,
  };
}

const lutRenderer = new LutRenderer();

function drawPictureClip(
  ctx: CanvasRenderingContext2D,
  clip: TimelineClip,
  picture: ClipPicture,
  atMs: number,
  frameWidth: number,
  frameHeight: number,
  filterEnabled: boolean,
  draftedAdjust: ClipAdjust | undefined,
  lut: CubeLut | undefined,
): {
  coloursSkipped: boolean;
  lutSkipped: boolean;
  lineHeightApprox: boolean;
  maskApprox: boolean;
  drew: boolean;
} {
  const alpha = Math.max(0, Math.min(1, clip.opacity)) * fadeFactor(clip, atMs);
  if (alpha <= 0)
    return {
      coloursSkipped: false,
      lutSkipped: false,
      lineHeightApprox: false,
      maskApprox: false,
      drew: false,
    };
  const grade = clip.gradeEnabled !== false;
  const lutWanted = grade && clip.look !== undefined;
  const painted =
    lutWanted && lut
      ? lutRenderer.apply(picture.source, lut, clip.lookIntensity ?? 1)
      : null;
  const source = painted ?? picture.source;
  const look = clipLook({
    adjust: grade ? (draftedAdjust ?? clip.adjust) : undefined,
    filter: grade ? clip.filter : undefined,
  });
  // Without a filter on the canvas the grade is dropped, and the caller is
  // told: a picture shown ungraded is a fact to put on the badge.
  const filter = filterEnabled ? look.filter : "";
  const veils = filterEnabled ? look.veils : [];
  const coloursSkipped =
    !filterEnabled && (look.filter.length > 0 || look.veils.length > 0);

  // A picture stored turned is fitted by its turned shape, so what fills the
  // frame is what a viewer sees rather than what the file memorised. A clip's
  // own transform composes on top of that turn.
  const transform = transformAt(clip, atMs);
  const crop = transform?.crop;
  const sourceX = picture.width * (crop?.left ?? 0);
  const sourceY = picture.height * (crop?.top ?? 0);
  const sourceWidth =
    picture.width * (1 - (crop?.left ?? 0) - (crop?.right ?? 0));
  const sourceHeight =
    picture.height * (1 - (crop?.top ?? 0) - (crop?.bottom ?? 0));
  const totalRotation = picture.rotationDeg + (transform?.rotation ?? 0);
  const turned = Math.abs(totalRotation % 180) === 90;
  const box = containRect(
    turned ? sourceHeight : sourceWidth,
    turned ? sourceWidth : sourceHeight,
    frameWidth,
    frameHeight,
  );
  const scale = transform?.scale ?? 1;
  const destWidth = box.width * scale;
  const destHeight = box.height * scale;
  const destX =
    box.x + (box.width - destWidth) / 2 + (transform?.x ?? 0) * frameWidth;
  const destY =
    box.y + (box.height - destHeight) / 2 + (transform?.y ?? 0) * frameHeight;
  // Whatever the context already carries is part of this clip's presence: a
  // seam blend sets its factor on the context, so the two multiply where the
  // clip's own opacity and fades are applied.
  const carried = ctx.globalAlpha;
  ctx.save();
  ctx.globalAlpha = alpha * carried;
  if (filter) ctx.filter = filter;
  if (clip.blend) ctx.globalCompositeOperation = clip.blend;
  if (clip.mask) {
    const mask = clip.mask;
    const width = frameWidth * mask.width;
    const height = frameHeight * mask.height;
    const x = frameWidth * mask.x - width / 2;
    const y = frameHeight * mask.y - height / 2;
    ctx.beginPath();
    if (mask.shape === "ellipse")
      ctx.ellipse(
        x + width / 2,
        y + height / 2,
        width / 2,
        height / 2,
        0,
        0,
        Math.PI * 2,
      );
    else ctx.rect(x, y, width, height);
    ctx.clip();
  }
  // The file asks for its turn and WebCodecs never applies it; ffmpeg
  // autorotates from the same matrix, so both sides agree. The clip's own
  // rotation is added to it. A clip with no transform keeps the plain fitted
  // draw it always had, which also keeps the source rect out of its path.
  if (transform === undefined) {
    if (picture.rotationDeg !== 0) {
      ctx.translate(box.x + box.width / 2, box.y + box.height / 2);
      ctx.rotate((picture.rotationDeg * Math.PI) / 180);
      ctx.drawImage(
        source,
        -box.width / 2,
        -box.height / 2,
        box.width,
        box.height,
      );
    } else {
      ctx.drawImage(source, box.x, box.y, box.width, box.height);
    }
    if (filter) ctx.filter = "none";
    for (const veil of veils) {
      ctx.globalAlpha = alpha * veil.alpha * carried;
      ctx.globalCompositeOperation = "soft-light";
      ctx.fillStyle = veil.color;
      ctx.fillRect(box.x, box.y, box.width, box.height);
    }
  } else {
    ctx.translate(destX + destWidth / 2, destY + destHeight / 2);
    if (totalRotation !== 0) ctx.rotate((totalRotation * Math.PI) / 180);
    ctx.drawImage(
      source,
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      -destWidth / 2,
      -destHeight / 2,
      destWidth,
      destHeight,
    );
    if (filter) ctx.filter = "none";
    for (const veil of veils) {
      ctx.globalAlpha = alpha * veil.alpha * carried;
      ctx.globalCompositeOperation = "soft-light";
      ctx.fillStyle = veil.color;
      ctx.fillRect(-destWidth / 2, -destHeight / 2, destWidth, destHeight);
    }
  }
  ctx.restore();
  return {
    coloursSkipped,
    lutSkipped: lutWanted && painted === null,
    lineHeightApprox: false,
    maskApprox: clip.mask?.feather !== undefined && clip.mask.feather > 0.001,
    drew: true,
  };
}

/** What a clip with no picture yet shows: a place being read rather than a black frame. */
function drawWaiting(
  ctx: CanvasRenderingContext2D,
  clip: TimelineClip,
  atMs: number,
  frameWidth: number,
  frameHeight: number,
): boolean {
  const alpha = Math.max(0, Math.min(1, clip.opacity)) * fadeFactor(clip, atMs);
  if (alpha <= 0) return false;
  const inset = Math.min(frameWidth, frameHeight) * 0.06;
  // Like the picture path, whatever the context carries is part of the blend.
  const carried = ctx.globalAlpha;
  ctx.save();
  ctx.globalAlpha = alpha * 0.5 * carried;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.roundRect(
    inset,
    inset,
    frameWidth - inset * 2,
    frameHeight - inset * 2,
    inset,
  );
  ctx.fill();
  ctx.globalAlpha = alpha * carried;
  ctx.fillStyle = "#5b5b5b";
  ctx.font = `${Math.max(10, Math.round(frameHeight * 0.04))}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(i18n.t("clip:preview.loading"), frameWidth / 2, frameHeight / 2);
  ctx.restore();
  return true;
}

/** What one drawn clip contributed to the frame's report. */
interface DrawReport {
  coloursSkipped: boolean;
  lutSkipped: boolean;
  lineHeightApprox: boolean;
  maskApprox: boolean;
  /** The material moment of the picture it drew, or null when it drew none. */
  materialMs: number | null;
  /** Whether it drew the loading placeholder. */
  waiting: boolean;
}

/**
 * One track's contribution to a frame: the clip it shows, or a seam's two
 * sides — both of which the track really is showing, so one cannot be dropped
 * in favour of the other.
 */
type FrameLayer =
  | { kind: "clip"; clip: TimelineClip; picture: FramePicture | null }
  | {
      kind: "seam";
      seam: SeamMoment;
      leaderPicture: FramePicture | null;
      followerPicture: FramePicture | null;
    };

/**
 * Draws the frame under a moment, and reports what it drew.
 *
 * The pictures are all in hand before anything is painted, so the drawing
 * itself is one unbroken turn: no frame is closed under a half-drawn picture,
 * and a stale composition is dropped without touching the canvas at all.
 */
export async function composeFrame(
  ctx: CanvasRenderingContext2D,
  options: ComposeFrameOptions,
): Promise<FrameReport | null> {
  const { timeline, atMs, width, height } = options;
  /** The picture a clip reads at this moment; words carry no file. */
  const pictureOf = (clip: TimelineClip): Promise<FramePicture | null> =>
    clip.kind === "video"
      ? options.sources.frameFor(clip, materialMoment(clip, atMs))
      : Promise.resolve(null);

  /** Whether a clip would draw a loading place over the picture this moment. */
  const waitsVisibly = (
    clip: TimelineClip,
    picture: FramePicture | null,
  ): boolean =>
    clip.kind === "video" &&
    picture?.kind === "waiting" &&
    Math.max(0, Math.min(1, clip.opacity)) * fadeFactor(clip, atMs) > 0;
  /** Which sides of a seam the moment's blend really draws. */
  const seamsDrawn = (
    seam: SeamMoment,
  ): { leader: boolean; follower: boolean } => {
    const p = Math.max(0, Math.min(1, seam.progress));
    if (p <= 0) return { leader: true, follower: false };
    if (p >= 1) return { leader: false, follower: true };
    if (seam.kind === "dipToBlack" || seam.kind === "dipToWhite")
      return p < 0.5
        ? { leader: true, follower: false }
        : { leader: false, follower: true };
    return { leader: true, follower: true };
  };
  const layerWaitsVisibly = (layer: FrameLayer): boolean => {
    if (layer.kind === "clip") return waitsVisibly(layer.clip, layer.picture);
    const drawn = seamsDrawn(layer.seam);
    return (
      (drawn.leader && waitsVisibly(layer.seam.leader, layer.leaderPicture)) ||
      (drawn.follower &&
        waitsVisibly(layer.seam.follower, layer.followerPicture))
    );
  };

  // Everything read from here until the next composition belongs to this one
  // picture, which is the news a source's own pool counts on.
  options.sources.beginFrame?.();
  const chosen: FrameLayer[] = [];
  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    // A row of sound is sound: it has no picture to put in the frame.
    if (track.kind === "audio") continue;
    // A seam window holds two clips; both are read and drawn, each with its
    // own material moment, so the blend is the same picture the clips would
    // show alone. Outside a window the track shows its one leader.
    const seam = seamAt(timeline, track.id, atMs);
    if (seam) {
      chosen.push({
        kind: "seam",
        seam,
        leaderPicture: await pictureOf(seam.leader),
        followerPicture: await pictureOf(seam.follower),
      });
      continue;
    }
    const clip = leaderAt(timeline, track.id, atMs);
    if (!clip) continue;
    chosen.push({ kind: "clip", clip, picture: await pictureOf(clip) });
  }
  if (options.isCurrent && !options.isCurrent()) return null;
  // A loading place is the one thing a running clock never shows: the frame
  // already on the canvas stands until the coming picture is in hand.
  if (options.holdForWaiting === true && chosen.some(layerWaitsVisibly))
    return null;

  ctx.fillStyle = timeline.settings.background;
  ctx.fillRect(0, 0, width, height);

  let coloursSkipped = false;
  let lutSkipped = false;
  let lineHeightApprox = false;
  let maskApprox = false;
  // The draft's named clips, looked up once per frame rather than per draw.
  const drafted =
    options.adjustDraft && options.adjustDraft.clipIds.length > 0
      ? {
          ids: new Set(options.adjustDraft.clipIds),
          adjust: options.adjustDraft.adjust,
        }
      : null;
  // The words being edited, read the same way: a clip the draft names draws
  // its draft rather than the text the document holds.
  const draftedText =
    options.textDraft && options.textDraft.clipIds.length > 0
      ? {
          ids: new Set(options.textDraft.clipIds),
          text: options.textDraft.text,
        }
      : null;
  /** Draws one clip as the track would show it alone; reports what it drew. */
  const drawOne = (
    target: CanvasRenderingContext2D,
    clip: TimelineClip,
    picture: FramePicture | null,
  ): DrawReport => {
    if (clip.kind === "text") {
      const data = draftedText?.ids.has(clip.id) ? draftedText.text : clip.text;
      if (data) {
        const fade = data.style.fadeMs ?? 0;
        const fadeAlpha =
          fade > 0
            ? Math.max(
                0,
                Math.min(
                  1,
                  (atMs - clip.startMs) / fade,
                  (clip.startMs + clip.durationMs - atMs) / fade,
                ),
              )
            : 1;
        drawTextClip(
          target,
          data,
          { width, height },
          timeline.settings.width,
          Math.max(0, Math.min(1, clip.opacity)) *
            fadeFactor(clip, atMs) *
            fadeAlpha,
          data.style.enter === undefined || data.style.enter === "none"
            ? 1
            : Math.max(
                0,
                Math.min(
                  1,
                  (atMs - clip.startMs) / (data.style.enterMs ?? 400),
                ),
              ),
        );
      }
      return {
        coloursSkipped: false,
        lutSkipped: false,
        lineHeightApprox: false,
        maskApprox: false,
        materialMs: null,
        waiting: false,
      };
    }
    if (picture?.kind === "picture") {
      const drawn = drawPictureClip(
        target,
        clip,
        picture.picture,
        atMs,
        width,
        height,
        options.filter,
        drafted?.ids.has(clip.id) ? drafted.adjust : undefined,
        clip.look === undefined ? undefined : options.luts?.get(clip.look),
      );
      // A picture that was drawn is the moment the eye is really on; one the
      // fades left out is nothing drawn at all.
      return {
        coloursSkipped: drawn.coloursSkipped,
        lutSkipped: drawn.lutSkipped,
        lineHeightApprox: false,
        maskApprox: drawn.maskApprox,
        materialMs: drawn.drew ? materialMoment(clip, atMs) : null,
        waiting: false,
      };
    }
    if (picture?.kind === "waiting")
      return {
        coloursSkipped: false,
        lutSkipped: false,
        lineHeightApprox: false,
        maskApprox: false,
        materialMs: null,
        waiting: drawWaiting(target, clip, atMs, width, height),
      };
    return {
      coloursSkipped: false,
      lutSkipped: false,
      lineHeightApprox: false,
      maskApprox: false,
      materialMs: null,
      waiting: false,
    };
  };
  /** Folds one drawn clip's report into the frame's own. */
  let materialMs: number | null = null;
  let waiting = false;
  const fold = (report: DrawReport): void => {
    coloursSkipped = report.coloursSkipped || coloursSkipped;
    lutSkipped = report.lutSkipped || lutSkipped;
    lineHeightApprox = report.lineHeightApprox || lineHeightApprox;
    maskApprox = report.maskApprox || maskApprox;
    // The last picture folded in is the topmost drawn — the one the eye is on.
    if (report.materialMs !== null) materialMs = report.materialMs;
    waiting = report.waiting || waiting;
  };
  for (const layer of chosen) {
    try {
      if (layer.kind === "clip") {
        fold(drawOne(ctx, layer.clip, layer.picture));
        continue;
      }
      // Both sides of the seam draw as regular clips, through the kind's own
      // blend; what either side reports is folded in, the follower last.
      const reports: DrawReport[] = [];
      const side =
        (clip: TimelineClip, picture: FramePicture | null) =>
        (target: CanvasRenderingContext2D) => {
          reports.push(drawOne(target, clip, picture));
        };
      drawTransition(
        ctx,
        layer.seam.kind,
        layer.seam.progress,
        side(layer.seam.leader, layer.leaderPicture),
        side(layer.seam.follower, layer.followerPicture),
      );
      for (const report of reports) fold(report);
    } catch {
      // A picture that will not draw — a frame already let go of, an element
      // that never had data — leaves its layer out rather than taking the rest
      // of the frame down with it.
    }
  }
  return {
    clips: chosen.flatMap((layer) =>
      layer.kind === "clip"
        ? [layer.clip]
        : [layer.seam.leader, layer.seam.follower],
    ),
    coloursSkipped,
    lutSkipped,
    lineHeightApprox,
    maskApprox,
    materialMs,
    waiting,
  };
}
