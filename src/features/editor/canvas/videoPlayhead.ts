import type { SyntheticEvent } from "react";
import { create } from "zustand";
import type { NodeId } from "../../../shared/domain";

/**
 * Where each video card's own preview stands, in milliseconds.
 *
 * A card's film is a `<video>` element over the card, and the element is the
 * only thing that knows what it is showing. The position is therefore reported
 * by whichever preview of that card was last moved — the face over the card or
 * the player in the column beside it — and read back when a frame is asked
 * for, so "the current frame" is always a picture the reader has actually put
 * on screen rather than a number somebody typed.
 *
 * A card nobody has played or scrubbed has no entry here at all, which is what
 * lets the capture refuse to guess: a preview that is not showing anything has
 * no current frame to take.
 */
interface PlayheadState {
  positions: Record<string, number>;
  report: (nodeId: NodeId, ms: number) => void;
  forget: (nodeId: NodeId) => void;
}

export const useVideoPlayheads = create<PlayheadState>()((set) => ({
  positions: {},
  // Nothing is written when nothing moved: a film playing under a card would
  // otherwise re-render everything watching this store many times a second.
  report: (nodeId, ms) =>
    set((state) =>
      state.positions[nodeId] === ms
        ? state
        : { positions: { ...state.positions, [nodeId]: ms } },
    ),
  forget: (nodeId) =>
    set((state) => {
      if (!(nodeId in state.positions)) return state;
      const positions = { ...state.positions };
      delete positions[nodeId];
      return { positions };
    }),
}));

/** Where this card's preview stands, or null when nothing has shown it yet. */
export function playheadOf(nodeId: NodeId): number | null {
  const held = useVideoPlayheads.getState().positions[nodeId];
  return held === undefined ? null : held;
}

/**
 * Takes a film's own clock, in seconds, as the whole milliseconds the server
 * is asked for. A reading the element cannot give — not a number, before it
 * started — is dropped rather than turned into a position nobody saw.
 */
export function reportPlayhead(nodeId: NodeId, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  useVideoPlayheads.getState().report(nodeId, Math.round(seconds * 1000));
}

/**
 * The three moments a film tells its card where it stands: once it has read
 * the file, whenever it is scrubbed to, and as it plays.
 */
export function playheadProps(nodeId: NodeId) {
  const note = (event: SyntheticEvent<HTMLVideoElement>) =>
    reportPlayhead(nodeId, event.currentTarget.currentTime);
  return {
    onLoadedMetadata: note,
    onSeeked: note,
    onTimeUpdate: note,
  };
}
