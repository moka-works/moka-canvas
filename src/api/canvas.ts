import type {
  CanvasId,
  NodeId,
  ResourceEntry,
  ResultSlot,
} from "../shared/domain";
import { http } from "./client";
import type { SaveResult } from "./projects";
import type { PictureTool, PictureToolParams } from "./tools";

/**
 * What a deterministic tool made of one card's own picture.
 *
 * The server works the pixels and files what came out on the card it was asked
 * about: no node is added, the card's own picture and story take are left
 * alone, and what is new is one candidate per piece. `slots` is the card's
 * result list as the server now holds it — the candidates it just filed are
 * the ones this window had not seen — and `entries` are the files behind them,
 * which have to reach the local registry before the card can show them.
 */
export interface LocalResultReport extends SaveResult {
  slots: ResultSlot[];
  entries: ResourceEntry[];
}

export const canvasApi = {
  /**
   * Runs one deterministic picture tool on the card's current picture, on the
   * server, and files every piece it makes as a candidate on that same card.
   *
   * A refusal — no picture on the card, a tool this build does not know, a
   * picture past what the tool works on, a division that leaves a margin — is
   * answered with the server's own reason and changes nothing.
   */
  localResult<Tool extends PictureTool>(
    canvasId: CanvasId,
    nodeId: NodeId,
    tool: Tool,
    params: PictureToolParams[Tool],
    signal?: AbortSignal,
  ): Promise<LocalResultReport> {
    return http.request<LocalResultReport>(
      "/api/v1/projects/current/canvas/local_result",
      {
        method: "POST",
        body: { canvasId, nodeId, tool, params },
        signal,
      },
    );
  },
};
