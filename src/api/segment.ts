import type {
  AssetId,
  CanvasId,
  NodeId,
  ResourceEntry,
  ResultSlot,
} from "../shared/domain";
import { http } from "./client";
import type { SaveResult } from "./projects";

/** The one route both halves of a segment repaint are asked on. */
const ROUTE = "/api/v1/projects/current/canvas/segment_repaint";

/**
 * Which of the two ways a window of a film is repainted.
 *
 * `native` hands the model the film and the window and takes the film back;
 * `cutAndRepaint` cuts the window out, repaints that clip, and splices it back
 * between the parts of the film that were never touched.
 */
export type SegmentPath = "native" | "cutAndRepaint";

/** What a repaint is asked for, as the route takes it. */
export interface SegmentRepaintAsk {
  canvasId: CanvasId;
  nodeId: NodeId;
  /** Where the window opens, in milliseconds from the start of the film. */
  inMs: number;
  /** Where the window closes; always inside the film and after `inMs`. */
  outMs: number;
  /** The model to ask, when the reader named one rather than the card's own. */
  model?: string;
  /** Whether the film's own sound stays under the repainted window. */
  keepOriginalAudio?: boolean;
  /**
   * The one way a repaint whose length came back wrong may still be spliced:
   * stretch it to the window it was asked for. Never sent unless the reader
   * chose it after being shown both lengths.
   */
  retime?: "keepOriginal";
}

/**
 * What the server answers before anything is spent.
 *
 * Everything a reader needs to decide: which path will run, the film it will
 * work on, the window inside it, the model that will be asked, whether the
 * film's own sound stays, how long the film that comes back will be, and every
 * warning the server has to give about it.
 */
export interface SegmentPreflight {
  path: SegmentPath;
  sourceAssetId: AssetId;
  /** The whole film's length, which the window is a part of. */
  durationMs: number;
  inMs: number;
  outMs: number;
  model: string;
  keepsOriginalAudio: boolean;
  /** How long the complete new film — head, repainted window, tail — will be. */
  expectedOutputMs: number;
  warnings: string[];
}

/**
 * What the server files when the work is done.
 *
 * `slots` is the card's result list as the server now holds it — the one new
 * candidate is the complete film — and `entries` are the files behind them,
 * which have to reach the local registry before the card can show them. The
 * card's own picture is not among the changes: the new film is a candidate and
 * becomes the story's take only through the guarded adoption.
 */
export interface SegmentRepaintReport extends SaveResult {
  slots: ResultSlot[];
  entries: ResourceEntry[];
}

export const segmentApi = {
  /**
   * Asks what repainting this window would do, without spending anything.
   *
   * The same route as the work itself, told apart by `dryRun` alone: what the
   * preflight describes is what a confirm would run, since both read the same
   * stored card.
   */
  preflight(
    ask: SegmentRepaintAsk,
    signal?: AbortSignal,
  ): Promise<SegmentPreflight> {
    return http.request<SegmentPreflight>(ROUTE, {
      method: "POST",
      body: { dryRun: true, ...ask },
      signal,
    });
  },

  /**
   * Repaints the window and files the complete new film as a candidate on the
   * card it was asked about.
   *
   * A refusal — no film on the card, a window outside it, a model that declares
   * no way to repaint one, no renderer to cut and splice with, a repaint that
   * came back a different length — is answered with the server's own reason and
   * files nothing.
   */
  repaint(
    ask: SegmentRepaintAsk,
    signal?: AbortSignal,
  ): Promise<SegmentRepaintReport> {
    return http.request<SegmentRepaintReport>(ROUTE, {
      method: "POST",
      body: ask,
      signal,
    });
  },
};
