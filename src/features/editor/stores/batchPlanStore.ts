import { create } from "zustand";
import type {
  BatchMode,
  BatchScope,
  CanvasBatchPlan,
} from "../../../api/batch";
import type { CanvasId } from "../../../shared/domain";
import { planCanvasBatch } from "../interactions/batchPlan";

/** What the open dialog is planning: one board, one scope, one mode. */
export interface BatchPlanAsk {
  canvasId: CanvasId;
  scope: BatchScope;
  mode: BatchMode;
}

interface BatchPlanState {
  /** The batch the dialog is about, or null while no dialog is open. */
  ask: BatchPlanAsk | null;
  /** What the server answered with; null until it has, or after a failure. */
  plan: CanvasBatchPlan | null;
  /** Whether an answer is on its way. */
  busy: boolean;
  /**
   * Opens the dialog on a batch and asks for its plan. Any entry point may
   * call it: the dialog belongs to the page, not to the entry that opened it.
   */
  open: (ask: BatchPlanAsk) => void;
  /** Asks for the open batch again, because what it described has moved. */
  replan: () => void;
  close: () => void;
}

/**
 * Which ask the answer in hand belongs to. A second ask replaces the first,
 * and the first one's answer — arriving late — must not be shown over it.
 */
let ticket = 0;
let inFlight: AbortController | null = null;

function stopInFlight(): void {
  inFlight?.abort();
  inFlight = null;
}

export const useBatchPlanStore = create<BatchPlanState>()((set, get) => {
  const plan = async (ask: BatchPlanAsk): Promise<void> => {
    stopInFlight();
    const controller = new AbortController();
    inFlight = controller;
    const mine = ++ticket;
    const answer = await planCanvasBatch(
      ask.canvasId,
      ask.scope,
      ask.mode,
      controller.signal,
    );
    if (mine !== ticket) return;
    inFlight = null;
    if (answer === null) {
      // The reason has been said on a toast; there is nothing here to confirm.
      set({ ask: null, plan: null, busy: false });
      return;
    }
    set({ plan: answer, busy: false });
  };

  return {
    ask: null,
    plan: null,
    busy: false,

    open(ask) {
      set({ ask, plan: null, busy: true });
      void plan(ask);
    },

    replan() {
      const ask = get().ask;
      if (ask === null) return;
      set({ plan: null, busy: true });
      void plan(ask);
    },

    close() {
      stopInFlight();
      ticket += 1;
      set({ ask: null, plan: null, busy: false });
    },
  };
});
