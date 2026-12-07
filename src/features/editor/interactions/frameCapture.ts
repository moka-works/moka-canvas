import { framesApi, type FramePosition } from "../../../api/frames";
import {
  CASCADE_DROP_OFFSET,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  createNode,
  effectiveStoryLink,
  findNode,
  newId,
  nowIso,
  validateEdgeCandidate,
  type AssetId,
  type AssetProvenance,
  type CanvasDocument,
  type CanvasId,
  type DocumentCommand,
  type MokaFile,
  type NodeId,
  type Point,
  type Rect,
  type ResourceEntry,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useEditorStore } from "../stores/editorStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { playheadOf } from "../canvas/videoPlayhead";
import { failureDetail } from "./runFreshness";

/** Room for the wire between a card and the picture taken out of it. */
const BESIDE_GAP_PX = 80;
/** How far a new card keeps from the ones already on the canvas. */
const NODE_CLEARANCE_PX = 24;
/** How many steps down a card is tried before it lands where it was asked to. */
const PLACEMENT_REACH = 8;

/** The port a frame leaves a picture card by, and the one it arrives at. */
const PICTURE_OUT = "out";
const FIRST_FRAME = "firstFrame";

/** How a capture ended, for a caller that has to say what happened. */
export type FrameOutcome =
  | {
      ok: true;
      /** The card the picture was put on, beside the film it came from. */
      nodeId: NodeId;
      /** The picture the server filed. */
      entry: ResourceEntry;
    }
  | {
      ok: false;
      /** The whole of what the server said, with the values it answered with. */
      reason: string;
    };

/** Whether two rectangles come within `clearance` of touching. */
function rectsOverlap(a: Rect, b: Rect, clearance: number): boolean {
  return (
    a.x < b.x + b.width + clearance &&
    b.x < a.x + a.width + clearance &&
    a.y < b.y + b.height + clearance &&
    b.y < a.y + a.height + clearance
  );
}

/**
 * Where the picture taken out of a film goes: beside the card it came from,
 * to the right, since what is taken out of a shot is what the next one starts
 * from. Stepped down when a card already stands there, and left where it was
 * asked for when a canvas tiled wall to wall leaves nowhere clear — a card that
 * covers another is better than no card at all.
 */
function besideSource(canvas: CanvasDocument, source: WorkflowNode): Point {
  const desired = {
    x: source.bounds.x + source.bounds.width + BESIDE_GAP_PX,
    y: source.bounds.y,
  };
  const covered = (at: Point) => {
    const bounds: Rect = {
      x: at.x,
      y: at.y,
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
    };
    return canvas.nodes.some((node) =>
      rectsOverlap(bounds, node.bounds, NODE_CLEARANCE_PX),
    );
  };
  let spot = desired;
  for (let step = 1; step <= PLACEMENT_REACH && covered(spot); step += 1) {
    spot = { x: desired.x, y: desired.y + step * CASCADE_DROP_OFFSET };
  }
  return spot;
}

/** The card a captured picture is put on: an ordinary picture card of its own. */
function frameNodeFor(
  canvas: CanvasDocument,
  source: WorkflowNode,
  entry: ResourceEntry,
): WorkflowNode {
  const node = createNode("image", besideSource(canvas, source));
  node.title = entry.name;
  const poster = entry.probe?.posterAssetId;
  node.data = {
    assetId: entry.id,
    ...(poster === undefined ? {} : { posterAssetId: poster }),
  };
  return node;
}

/** The film a provenance says a picture was taken out of, by id. */
function namedSource(provenance: AssetProvenance): AssetId | undefined {
  const snapshot = provenance.parameterSnapshot;
  const recorded =
    snapshot?.sourceAssetId ?? snapshot?.fromAssetId ?? snapshot?.videoAssetId;
  return (
    provenance.inputAssetIds?.[0] ??
    (typeof recorded === "string" ? recorded : undefined)
  );
}

/**
 * The film this picture was captured from, when the project says it was one.
 *
 * Read from the picture's own provenance rather than from anything this window
 * remembers, so a card made here still answers the question after the project
 * is closed and opened again. A picture a model made always carries a run and
 * is never a frame, however it was asked for.
 */
export function frameSourceOf(
  entry: ResourceEntry,
  resources: ReadonlyMap<AssetId, ResourceEntry>,
): ResourceEntry | null {
  const provenance = entry.provenance;
  if (provenance === undefined || provenance.runId !== undefined) return null;
  const sourceId = namedSource(provenance);
  if (sourceId === undefined) return null;
  const source = resources.get(sourceId);
  if (source === undefined) return null;
  const mime = source.mime ?? source.probe?.mime ?? "";
  return mime.startsWith("video/") ? source : null;
}

/** Whether this picture is a frame taken out of a film of this project. */
export function isCapturedFrame(
  entry: ResourceEntry,
  resources: ReadonlyMap<AssetId, ResourceEntry>,
): boolean {
  return frameSourceOf(entry, resources) !== null;
}

/**
 * Takes a picture out of a video card's film and puts it on the canvas beside
 * that card.
 *
 * Nothing is asked of a model: the film is decoded on this machine and the
 * frame joins the project as an ordinary picture. The card is an ordinary
 * `addNode` of the reader's own history, so taking the step back takes the
 * card off the canvas again while the picture stays filed. A refusal — no
 * ffmpeg, a position outside the film, a file that is not a film at all —
 * writes nothing and hands back the server's whole reason.
 */
export async function captureFrame(
  canvasId: CanvasId,
  nodeId: NodeId,
  at: FramePosition,
): Promise<FrameOutcome> {
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!canvas || !node) {
    return { ok: false, reason: i18n.t("editor:frames.cardGone") };
  }
  const assetId = (node.data as { assetId?: AssetId }).assetId;
  if (node.kind !== "video" || assetId === undefined) {
    return { ok: false, reason: i18n.t("editor:frames.notAVideo") };
  }

  let release: (() => void) | undefined;
  try {
    // What the reader has typed goes out first: the film is read from the
    // stored project, so an edit left waiting would be judged as though it had
    // never been made.
    release = await project.holdWrites();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    const report = await framesApi.capture(assetId, at);
    // The file comes first: a card naming a picture the registry has not heard
    // of is a card nothing here can show.
    useProjectStore.getState().integrateAssetEntry(report.entry, report);
    const made = frameNodeFor(canvas, node, report.entry);
    const applied = execute(i18n.t("editor:frames.history"), [
      { type: "addNode", canvasId, node: made },
    ]);
    if (applied === null) {
      // The picture is filed and stays filed; only the card could not be made,
      // and `execute` has already said why in its own words.
      return { ok: false, reason: i18n.t("editor:frames.cardNotMade") };
    }
    useEditorStore.getState().selectOnly(made.id);
    useAppStore
      .getState()
      .pushToast(
        "success",
        i18n.t("editor:frames.captured", { name: report.entry.name }),
      );
    return { ok: true, nodeId: made.id, entry: report.entry };
  } catch (error) {
    return { ok: false, reason: failureDetail(error) };
  } finally {
    release?.();
  }
}

/**
 * Takes the frame the card's own preview is standing on.
 *
 * Refused rather than guessed when nothing has shown the film yet: a preview
 * that is not on screen has no current frame, and a position invented for it
 * would be a picture nobody looked at.
 */
export async function captureCurrentFrame(
  canvasId: CanvasId,
  nodeId: NodeId,
): Promise<FrameOutcome> {
  const ms = playheadOf(nodeId);
  if (ms === null) {
    return { ok: false, reason: i18n.t("editor:frames.noPlayhead") };
  }
  return captureFrame(canvasId, nodeId, { ms });
}

/** One video card a captured frame may be continued into. */
export interface ContinuationTarget {
  node: WorkflowNode;
  /** Whether the story links this card as a production card. */
  linked: boolean;
  /** Whether something already stands on its first frame. */
  occupied: boolean;
}

/** Whether the story holds this card as a production card of its own. */
function linkedToStory(moka: MokaFile, node: WorkflowNode): boolean {
  const link = effectiveStoryLink(moka, node.story);
  return (
    link !== undefined &&
    link.mode === "production" &&
    link.invalidReason === undefined
  );
}

/**
 * The video cards of this canvas a frame may be continued into, the ones the
 * story links as production cards first.
 *
 * Every video card on the canvas is offered — a frame is a picture, and what
 * it starts is the reader's to choose — but the order says which of them the
 * story already expects, and the caller says so when there are none rather than
 * letting an unrelated card pass for the next shot.
 */
export function continuationTargets(
  moka: MokaFile,
  canvas: CanvasDocument,
): ContinuationTarget[] {
  const targets = canvas.nodes
    .filter((node) => node.kind === "video")
    .map((node) => ({
      node,
      linked: linkedToStory(moka, node),
      occupied: canvas.edges.some(
        (edge) =>
          edge.target.nodeId === node.id && edge.target.portId === FIRST_FRAME,
      ),
    }));
  // A stable sort: the cards the story does not link keep the order the canvas
  // holds them in rather than being shuffled by the partition.
  return [
    ...targets.filter((target) => target.linked),
    ...targets.filter((target) => !target.linked),
  ];
}

/** How connecting a frame to a card ended. */
export type WiringOutcome =
  { ok: true; edgeId: string } | { ok: false; reason: string };

/**
 * Connects a captured frame to the first frame of the video card chosen.
 *
 * Wiring and nothing else: one edge arrives at that card's `firstFrame`, every
 * reference already feeding it stays where it is, and the card's own prompt,
 * model and parameters are not touched at all. Nothing is run — the reader
 * presses Run when the card reads the way they want it to.
 *
 * A first frame already standing there is replaced in the same step of
 * history, which is what connecting to a port that takes one picture means
 * everywhere else on the canvas.
 */
export function connectAsNextFirstFrame(
  canvasId: CanvasId,
  frameNodeId: NodeId,
  targetNodeId: NodeId,
): WiringOutcome {
  const { moka } = useProjectStore.getState();
  const canvas = moka?.canvas.find((entry) => entry.id === canvasId);
  if (!canvas) return { ok: false, reason: i18n.t("editor:frames.cardGone") };
  const frame = findNode(canvas, frameNodeId);
  const target = findNode(canvas, targetNodeId);
  if (!frame || !target) {
    return { ok: false, reason: i18n.t("editor:frames.cardGone") };
  }
  if (frame.kind !== "image") {
    return { ok: false, reason: i18n.t("editor:frames.notAFrame") };
  }
  if (target.kind !== "video") {
    return { ok: false, reason: i18n.t("editor:frames.notAVideoTarget") };
  }

  const source = { nodeId: frameNodeId, portId: PICTURE_OUT };
  const arrival = { nodeId: targetNodeId, portId: FIRST_FRAME };
  const result = validateEdgeCandidate(canvas, source, arrival);
  const commands: DocumentCommand[] = [];
  if (!result.ok) {
    if (result.code !== "CARDINALITY_VIOLATION") {
      return { ok: false, reason: result.message };
    }
    commands.push({
      type: "removeEdges",
      canvasId,
      edgeIds: canvas.edges
        .filter(
          (edge) =>
            edge.target.nodeId === targetNodeId &&
            edge.target.portId === FIRST_FRAME,
        )
        .map((edge) => edge.id),
    });
  }
  const edgeId = newId();
  commands.push({
    type: "addEdge",
    canvasId,
    edge: { id: edgeId, source, target: arrival, createdAt: nowIso() },
  });
  if (execute(i18n.t("editor:frames.connectedHistory"), commands) === null) {
    // `execute` has already said why the document refused the change.
    return { ok: false, reason: i18n.t("editor:frames.notConnected") };
  }
  useEditorStore.getState().announce(
    i18n.t("editor:frames.connected", {
      frame: frame.title,
      target: target.title,
    }),
  );
  return { ok: true, edgeId };
}
