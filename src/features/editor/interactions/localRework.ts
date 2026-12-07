import { canvasApi } from "../../../api/canvas";
import type { PictureTool, PictureToolParams } from "../../../api/tools";
import {
  findNode,
  newId,
  type CanvasId,
  type DocumentCommand,
  type NodeData,
  type NodeId,
  type ResourceEntry,
  type ResultSlot,
  type WorkflowNode,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useAppStore } from "../stores/appStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { TOOL_LABELS } from "../stores/toolPrefs";
import { failureDetail } from "./runFreshness";

/** How a local result ended, for a caller that has to say what happened. */
export type LocalResultOutcome =
  | {
      ok: true;
      /** The candidates the server filed, in the order it filed them. */
      slots: ResultSlot[];
      /** The files behind them, which the registry now knows. */
      entries: ResourceEntry[];
    }
  | {
      ok: false;
      /** The whole of what the server said, with the values it answered with. */
      reason: string;
    };

/** The results a card holds, in the order the card lists them. */
function resultSlotsOf(node: WorkflowNode): ResultSlot[] {
  return (node.data as { resultSlots?: ResultSlot[] }).resultSlots ?? [];
}

/** The candidates on this card that a deterministic tool made. */
export function localCandidates(node: WorkflowNode): ResultSlot[] {
  return resultSlotsOf(node).filter((slot) => slot.source?.kind === "local");
}

/**
 * Merges what the server says the card now holds into what this window holds.
 *
 * The server answers with the whole list the card carries once the new
 * candidates have joined it, numbered as the document numbers it, so the list
 * is taken as it stands rather than appended to a copy of what this window
 * had — a card that had to let an old result go to make room comes back with
 * the ids that go with the list it now has.
 */
function mergeSlots(held: ResultSlot[], answered: ResultSlot[]): ResultSlot[] {
  return answered.length > 0 ? answered : held;
}

/**
 * Works a card's own picture with a deterministic tool and files every piece
 * it makes as a candidate on that same card.
 *
 * The picture the card shows stays exactly as it was and no node is added: what
 * the tool makes joins the card's own results, which is where a candidate
 * belongs when the question was asked of that card. Nothing is spent and no
 * model is asked, so there is no run to wait on.
 *
 * The filing is the server's, so it is folded in as one step of the reader's
 * own history rather than sent a second time — and taking that step back is
 * what takes the candidates off the card again. A refusal writes nothing at
 * all: the card is left as it was and the server's whole reason is handed back
 * for the caller to say where the reader is looking.
 */
export async function fileLocalResult<Tool extends PictureTool>(
  canvasId: CanvasId,
  nodeId: NodeId,
  tool: Tool,
  params: PictureToolParams[Tool],
): Promise<LocalResultOutcome> {
  const project = useProjectStore.getState();
  const canvas = project.moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!canvas || !node) {
    return { ok: false, reason: i18n.t("editor:rework.cardGone") };
  }

  let release: (() => void) | undefined;
  try {
    // What the reader has typed goes out first: the tool works on the stored
    // card, so an edit left waiting would be judged as though it were never made.
    release = await project.holdWrites();
    if (useProjectStore.getState().pending.length > 0) {
      const trouble = saveTrouble();
      throw new Error(
        [trouble.message, trouble.detail].filter(Boolean).join("\n"),
      );
    }
    const report = await canvasApi.localResult(canvasId, nodeId, tool, params);
    const before = resultSlotsOf(node);
    // The files come first: a candidate that names a picture the registry has
    // not heard of is a candidate nothing here can show.
    for (const entry of report.entries) {
      useProjectStore.getState().integrateAssetEntry(entry, report);
    }
    const commands: DocumentCommand[] = [
      {
        type: "updateNode",
        canvasId,
        nodeId,
        patch: {
          data: {
            ...(node.data as Record<string, unknown>),
            resultSlots: mergeSlots(before, report.slots),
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
        i18n.t("editor:rework.history", { tool: i18n.t(TOOL_LABELS[tool]) }),
      );
    const made = new Set(report.entries.map((entry) => entry.id));
    const filed = report.slots.filter(
      (slot) => slot.assetId !== undefined && made.has(slot.assetId),
    );
    useAppStore
      .getState()
      .pushToast(
        "success",
        i18n.t("editor:rework.filed", { count: filed.length }),
      );
    return { ok: true, slots: filed, entries: report.entries };
  } catch (error) {
    return { ok: false, reason: failureDetail(error) };
  } finally {
    release?.();
  }
}

/** The grids a picture card may be asked to compose, in the order offered. */
export const GRID_CHOICES: readonly { rows: number; cols: number }[] = [
  { rows: 2, cols: 2 },
  { rows: 3, cols: 3 },
];

/** The one sentence a grid asks for, which is the whole of what it adds. */
export function gridConstraint(rows: number, cols: number): string {
  return i18n.t("editor:rework.gridConstraint", { rows, cols });
}

/**
 * The prompt with this grid's constraint on it, and nothing else changed.
 *
 * Deterministic on purpose: the same words and the same grid always make the
 * same prompt, so a second press asks the model exactly what the first one
 * did. A constraint left by another grid is taken off first, so changing the
 * grid changes one sentence rather than piling a second one on.
 */
export function withGridConstraint(
  prompt: string,
  rows: number,
  cols: number,
): string {
  const without = GRID_CHOICES.reduce(
    (held, grid) => held.split(gridConstraint(grid.rows, grid.cols)).join(""),
    prompt,
  );
  const words = without.trimEnd();
  const sentence = gridConstraint(rows, cols);
  return words === "" ? sentence : `${words}\n${sentence}`;
}
