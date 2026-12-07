import type { AssetId, ResourceEntry } from "../shared/domain";
import { http } from "./client";
import type { SaveResult } from "./projects";

/**
 * Where in a film a picture is taken from.
 *
 * A position is either one of the film's two ends or the preview's own
 * playhead in milliseconds — never a number a reader types. What stands on the
 * card is what gets taken, and a position the film does not hold is refused by
 * the server with its own reason rather than quietly moved here.
 */
export type FramePosition = "first" | "last" | { ms: number };

/**
 * What the server filed when it took a frame out of a film.
 *
 * `entry` is an ordinary picture of this project — the same kind of file an
 * import makes, with provenance naming the film and the position it came from
 * and no run behind it, since nothing was asked of a model. The revision and
 * timestamp are where the document now stands after the file joined it.
 */
export interface FrameCaptureReport extends SaveResult {
  entry: ResourceEntry;
}

export const framesApi = {
  /**
   * Takes one picture out of a film the project holds and files it as a
   * picture of its own.
   *
   * A refusal — the file is not a video, its length is not known, the position
   * is not inside it, there is no ffmpeg to decode with, or the decode failed —
   * is answered with the server's own reason and files nothing.
   */
  capture(
    assetId: AssetId,
    at: FramePosition,
    signal?: AbortSignal,
  ): Promise<FrameCaptureReport> {
    return http.request<FrameCaptureReport>(
      `/api/v1/projects/current/assets/${encodeURIComponent(assetId)}/capture`,
      {
        method: "POST",
        body: { at },
        signal,
      },
    );
  },
};
