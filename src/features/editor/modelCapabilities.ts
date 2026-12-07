import type { ModelView, ModelsView, ProtocolGroups } from "../../api/models";
import {
  findNode,
  type CanvasDocument,
  type GenerationSpec,
  type WorkflowNode,
} from "../../shared/domain";
import { effectiveDefaultId, protocolFeatures } from "../settings/modelStore";

/** The port a mask is fed through, and the only one that carries it as one. */
export const MASK_PORT = "mask";

/**
 * Whether the image model this node will be asked through takes a mask.
 *
 * The model named by the node wins, and the deployment's default answers where
 * the node names none — the same two steps the server takes. A model nobody can
 * find declares no mask, which is the safe reading: an unknown protocol has
 * promised nothing.
 */
export function imageNodeTakesMask(
  node: WorkflowNode,
  view: ModelsView | null,
  protocols: ProtocolGroups | null,
): boolean {
  if (node.kind !== "image") return false;
  const spec = (node.data as { generation?: GenerationSpec }).generation;
  if (spec !== undefined && spec.capability !== "image") return false;
  const named = (spec?.model ?? "").trim();
  const id = named === "" ? effectiveDefaultId(view, "image") : named;
  if (id === null) return false;
  const held = view?.models.find((model) => model.id === id);
  if (held === undefined) return false;
  return protocolFeatures(protocols, held.protocol).mask === true;
}

/**
 * Whether the mask port is shown for this node: the model takes one, or a mask
 * is already wired into it and its picture would otherwise lose the edge.
 *
 * A wire that already exists is grandfathered rather than hidden with its port;
 * new wires are refused by {@link imageNodeTakesMask} alone.
 */
export function canvasImageShowsMask(
  canvas: CanvasDocument,
  nodeId: string,
  view: ModelsView | null,
  protocols: ProtocolGroups | null,
): boolean {
  const node = findNode(canvas, nodeId);
  if (node === undefined) return false;
  if (imageNodeTakesMask(node, view, protocols)) return true;
  return canvas.edges.some(
    (edge) => edge.target.nodeId === nodeId && edge.target.portId === MASK_PORT,
  );
}

/**
 * The declaration a model makes when it edits a film at all: it takes a
 * control video beside the words and answers with that film changed.
 *
 * The one promise a repaint is opened on. A video protocol that does not say
 * this is never asked to repaint a stretch of a film, however well its service
 * might do it — an entry is opened on a declaration, not on a guess.
 */
export const SEGMENT_EDIT_FEATURE = "videoEdit";

/**
 * The declaration a model makes when it takes the stretch of the control video
 * to work on, so the window can be repainted without this machine cutting it
 * out first.
 *
 * A protocol that edits video but says nothing here is served the cut window
 * instead, which is the other path a repaint can take.
 */
export const SEGMENT_RANGE_FEATURE = "timeRange";

/** What one video model declares about repainting a window of a film. */
export interface SegmentRepaintAbility {
  /** Whether any path is open at all. */
  supported: boolean;
  /** Whether it edits the window of the film itself. */
  native: boolean;
  /** Whether the window has to be cut out and spliced back in here. */
  cutAndRepaint: boolean;
  /** Every feature the model declares, in the words it declared them. */
  declares: string[];
}

/** A model that promises nothing about repainting a window of a film. */
const NO_SEGMENT: SegmentRepaintAbility = {
  supported: false,
  native: false,
  cutAndRepaint: false,
  declares: [],
};

/**
 * What one configured model declares about repainting a window of a film.
 *
 * Read from the converter's own document, the way a mask and a speaker's
 * recording are: a feature is a promise the converter makes, so one that
 * declares no video editing is not offered the entry at all rather than asked
 * and refused later. What it does declare is handed back whole, so the entry
 * can say what the model offers instead of only what it lacks.
 */
export function segmentRepaintAbility(
  model: ModelView | undefined,
  protocols: ProtocolGroups | null,
): SegmentRepaintAbility {
  if (model === undefined || model.category !== "video") return NO_SEGMENT;
  const features = protocolFeatures(protocols, model.protocol);
  const supported = features[SEGMENT_EDIT_FEATURE] === true;
  const native = supported && features[SEGMENT_RANGE_FEATURE] === true;
  return {
    supported,
    native,
    cutAndRepaint: supported && !native,
    declares: Object.keys(features),
  };
}

/**
 * The model this video card would be asked through.
 *
 * The model named by the card wins and the deployment's default answers where
 * the card names none — the same two steps the server takes — so the entry
 * offered is the entry that would really run.
 */
export function videoNodeModel(
  node: WorkflowNode,
  view: ModelsView | null,
): ModelView | undefined {
  if (node.kind !== "video") return undefined;
  const spec = (node.data as { generation?: GenerationSpec }).generation;
  if (spec !== undefined && spec.capability !== "video") return undefined;
  const named = (spec?.model ?? "").trim();
  const id = named === "" ? effectiveDefaultId(view, "video") : named;
  if (id === null) return undefined;
  return view?.models.find((model) => model.id === id);
}

/** What the model this video card would be asked through declares. */
export function videoNodeSegmentAbility(
  node: WorkflowNode,
  view: ModelsView | null,
  protocols: ProtocolGroups | null,
): SegmentRepaintAbility {
  return segmentRepaintAbility(videoNodeModel(node, view), protocols);
}

/** The enabled video models that declare a way to repaint a window. */
export function segmentCapableModels(
  view: ModelsView | null,
  protocols: ProtocolGroups | null,
): ModelView[] {
  if (!view || !Array.isArray(view.models)) return [];
  return view.models.filter(
    (model) =>
      model.enabled &&
      model.category === "video" &&
      segmentRepaintAbility(model, protocols).supported,
  );
}
