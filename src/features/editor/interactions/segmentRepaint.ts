import { segmentApi, type SegmentPreflight } from "../../../api/segment";
import { ApiError } from "../../../api/client";
import {
  findNode,
  newId,
  type CanvasId,
  type DocumentCommand,
  type GenerationSpec,
  type NodeData,
  type NodeId,
  type ResourceEntry,
  type ResultSlot,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { failureDetail } from "./runFreshness";

/** The shortest a window may be: a window of no length is no window. */
export const MIN_WINDOW_MS = 1;

/** A window of a film, in milliseconds from the start of the film. */
export interface SegmentWindow {
  inMs: number;
  outMs: number;
}

/**
 * The window inside a film of the length given, whatever was asked for.
 *
 * A window can never leave the film: the start is held to the film and the end
 * to the film after it, and the end is always at least one millisecond past the
 * start, so what goes to the server is a window the film actually holds. What
 * was asked for and what it became are both left to the caller, which says so
 * when the two differ.
 */
export function clampWindow(
  window: SegmentWindow,
  durationMs: number,
): SegmentWindow {
  const film = Math.max(0, Math.floor(durationMs));
  const start = Math.min(
    Math.max(0, Math.round(window.inMs)),
    Math.max(0, film - MIN_WINDOW_MS),
  );
  const end = Math.min(
    Math.max(start + MIN_WINDOW_MS, Math.round(window.outMs)),
    film,
  );
  return { inMs: start, outMs: end };
}

/** Whether this window is one the film of this length holds as it stands. */
export function windowInside(
  window: SegmentWindow,
  durationMs: number,
): boolean {
  return (
    Number.isInteger(window.inMs) &&
    Number.isInteger(window.outMs) &&
    window.inMs >= 0 &&
    window.inMs < window.outMs &&
    window.outMs <= durationMs
  );
}

/** One length the server named in the details of a refusal. */
export interface SegmentLength {
  /** The name the server gave it, kept as the server wrote it. */
  name: string;
  ms: number;
}

/** How a repaint ended, for a caller that has to say what happened. */
export type SegmentOutcome<Report> =
  | { ok: true; report: Report }
  | {
      ok: false;
      /** The whole of what the server said, with the values it answered with. */
      reason: string;
      /** The machine code it refused with; absent when nothing reached it. */
      code?: string;
      /** Every length the refusal named, which is what a mismatch is read from. */
      lengths: SegmentLength[];
    };

/** What the preflight answered. */
export type SegmentPreflightOutcome = SegmentOutcome<SegmentPreflight>;

/** How the work itself ended. */
export type SegmentRunOutcome =
  | {
      ok: true;
      /** The candidate the server filed, which is the complete new film. */
      slots: ResultSlot[];
      /** The files behind them, which the registry now knows. */
      entries: ResourceEntry[];
    }
  | {
      ok: false;
      reason: string;
      code?: string;
      lengths: SegmentLength[];
    };

/**
 * Every length a refusal names, in the names the server gave them.
 *
 * Read as numbers rather than matched against names this build would have to
 * know: the two durations of a mismatch are the server's to name, and a reader
 * shown the server's own words for both is shown the truth whichever names it
 * chose. Only lengths are taken — a refusal may also answer with a rate or a
 * count, and calling a speed a number of milliseconds would be a lie. The
 * whole refusal, numbers and all, is still handed back in `reason`.
 */
function lengthsOf(details: Record<string, unknown> | undefined) {
  if (details === undefined) return [];
  const length = /ms$|duration|length/i;
  return Object.entries(details)
    .filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === "number" && length.test(entry[0]),
    )
    .map(([name, ms]) => ({ name, ms }));
}

function refused(error: unknown) {
  const api = error instanceof ApiError ? error : null;
  return {
    ok: false as const,
    reason: failureDetail(error),
    ...(api === null ? {} : { code: api.code }),
    lengths: lengthsOf(api?.details),
  };
}

/** The results a card holds, in the order the card lists them. */
function resultSlotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/**
 * What the server says repainting this window would do, before anything is
 * spent.
 *
 * The stored document is settled first, so the answer describes the card the
 * reader is looking at rather than the one they left behind. A refusal — no
 * film on the card, a window the film does not hold, a model that declares no
 * way to repaint one, no renderer to cut and splice with — costs nothing and
 * hands back the server's whole reason.
 */
export async function preflightSegmentRepaint(
  canvasId: CanvasId,
  nodeId: NodeId,
  ask: SegmentWindow & {
    model?: string;
    keepOriginalAudio?: boolean;
  },
): Promise<SegmentPreflightOutcome> {
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!canvas || !node) {
    return {
      ok: false,
      reason: i18n.t("editor:segment.cardGone"),
      lengths: [],
    };
  }
  if (node.kind !== "video") {
    return {
      ok: false,
      reason: i18n.t("editor:segment.notAVideo"),
      lengths: [],
    };
  }

  let release: (() => void) | undefined;
  try {
    release = await project.holdWrites();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    const report = await segmentApi.preflight({
      canvasId,
      nodeId,
      inMs: ask.inMs,
      outMs: ask.outMs,
      ...(ask.model === undefined || ask.model === ""
        ? {}
        : { model: ask.model }),
      ...(ask.keepOriginalAudio === undefined
        ? {}
        : { keepOriginalAudio: ask.keepOriginalAudio }),
    });
    return { ok: true, report };
  } catch (error) {
    return refused(error);
  } finally {
    release?.();
  }
}

/**
 * Repaints the window and files the complete new film as a candidate on the
 * card it was asked about.
 *
 * The card's own picture and the story's take are left exactly as they were:
 * what comes back is one more result on the card, and making it the story's
 * take is the guarded adoption's alone, asked for by the reader afterwards. No
 * node is added — the question was asked of this card, so the answer belongs to
 * this card.
 *
 * The filing is the server's, so it is folded in as one step of the reader's
 * own history rather than sent a second time. A refusal writes nothing at all
 * and hands back the server's whole reason, with both lengths when the reason
 * was that the repaint came back a different length — nothing is spliced until
 * the reader says what should happen about it.
 */
export async function runSegmentRepaint(
  canvasId: CanvasId,
  nodeId: NodeId,
  ask: SegmentWindow & {
    model?: string;
    keepOriginalAudio?: boolean;
    retime?: "keepOriginal";
  },
): Promise<SegmentRunOutcome> {
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!canvas || !node) {
    return {
      ok: false,
      reason: i18n.t("editor:segment.cardGone"),
      lengths: [],
    };
  }
  if (node.kind !== "video") {
    return {
      ok: false,
      reason: i18n.t("editor:segment.notAVideo"),
      lengths: [],
    };
  }

  let release: (() => void) | undefined;
  try {
    // What the reader has typed goes out first: the repaint works on the stored
    // card, so an edit left waiting would be judged as though it were never made.
    release = await project.holdWrites();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    const report = await segmentApi.repaint({
      canvasId,
      nodeId,
      inMs: ask.inMs,
      outMs: ask.outMs,
      ...(ask.model === undefined || ask.model === ""
        ? {}
        : { model: ask.model }),
      ...(ask.keepOriginalAudio === undefined
        ? {}
        : { keepOriginalAudio: ask.keepOriginalAudio }),
      ...(ask.retime === undefined ? {} : { retime: ask.retime }),
    });
    const before = resultSlotsOf(node);
    // The files come first: a candidate that names a film the registry has not
    // heard of is a candidate nothing here can show.
    for (const entry of report.entries) {
      useProjectStore.getState().integrateAssetEntry(entry, report);
    }
    // The whole list the server now holds is taken as it stands, and nothing
    // else about the card is touched: the picture it shows and the ask it
    // carries stay exactly what they were.
    const commands: DocumentCommand[] = [
      {
        type: "updateNode",
        canvasId,
        nodeId,
        patch: {
          data: {
            ...(node.data as Record<string, unknown>),
            resultSlots: report.slots.length > 0 ? report.slots : before,
          } as NodeData,
        },
      },
    ];
    useProjectStore
      .getState()
      .adoptAgentCommands(
        commands,
        report.revision,
        report.updatedAt,
        newId(),
        i18n.t("editor:segment.history"),
      );
    const made = new Set(report.entries.map((entry) => entry.id));
    const filed = report.slots.filter(
      (slot) => slot.assetId !== undefined && made.has(slot.assetId),
    );
    useAppStore.getState().pushToast("success", i18n.t("editor:segment.filed"));
    return { ok: true, slots: filed, entries: report.entries };
  } catch (error) {
    return refused(error);
  } finally {
    release?.();
  }
}

/**
 * Puts the words a repaint is asked with onto the card's own ask.
 *
 * The route takes no prompt of its own: what the window becomes is the card's
 * own ask, so a repaint with different words is an ordinary edit of that card —
 * one step of the reader's own history, saved like any other, and undone like
 * any other. Nothing else about the ask is touched.
 */
export function setSegmentPrompt(
  canvasId: CanvasId,
  nodeId: NodeId,
  prompt: string,
): boolean {
  const moka = useProjectStore.getState().moka;
  const canvas = moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!canvas || !node) return false;
  const spec = (node.data as { generation?: GenerationSpec }).generation;
  if (spec === undefined || spec.prompt === prompt) return false;
  return (
    execute(i18n.t("editor:segment.promptHistory"), [
      {
        type: "updateNode",
        canvasId,
        nodeId,
        patch: {
          data: {
            ...(node.data as Record<string, unknown>),
            generation: { ...spec, prompt },
          } as NodeData,
        },
      },
    ]) !== null
  );
}
