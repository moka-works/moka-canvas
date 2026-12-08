import { Ellipse, Group, Line, Rect, Text } from "leafer-ui";
import type {
  NodeKind,
  Point,
  ResultSlot,
  WorkflowNode,
} from "../../../shared/domain";
import type { NodeRunView } from "../stores/runStore";
import { NODE_HEADER_HEIGHT, PORT_RADIUS, canvasTheme } from "./theme";
import { i18n } from "../../../shared/i18n";
import {
  HALO_BLOOM_BLUR,
  HALO_BLOOM_STANDOFF,
  HALO_BLOOM_STROKE,
  HALO_CORNER_RADIUS,
  HALO_GLOW_BLUR,
  HALO_GLOW_STROKE,
  HALO_SHEEN_BAND,
  HALO_SONAR_RINGS,
  HALO_SONAR_STROKE,
  HALO_STROKE,
  haloArcs,
  haloFrame,
  haloOffset,
  haloRing,
  type HaloArcs,
} from "./halo";
import { layoutPorts, type PortView } from "./portLayout";
import { dimOpacity } from "./emphasis";
import {
  generationSummary,
  mediaSignature,
  waveformPeaks,
  type MediaCardInfo,
} from "./mediaCards";

import type { NodeStoryVisual } from "./storyVisual";
import type { NodeFreshnessVisual } from "./freshnessVisual";

/** The strokes of a running card's ring, and how they are cut. */
export interface HaloView {
  /** The wide, soft aura under everything, which is what breathes loudest. */
  bloom: Rect;
  /** The sonar rings travelling out from the card, freshest first. */
  ripples: Rect[];
  /** The soft light under the arcs. */
  glow: Rect;
  /** The wakes the arcs drag round with them, far layer first. */
  tails: Rect[];
  /** The bright arcs themselves, which travel round the card. */
  arcs: Rect;
  /** The glowing dot riding the leading end of each arc. */
  heads: { group: Group; dots: Ellipse[] };
  /** The band of light crossing the card, drawn over everything else. */
  sheen: Rect;
  /** How the arcs are cut out of a ring round a card of this size. */
  pattern: HaloArcs;
  /** The size and standoff the pattern was cut for; either asks for it again. */
  width: number;
  height: number;
  offset: number;
  /** Waiting its turn rather than being worked on: slower and fainter. */
  waiting: boolean;
  /** The colour of the kind of node this is, which is the colour of its light. */
  color: string;
}

export interface NodeVisualState {
  selected: boolean;
  hovered: boolean;
  /** Zoomed out past the detail threshold: title and accent only. */
  lowDetail: boolean;
  /** Related-highlight is active and this node is outside the chain. */
  dimmed: boolean;
  /** What this node's own run says about it; null while no run covers it. */
  run: NodeRunView | null;
  /** Draft/invalid story state; null for an ordinary or healthy production card. */
  story: NodeStoryVisual | null;
  /** Projection, result-input, and archive notices; null when all are clear. */
  freshness: NodeFreshnessVisual | null;
}

export interface NodeView {
  group: Group;
  frame: Rect;
  accent: Rect;
  title: Text;
  summary: Text;
  ports: Map<string, PortView>;
  /** Whether the mask input is left off the card for this model. */
  hideMask: boolean;
  node: WorkflowNode;
  visual: NodeVisualState;
  /** Short draft/target-invalid notice; null for an ordinary production card. */
  storyBadge: Text | null;
  /** Independent story/result/archive freshness notices. */
  freshnessBadge: Text | null;
  /** Run-status dot in the header corner; null while no run covers the node. */
  statusDot: Ellipse | null;
  /** The mark standing in for the dot where a run gave up: circle and its "!". */
  failMark: Group | null;
  /**
   * How far a run has got, across the top of the card; null while none is. The
   * stripe stands in for the bar where nobody has measured a fraction of it.
   */
  progress: { track: Rect; fill: Rect; stripes: Line } | null;
  /** How many results the last ask made, where it made more than one. */
  resultCount: Text | null;
  /**
   * The ring of light round a card whose node is being worked on; null while
   * nothing is. Drawn under the card, moved by the controller's own clock.
   */
  halo: HaloView | null;
  media: {
    signature: string;
    thumb: Rect | null;
    badge: Text | null;
    bars: Rect[];
  };
}

/** How far in from each edge the measure of a run is drawn. */
const PROGRESS_INSET = 12;
const PROGRESS_HEIGHT = 3;
/** How far below the card's top edge that measure sits. */
const PROGRESS_TOP = 2;
/** The dot, and the mark that replaces it where a run gave up. */
const DOT_SIZE = 9;
const FAIL_SIZE = 13;
/** The right edge every mark in the header is set back from. */
const MARK_EDGE = 12;
/** The count of results, and the gap keeping it clear of the dot. */
const COUNT_WIDTH = 26;
const COUNT_HEIGHT = 14;
const COUNT_GAP = 6;
/** The bright dot that rides the leading end of each arc. */
const HEAD_SIZE = 7;

/**
 * The tint laid over the card while the sweep crosses it.
 *
 * A soft band of the node's own colour, transparent at both edges, so it reads
 * as light passing over the card rather than as a coloured rectangle moving
 * across it. Its place is given in the card's own pixels, with the axis tilted
 * so the band crosses the card diagonally.
 */
function sheenPaint(color: string, fromX: number, toX: number, height: number) {
  const clear = `${color}00`;
  return {
    type: "linear" as const,
    from: { x: fromX, y: -height * 0.25 },
    to: { x: toX, y: height * 0.25 },
    stops: [
      { offset: 0, color: clear },
      { offset: 0.5, color },
      { offset: 1, color: clear },
    ],
  };
}

/**
 * Whether two readings of a node's run are the same reading.
 *
 * Field by field rather than by identity: the reading is built fresh on every
 * push, so identity would say "changed" to every card a run covers on every
 * word it says, which is the redraw this comparison exists to avoid.
 */
export function sameRun(
  one: NodeRunView | null,
  other: NodeRunView | null,
): boolean {
  if (one === null || other === null) return one === other;
  return (
    one.status === other.status &&
    one.progress === other.progress &&
    one.error === other.error &&
    one.said === other.said
  );
}

/** How many results the node's last ask made, counting the one it keeps. */
function resultCount(node: WorkflowNode): number {
  const slots = (node.data as { resultSlots?: ResultSlot[] }).resultSlots;
  return slots?.length ?? 0;
}

const KIND_GLYPH: Record<NodeKind, string> = {
  text: "T",
  image: "🖻",
  audio: "♪",
  video: "▶",
  script: "S",
  operation: "⚙",
  group: "▦",
  export: "⇪",
  extension: "✦",
  director: "◈",
};

function summarize(node: WorkflowNode): string {
  const data = node.data as Record<string, unknown>;
  switch (node.kind) {
    case "text": {
      const content = typeof data.content === "string" ? data.content : "";
      if (content.trim()) return content.slice(0, 120);
      return (
        generationSummary(node) || i18n.t("editor:canvas.doubleClickToEdit")
      );
    }
    case "image":
    case "audio":
    case "video":
      if (data.assetId) return i18n.t("editor:canvas.assetLinked");
      return generationSummary(node) || i18n.t("editor:canvas.noAssetYet");
    case "script":
      return i18n.t("domain:nodeTitle.script");
    case "operation":
      return String(data.operationType ?? "operation");
    case "group": {
      const children = Array.isArray(data.childNodeIds)
        ? data.childNodeIds.length
        : 0;
      return children === 1
        ? i18n.t("editor:counts.itemsOne", { count: children })
        : i18n.t("editor:counts.itemsMany", { count: children });
    }
    case "export":
      return String(data.format ?? "export").toUpperCase();
    case "extension": {
      const slots = Array.isArray(data.resultSlots) ? data.resultSlots : [];
      const primary = slots[0] as
        { text?: string; assetId?: string } | undefined;
      if (primary?.text?.trim()) return primary.text.slice(0, 120);
      if (primary?.assetId) return i18n.t("editor:canvas.assetLinked");
      const state = data.extension as { extensionId?: string } | undefined;
      return state?.extensionId ?? "extension";
    }
    case "director":
      return i18n.t("domain:nodeTitle.director");
  }
}

/**
 * What the card's one line of body text says.
 *
 * A text answer arrives in pieces, and the card shows the pieces that have
 * landed rather than waiting for the whole of them: the node reads as working,
 * and the words themselves are the proof.
 */
function wordsFor(node: WorkflowNode, run: NodeRunView | null): string {
  if (node.kind === "text" && run && run.said.trim() !== "") {
    return run.said.slice(0, 120);
  }
  return summarize(node);
}

/** Card body area below the header, inset from the frame. */
function mediaArea(bounds: { width: number; height: number }) {
  return {
    x: 8,
    y: NODE_HEADER_HEIGHT + 8,
    width: bounds.width - 16,
    height: bounds.height - NODE_HEADER_HEIGHT - 16,
  };
}

function layoutMedia(
  view: NodeView,
  bounds: { width: number; height: number },
) {
  const area = mediaArea(bounds);
  if (view.media.thumb) {
    view.media.thumb.set({
      x: area.x,
      y: area.y,
      width: area.width,
      height: area.height,
    });
  }
  if (view.media.badge) {
    view.media.badge.set({
      x: area.x + 8,
      y: area.y + area.height - 24,
      width: area.width - 16,
    });
  }
  const bars = view.media.bars;
  if (bars.length > 0) {
    const gap = 3;
    const barWidth = Math.max(
      2,
      (area.width - gap * (bars.length - 1)) / bars.length,
    );
    bars.forEach((bar, index) => {
      const peak = Number(bar.data?.peak ?? 0.5);
      const height = Math.max(4, area.height * peak);
      bar.set({
        x: area.x + index * (barWidth + gap),
        y: area.y + (area.height - height) / 2,
        width: barWidth,
        height,
      });
    });
  }
}

function syncMedia(
  view: NodeView,
  node: WorkflowNode,
  media: MediaCardInfo | null,
) {
  const signature = mediaSignature(media);
  if (view.media.signature === signature) return;
  view.media.signature = signature;
  view.media.thumb?.remove();
  view.media.badge?.remove();
  for (const bar of view.media.bars) bar.remove();
  view.media.thumb = null;
  view.media.badge = null;
  view.media.bars = [];
  if (!media) return;

  if (
    media.state === "ready" &&
    (node.kind === "audio" ||
      (node.kind === "extension" && media.entry?.mime?.startsWith("audio/")))
  ) {
    const accent = canvasTheme.kindAccent.audio;
    view.media.bars = waveformPeaks(media.entry?.sha256).map((peak) => {
      const bar = new Rect({
        cornerRadius: 1,
        fill: accent,
        opacity: 0.85,
        hittable: false,
        data: { peak },
      });
      view.group.add(bar);
      return bar;
    });
  } else if (media.state === "ready" && media.url) {
    view.media.thumb = new Rect({
      cornerRadius: 8,
      fill: { type: "image", url: media.url, mode: "cover" },
      hittable: false,
    });
    view.group.add(view.media.thumb);
  } else if (media.state !== "ready") {
    // Missing / changed / empty: a distinct broken-media wash.
    view.media.thumb = new Rect({
      cornerRadius: 8,
      fill: canvasTheme.alertFill,
      dashPattern: [4, 3],
      stroke: canvasTheme.portRejected,
      strokeWidth: 1,
      hittable: false,
    });
    view.group.add(view.media.thumb);
  }
  // A video with no poster draws no picture here: its own first frame is put
  // over the card by the overlay that plays it, and the file itself is not
  // something an image fill can decode.

  if (media.label) {
    view.media.badge = new Text({
      text: media.state === "ready" ? media.label : `⚠ ${media.label}`,
      fontSize: 11,
      fill:
        media.state === "ready"
          ? canvasTheme.nodeTitle
          : canvasTheme.portRejected,
      fontFamily: canvasTheme.fontFamily,
      textOverflow: "…",
      hittable: false,
    });
    view.group.add(view.media.badge);
  }
  layoutMedia(view, node.bounds);
}

export function createNodeView(
  node: WorkflowNode,
  visual: NodeVisualState,
  media: MediaCardInfo | null = null,
  hideMask = false,
): NodeView {
  const accentColor = canvasTheme.kindAccent[node.kind];
  const group = new Group({
    x: node.bounds.x,
    y: node.bounds.y,
    data: { role: "node", nodeId: node.id },
  });
  const frame = new Rect({
    x: 0,
    y: 0,
    width: node.bounds.width,
    height: node.bounds.height,
    cornerRadius: 12,
    fill: canvasTheme.nodeFill,
    stroke: canvasTheme.nodeStroke,
    strokeWidth: 1,
    shadow: { x: 0, y: 8, blur: 20, color: canvasTheme.nodeShadow },
    data: { role: "body", nodeId: node.id },
  });
  if (node.kind === "group") {
    frame.set({
      fill: canvasTheme.groupFill,
      dashPattern: [6, 4],
    });
  }
  const accent = new Rect({
    x: 0,
    y: 0,
    width: 4,
    height: node.bounds.height,
    cornerRadius: [12, 0, 0, 12],
    fill: accentColor,
    hittable: false,
  });
  const title = new Text({
    x: 14,
    y: 7,
    width: node.bounds.width - 52,
    text: `${KIND_GLYPH[node.kind]}  ${node.title}`,
    fontSize: 13,
    fontWeight: 600,
    fill: canvasTheme.nodeTitle,
    fontFamily: canvasTheme.fontFamily,
    textOverflow: "…",
    hittable: false,
  });
  const summary = new Text({
    x: 14,
    y: NODE_HEADER_HEIGHT + 12,
    width: node.bounds.width - 28,
    height: node.bounds.height - NODE_HEADER_HEIGHT - 20,
    text: wordsFor(node, visual.run),
    fontSize: 12,
    fill: canvasTheme.nodeMuted,
    fontFamily: canvasTheme.fontFamily,
    textOverflow: "…",
    hittable: false,
  });
  group.add(frame);
  group.add(accent);
  group.add(title);
  group.add(summary);

  const view: NodeView = {
    group,
    frame,
    accent,
    title,
    summary,
    ports: new Map(),
    hideMask,
    node,
    visual,
    storyBadge: null,
    freshnessBadge: null,
    statusDot: null,
    failMark: null,
    progress: null,
    resultCount: null,
    halo: null,
    media: { signature: "", thumb: null, badge: null, bars: [] },
  };
  syncMedia(view, node, media);
  syncPorts(view, node, hideMask);
  applyVisual(view, visual);
  return view;
}

function syncPorts(view: NodeView, node: WorkflowNode, hideMask: boolean) {
  const next = layoutPorts(node, hideMask);
  for (const [portId, port] of next) {
    const existing = view.ports.get(portId);
    if (existing) {
      existing.local = port.local;
      existing.dot.set({
        x: port.local.x - PORT_RADIUS,
        y: port.local.y - PORT_RADIUS,
      });
      continue;
    }
    const dot = new Ellipse({
      x: port.local.x - PORT_RADIUS,
      y: port.local.y - PORT_RADIUS,
      width: PORT_RADIUS * 2,
      height: PORT_RADIUS * 2,
      fill: canvasTheme.port,
      stroke: canvasTheme.nodeFill,
      strokeWidth: 1.5,
      data: { role: "port", nodeId: node.id, portId },
    });
    view.group.add(dot);
    port.dot = dot;
    view.ports.set(portId, port);
  }
  for (const [portId, port] of view.ports) {
    if (!next.has(portId)) {
      port.dot.remove();
      view.ports.delete(portId);
    }
  }
}

/** Where a mark of this size sits in the header's right-hand corner. */
function markSlot(width: number, size: number) {
  return { x: width - MARK_EDGE - size, y: (NODE_HEADER_HEIGHT - size) / 2 };
}

/** Where the measure of a run starts, and how far it may go. */
function measureSpan(width: number) {
  return { x: PROGRESS_INSET, span: Math.max(0, width - PROGRESS_INSET * 2) };
}

/** Where the count of results sits, clear of the mark beside it. */
function countSlot(width: number) {
  return {
    x: width - MARK_EDGE - DOT_SIZE - COUNT_GAP - COUNT_WIDTH,
    y: (NODE_HEADER_HEIGHT - COUNT_HEIGHT) / 2,
  };
}

/**
 * Places the measure of a run across a card this wide.
 *
 * The bar reaches as far as anybody has measured, and never less than its own
 * height: a run that has begun has begun, however little of it is known. Where
 * nobody has measured a fraction at all, the stripe stands in for the bar.
 */
function placeMeasure(
  measure: { track: Rect; fill: Rect; stripes: Line },
  width: number,
  measured: number | null,
) {
  const { x, span } = measureSpan(width);
  const band = PROGRESS_TOP + PROGRESS_HEIGHT / 2;
  measure.track.set({ x, width: span });
  measure.stripes.set({ points: [x, band, x + span, band] });
  measure.fill.set({
    x,
    width: Math.max(
      PROGRESS_HEIGHT,
      span * Math.min(1, Math.max(0, measured ?? 0)),
    ),
  });
}

/**
 * Everything the card says about its node's own run.
 *
 * Each mark is made only while it is wanted and taken away the moment it is
 * not, so a card nobody has ever asked carries nothing at all, and one whose
 * run has ended keeps only the count of what it made.
 */
function syncRunMarks(
  view: NodeView,
  node: WorkflowNode,
  visual: NodeVisualState,
) {
  const run = visual.run;
  const status = run?.status ?? null;
  const failed = status === "failed";
  const going = status === "queued" || status === "running";
  const measured = going ? (run?.progress ?? null) : null;
  const width = node.bounds.width;
  const color = canvasTheme.runStatus[status ?? ""] ?? canvasTheme.nodeMuted;

  // A run that gave up is said by the mark below, which is louder: the two
  // never stand in the same corner at once.
  if (status === null || failed) {
    view.statusDot?.remove();
    view.statusDot = null;
  } else {
    if (!view.statusDot) {
      view.statusDot = new Ellipse({
        width: DOT_SIZE,
        height: DOT_SIZE,
        stroke: canvasTheme.nodeFill,
        strokeWidth: 1.5,
        hittable: false,
      });
      view.group.add(view.statusDot);
    }
    view.statusDot.set({ ...markSlot(width, DOT_SIZE), fill: color });
  }

  if (failed) {
    if (!view.failMark) {
      const mark = new Group({ hittable: false });
      mark.add(
        new Ellipse({
          width: FAIL_SIZE,
          height: FAIL_SIZE,
          fill: canvasTheme.runStatus.failed ?? canvasTheme.portRejected,
          hittable: false,
        }),
      );
      mark.add(
        new Text({
          width: FAIL_SIZE,
          height: FAIL_SIZE,
          text: "!",
          fontSize: 10,
          fontWeight: 700,
          fill: canvasTheme.nodeFill,
          fontFamily: canvasTheme.fontFamily,
          textAlign: "center",
          verticalAlign: "middle",
          hittable: false,
        }),
      );
      view.group.add(mark);
      view.failMark = mark;
    }
    view.failMark.set(markSlot(width, FAIL_SIZE));
  } else {
    view.failMark?.remove();
    view.failMark = null;
  }

  if (going) {
    if (!view.progress) {
      const track = new Rect({
        y: PROGRESS_TOP,
        height: PROGRESS_HEIGHT,
        cornerRadius: PROGRESS_HEIGHT / 2,
        fill: canvasTheme.progressTrack,
        hittable: false,
      });
      const fill = new Rect({
        y: PROGRESS_TOP,
        height: PROGRESS_HEIGHT,
        cornerRadius: PROGRESS_HEIGHT / 2,
        fill: color,
        hittable: false,
      });
      const stripes = new Line({
        strokeWidth: PROGRESS_HEIGHT,
        stroke: color,
        dashPattern: [9, 7],
        opacity: 0.75,
        hittable: false,
      });
      view.group.add(track);
      view.group.add(fill);
      view.group.add(stripes);
      view.progress = { track, fill, stripes };
    }
    placeMeasure(view.progress, width, measured);
  } else {
    view.progress?.track.remove();
    view.progress?.fill.remove();
    view.progress?.stripes.remove();
    view.progress = null;
  }

  const made = resultCount(node);
  if (made > 1) {
    if (!view.resultCount) {
      view.resultCount = new Text({
        width: COUNT_WIDTH,
        height: COUNT_HEIGHT,
        fontSize: 10,
        fill: canvasTheme.nodeMuted,
        fontFamily: canvasTheme.fontFamily,
        textAlign: "right",
        verticalAlign: "middle",
        hittable: false,
      });
      view.group.add(view.resultCount);
    }
    view.resultCount.set({ ...countSlot(width), text: `×${made}` });
  } else {
    view.resultCount?.remove();
    view.resultCount = null;
  }

  const shown = !visual.lowDetail;
  if (view.statusDot) view.statusDot.visible = shown;
  if (view.failMark) view.failMark.visible = shown;
  if (view.resultCount) view.resultCount.visible = shown;
  if (view.progress) {
    view.progress.track.visible = shown;
    view.progress.fill.visible = shown && measured !== null;
    view.progress.stripes.visible = shown && measured === null;
  }
}

/**
 * The light round a card whose node is being worked on.
 *
 * Four layers, from the outside in: a wide, soft aura that breathes; sonar
 * rings travelling out; the comet of arcs, wakes and bright heads going round
 * the ring; and a faint band sweeping across the card itself. Together they
 * say "working" from across the canvas, where one thin ring was easy to miss.
 *
 * Made the moment a run reaches the node and taken away the moment it leaves.
 * The rings are put under the card, where they belong; the sweep is the one
 * layer over it, faint enough to pass over words without hiding them.
 */
function syncHalo(view: NodeView, node: WorkflowNode, visual: NodeVisualState) {
  const status = visual.run?.status ?? null;
  const lit = status === "queued" || status === "running";
  if (!lit) {
    if (view.halo) {
      const halo = view.halo;
      halo.bloom.remove();
      halo.ripples.forEach((ripple) => ripple.remove());
      halo.glow.remove();
      halo.tails.forEach((tail) => tail.remove());
      halo.arcs.remove();
      halo.heads.group.remove();
      halo.sheen.remove();
      view.halo = null;
    }
    return;
  }
  const waiting = status === "queued";
  const color = canvasTheme.kindAccent[node.kind] ?? canvasTheme.nodeMuted;
  const offset = haloOffset(visual.selected);
  if (!view.halo) {
    const bounds = node.bounds;
    const ring = haloRing(bounds, offset);
    const pattern = haloArcs(bounds, offset);
    const bloom = new Rect({
      ...haloRing(bounds, offset + HALO_BLOOM_STANDOFF),
      fill: "#00000000",
      stroke: color,
      strokeWidth: HALO_BLOOM_STROKE,
      shadow: { x: 0, y: 0, blur: HALO_BLOOM_BLUR, color },
      opacity: 0,
      hittable: false,
    });
    const ripples = Array.from(
      { length: HALO_SONAR_RINGS },
      () =>
        new Rect({
          ...ring,
          fill: "#00000000",
          stroke: canvasTheme.haloCore,
          strokeWidth: HALO_SONAR_STROKE.start,
          opacity: 0,
          hittable: false,
        }),
    );
    const glow = new Rect({
      ...ring,
      fill: "#00000000",
      stroke: color,
      strokeWidth: HALO_GLOW_STROKE,
      shadow: { x: 0, y: 0, blur: HALO_GLOW_BLUR, color },
      hittable: false,
    });
    const tails = pattern.tails.map(
      (tail) =>
        new Rect({
          ...ring,
          fill: "#00000000",
          stroke: color,
          strokeWidth: tail.width,
          strokeCap: "round",
          dashPattern: [tail.dash, tail.gap],
          hittable: false,
        }),
    );
    const arcs = new Rect({
      ...ring,
      fill: "#00000000",
      stroke: canvasTheme.haloCore,
      strokeWidth: HALO_STROKE,
      strokeCap: "round",
      dashPattern: [pattern.dash, pattern.gap],
      hittable: false,
    });
    const heads = new Group({ hittable: false });
    const sheen = new Rect({
      x: 0,
      y: 0,
      width: bounds.width,
      height: bounds.height,
      cornerRadius: HALO_CORNER_RADIUS,
      fill: sheenPaint(
        color,
        -bounds.width * HALO_SHEEN_BAND,
        0,
        bounds.height,
      ),
      opacity: 0,
      hittable: false,
    });

    let at = 0;
    view.group.addAt(bloom, at++);
    ripples.forEach((ripple) => view.group.addAt(ripple, at++));
    view.group.addAt(glow, at++);
    tails.forEach((tail) => view.group.addAt(tail, at++));
    view.group.addAt(arcs, at++);
    view.group.addAt(heads, at++);
    view.group.add(sheen);

    view.halo = {
      bloom,
      ripples,
      glow,
      tails,
      arcs,
      heads: { group: heads, dots: [] },
      sheen,
      pattern,
      width: bounds.width,
      height: bounds.height,
      offset,
      waiting,
      color,
    };
    syncHeads(view);
  } else if (view.halo.color !== color) {
    const halo = view.halo;
    halo.color = color;
    halo.bloom.set({
      stroke: color,
      shadow: { x: 0, y: 0, blur: HALO_BLOOM_BLUR, color },
    });
    halo.glow.set({
      stroke: color,
      shadow: { x: 0, y: 0, blur: HALO_GLOW_BLUR, color },
    });
    halo.tails.forEach((tail) => tail.set({ stroke: color }));
    halo.heads.dots.forEach((dot) =>
      dot.set({ shadow: { x: 0, y: 0, blur: 10, color } }),
    );
  }
  const halo = view.halo;
  if (halo && halo.waiting !== waiting) halo.waiting = waiting;
  placeHalo(view, node.bounds, offset);
}

/** Keeps one glowing dot in the head group for every arc the card carries. */
function syncHeads(view: NodeView) {
  const halo = view.halo;
  if (!halo) return;
  const wanted = halo.pattern.arcs;
  while (halo.heads.dots.length < wanted) {
    const dot = new Ellipse({
      width: HEAD_SIZE,
      height: HEAD_SIZE,
      fill: canvasTheme.haloCore,
      shadow: { x: 0, y: 0, blur: 10, color: halo.color },
      opacity: 0,
      hittable: false,
    });
    halo.heads.group.add(dot);
    halo.heads.dots.push(dot);
  }
  while (halo.heads.dots.length > wanted) {
    halo.heads.dots.pop()?.remove();
  }
}

/**
 * Puts the light round a card of this size, cutting its arcs again only where
 * the card itself changed size: the cut follows the distance round the ring,
 * and that distance is worth measuring once per resize rather than per frame.
 */
function placeHalo(
  view: NodeView,
  bounds: { width: number; height: number },
  offset: number,
) {
  const halo = view.halo;
  if (!halo) return;
  const ring = haloRing(bounds, offset);
  halo.bloom.set(haloRing(bounds, offset + HALO_BLOOM_STANDOFF));
  halo.glow.set(ring);
  halo.tails.forEach((tail) => tail.set(ring));
  halo.arcs.set(ring);
  halo.sheen.set({
    x: 0,
    y: 0,
    width: bounds.width,
    height: bounds.height,
    cornerRadius: Math.min(
      HALO_CORNER_RADIUS,
      bounds.width / 2,
      bounds.height / 2,
    ),
  });
  // Both the card's size and its standoff decide how far it is round the ring,
  // so either one changing asks for the arcs and the wakes to be cut again.
  if (
    halo.width !== bounds.width ||
    halo.height !== bounds.height ||
    halo.offset !== offset
  ) {
    halo.width = bounds.width;
    halo.height = bounds.height;
    halo.offset = offset;
    halo.pattern = haloArcs(bounds, offset);
    halo.arcs.set({ dashPattern: [halo.pattern.dash, halo.pattern.gap] });
    halo.tails.forEach((tail, index) => {
      const cut = halo.pattern.tails[index];
      tail.set({ dashPattern: [cut.dash, cut.gap] });
    });
    syncHeads(view);
  }
}

/**
 * One frame of the light's movement, asked for by the controller's clock.
 *
 * Kept apart from the drawing above on purpose: everything else about a card is
 * redrawn when something about the node changes, while this is redrawn because
 * time passed, and folding the two together would repaint whole cards sixty
 * times a second for as long as anything on the canvas is running.
 */
export function advanceHalo(view: NodeView, at: number) {
  const halo = view.halo;
  if (!halo) return;
  const frame = haloFrame(at, halo.pattern, halo.waiting);
  halo.bloom.set({ opacity: frame.bloom });
  halo.glow.set({ opacity: frame.glow });
  halo.arcs.set({ dashOffset: frame.dashOffset, opacity: frame.arc });
  halo.tails.forEach((tail, index) => {
    tail.set({
      dashOffset: frame.tails[index].dashOffset,
      opacity: frame.tails[index].opacity,
    });
  });
  halo.ripples.forEach((ripple, index) => {
    const flight = frame.ripples[index];
    ripple.set({
      ...flight.ring,
      opacity: flight.opacity,
      strokeWidth: flight.width,
    });
  });
  halo.heads.dots.forEach((dot, index) => {
    const head = frame.heads[index];
    if (!head) return;
    dot.set({
      x: head.x - HEAD_SIZE / 2,
      y: head.y - HEAD_SIZE / 2,
      opacity: frame.arc,
    });
  });
  const card = halo.pattern.card;
  const sheen = frame.sheen;
  halo.sheen.set({
    fill: sheenPaint(halo.color, sheen.x, sheen.x + sheen.width, card.height),
    opacity: sheen.opacity,
  });
}

/**
 * The leaves a running card's light is drawn with.
 *
 * Asked for by the export, which takes a picture of the document rather than of
 * the moment: a ring that says "this is working right now" has no business
 * being baked into a file somebody keeps.
 */
export function haloLeaves(view: NodeView): Array<Rect | Group> {
  const halo = view.halo;
  if (!halo) return [];
  return [
    halo.bloom,
    ...halo.ripples,
    halo.glow,
    ...halo.tails,
    halo.arcs,
    halo.heads.group,
    halo.sheen,
  ];
}

function syncStoryBadge(view: NodeView, visual: NodeVisualState) {
  const story = visual.story;
  if (story === null) {
    view.storyBadge?.remove();
    view.storyBadge = null;
    return;
  }
  if (view.storyBadge === null) {
    view.storyBadge = new Text({
      fontSize: 11,
      fontFamily: canvasTheme.fontFamily,
      textOverflow: "…",
      hittable: false,
    });
    view.group.add(view.storyBadge);
  }
  view.storyBadge.set({
    x: 14,
    y: NODE_HEADER_HEIGHT + 4,
    width: view.node.bounds.width - 28,
    text: story.label,
    fill: story.invalid ? canvasTheme.portRejected : canvasTheme.nodeMuted,
    visible: !visual.lowDetail,
  });
}

function syncFreshnessBadge(view: NodeView, visual: NodeVisualState) {
  const freshness = visual.freshness;
  if (freshness === null) {
    view.freshnessBadge?.remove();
    view.freshnessBadge = null;
    return;
  }
  if (view.freshnessBadge === null) {
    view.freshnessBadge = new Text({
      fontSize: 11,
      fontFamily: canvasTheme.fontFamily,
      textOverflow: "…",
      hittable: false,
    });
    view.group.add(view.freshnessBadge);
  }
  view.freshnessBadge.set({
    x: 14,
    y: NODE_HEADER_HEIGHT + (visual.story === null ? 4 : 24),
    width: view.node.bounds.width - 28,
    text: freshness.label,
    fill: freshness.stale ? canvasTheme.portRejected : canvasTheme.nodeMuted,
    visible: !visual.lowDetail,
  });
}

/**
 * Repaints what the scene says about a card whose own content has not moved:
 * its selection, hover, dimming, run and notices. The words, ports and picture
 * are left as they are, which is most of what an update costs.
 */
export function repaintNodeView(view: NodeView, visual: NodeVisualState) {
  // The body's words are the one thing a card says that a run changes.
  if (!sameRun(view.visual.run, visual.run)) {
    view.summary.set({ text: wordsFor(view.node, visual.run) });
  }
  applyVisual(view, visual);
}

function applyVisual(view: NodeView, visual: NodeVisualState) {
  const { frame, title, summary, group } = view;
  frame.strokeWidth = visual.selected ? 2 : visual.hovered ? 1.5 : 1;
  frame.stroke = visual.selected
    ? canvasTheme.selection
    : visual.hovered
      ? canvasTheme.nodeMuted
      : canvasTheme.nodeStroke;
  const hasMedia = view.media.signature !== "";
  const storyOffset = visual.story === null ? 0 : 24;
  const freshnessOffset = visual.freshness === null ? 0 : 24;
  summary.set({
    y: NODE_HEADER_HEIGHT + 12 + storyOffset + freshnessOffset,
    height:
      view.node.bounds.height -
      NODE_HEADER_HEIGHT -
      20 -
      storyOffset -
      freshnessOffset,
  });
  summary.visible = !visual.lowDetail && !hasMedia;
  syncStoryBadge(view, visual);
  syncFreshnessBadge(view, visual);
  title.width = view.node.bounds.width - 52;
  if (view.media.thumb) view.media.thumb.visible = !visual.lowDetail;
  if (view.media.badge) view.media.badge.visible = !visual.lowDetail;
  for (const bar of view.media.bars) bar.visible = !visual.lowDetail;
  for (const port of view.ports.values()) {
    port.dot.visible = !visual.lowDetail;
  }
  syncRunMarks(view, view.node, visual);
  syncHalo(view, view.node, visual);
  group.opacity = visual.dimmed ? dimOpacity(visual.run) : 1;
}

/** Returns true when the port layout changed and edges must be refreshed. */
export function updateNodeView(
  view: NodeView,
  node: WorkflowNode,
  visual: NodeVisualState,
  media: MediaCardInfo | null = null,
  hideMask = false,
): boolean {
  const portsChanged =
    view.node.bounds.width !== node.bounds.width ||
    view.node.ports !== node.ports ||
    view.hideMask !== hideMask;
  view.node = node;
  view.hideMask = hideMask;
  view.group.set({ x: node.bounds.x, y: node.bounds.y });
  view.frame.set({ width: node.bounds.width, height: node.bounds.height });
  view.accent.set({ height: node.bounds.height });
  view.title.set({
    text: `${KIND_GLYPH[node.kind]}  ${node.title}`,
    width: node.bounds.width - 52,
  });
  view.summary.set({
    y: NODE_HEADER_HEIGHT + 12,
    width: node.bounds.width - 28,
    height: node.bounds.height - NODE_HEADER_HEIGHT - 20,
    text: wordsFor(node, visual.run),
  });
  syncMedia(view, node, media);
  layoutMedia(view, node.bounds);
  syncPorts(view, node, hideMask);
  applyVisual(view, visual);
  return portsChanged || view.visual.lowDetail !== visual.lowDetail;
}

export function portAnchorWorld(view: NodeView, portId: string): Point | null {
  const port = view.ports.get(portId);
  if (!port) return null;
  return {
    x: (view.group.x ?? view.node.bounds.x) + port.local.x,
    y: (view.group.y ?? view.node.bounds.y) + port.local.y,
  };
}

/** Repositions/resizes the view without touching the model reference. */
export function previewNodeBounds(
  view: NodeView,
  bounds: { x: number; y: number; width: number; height: number },
) {
  view.group.set({ x: bounds.x, y: bounds.y });
  view.frame.set({ width: bounds.width, height: bounds.height });
  view.accent.set({ height: bounds.height });
  view.title.set({ width: bounds.width - 52 });
  view.statusDot?.set(markSlot(bounds.width, DOT_SIZE));
  view.failMark?.set(markSlot(bounds.width, FAIL_SIZE));
  view.resultCount?.set(countSlot(bounds.width));
  placeHalo(view, bounds, haloOffset(view.visual.selected));
  if (view.progress) {
    placeMeasure(
      view.progress,
      bounds.width,
      view.visual.run?.progress ?? null,
    );
  }
  view.summary.set({
    width: bounds.width - 28,
    height: bounds.height - NODE_HEADER_HEIGHT - 20,
  });
  layoutMedia(view, bounds);
  const laidOut = layoutPorts(
    {
      ...view.node,
      bounds,
    },
    view.hideMask,
  );
  for (const [portId, port] of view.ports) {
    const next = laidOut.get(portId);
    if (!next) continue;
    port.local = next.local;
    port.dot.set({
      x: next.local.x - PORT_RADIUS,
      y: next.local.y - PORT_RADIUS,
    });
  }
}

export type PortHighlight = "compatible" | "rejected" | "candidate" | null;

/** Connect-time port affordance; null restores the default dot. */
export function setPortHighlight(
  view: NodeView,
  portId: string,
  state: PortHighlight,
) {
  const port = view.ports.get(portId);
  if (!port) return;
  if (state === "compatible") {
    port.dot.set({
      fill: canvasTheme.portCompatible,
      strokeWidth: 2,
      stroke: canvasTheme.portCompatible,
    });
  } else if (state === "candidate") {
    port.dot.set({
      fill: canvasTheme.selection,
      strokeWidth: 2.5,
      stroke: canvasTheme.selection,
    });
  } else if (state === "rejected") {
    port.dot.set({
      fill: canvasTheme.portRejected,
      strokeWidth: 1.5,
      stroke: canvasTheme.nodeFill,
    });
  } else {
    port.dot.set({
      fill: canvasTheme.port,
      strokeWidth: 1.5,
      stroke: canvasTheme.nodeFill,
    });
  }
}
