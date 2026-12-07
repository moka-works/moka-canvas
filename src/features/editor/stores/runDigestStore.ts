import { useEffect } from "react";
import { create } from "zustand";
import {
  ApiError,
  errorText,
  runsApi,
  type CanvasRunDigest,
} from "../../../api";
import type { CanvasId, NodeId } from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { useModelStore } from "../../settings/modelStore";
import { useProjectStore } from "./projectStore";

interface DigestEntry extends CanvasRunDigest {
  /** What the answer was computed from, retained for diagnostics and tests. */
  receivedAt: number;
}

interface RunDigestState {
  entries: Record<CanvasId, DigestEntry>;
  loading: Record<CanvasId, boolean>;
  errors: Record<CanvasId, string | null>;
  load: (canvasId: CanvasId) => Promise<boolean>;
  invalidate: (canvasId: CanvasId) => void;
  reset: () => void;
}

const requests = new Map<CanvasId, number>();
const controllers = new Map<CanvasId, AbortController>();

/**
 * Why a read failed, in full: the sentence, the server's own words and the
 * details it answered with. A card that cannot say whether it is stale owes
 * the reader the reason rather than a title.
 */
function fullFailure(error: unknown): string {
  const said = errorText(error);
  const original = error instanceof ApiError ? error.rawMessage : undefined;
  const details =
    error instanceof ApiError && error.details !== undefined
      ? JSON.stringify(error.details, null, 2)
      : undefined;
  return [said.message, original, details]
    .filter(
      (part, index, all): part is string =>
        part !== undefined && part !== "" && all.indexOf(part) === index,
    )
    .join("\n");
}

function revisionsMatch(answer: CanvasRunDigest): boolean {
  const project = useProjectStore.getState();
  const models = useModelStore.getState().view;
  return (
    project.moka?.metadata.revision === answer.documentRevision &&
    models?.revision === answer.modelsRevision &&
    project.moka.canvas.some((canvas) => canvas.id === answer.canvasId)
  );
}

export const useRunDigestStore = create<RunDigestState>()((set) => ({
  entries: {},
  loading: {},
  errors: {},

  async load(canvasId) {
    // The server reads the stored project. Flush first so a just-typed prompt
    // and the digest it produces can never describe different documents.
    await useProjectStore.getState().flush();
    const project = useProjectStore.getState();
    if (!project.moka?.canvas.some((canvas) => canvas.id === canvasId)) {
      return false;
    }
    // Work still waiting cannot be in the answer, so an answer for a document
    // that has not landed yet would describe something the reader cannot see.
    if (project.pending.length > 0) return false;
    if (useModelStore.getState().view === null) {
      await useModelStore.getState().load();
    }
    const documentRevision = project.moka.metadata.revision;
    const modelsRevision = useModelStore.getState().view?.revision;
    if (modelsRevision === undefined) return false;

    const serial = (requests.get(canvasId) ?? 0) + 1;
    requests.set(canvasId, serial);
    controllers.get(canvasId)?.abort();
    const controller = new AbortController();
    controllers.set(canvasId, controller);
    set((state) => ({
      loading: { ...state.loading, [canvasId]: true },
      errors: { ...state.errors, [canvasId]: null },
    }));

    try {
      const answer = await runsApi.digest(canvasId, controller.signal);
      if (requests.get(canvasId) !== serial) return false;
      // Do not put an older answer down even when it arrives after the newer
      // one. Revisions, not response timing or array order, decide freshness.
      if (
        answer.canvasId !== canvasId ||
        answer.documentRevision !== documentRevision ||
        answer.modelsRevision !== modelsRevision ||
        !revisionsMatch(answer)
      ) {
        return false;
      }
      set((state) => ({
        entries: {
          ...state.entries,
          [canvasId]: { ...answer, receivedAt: Date.now() },
        },
        loading: { ...state.loading, [canvasId]: false },
        errors: { ...state.errors, [canvasId]: null },
      }));
      return true;
    } catch (error) {
      if (requests.get(canvasId) !== serial || controller.signal.aborted) {
        return false;
      }
      set((state) => ({
        entries: Object.fromEntries(
          Object.entries(state.entries).filter(([id]) => id !== canvasId),
        ),
        loading: { ...state.loading, [canvasId]: false },
        errors: { ...state.errors, [canvasId]: fullFailure(error) },
      }));
      return false;
    } finally {
      if (requests.get(canvasId) === serial) {
        controllers.delete(canvasId);
        set((state) => ({
          loading: { ...state.loading, [canvasId]: false },
        }));
      }
    }
  },

  invalidate(canvasId) {
    requests.set(canvasId, (requests.get(canvasId) ?? 0) + 1);
    controllers.get(canvasId)?.abort();
    controllers.delete(canvasId);
    set((state) => ({
      entries: Object.fromEntries(
        Object.entries(state.entries).filter(([id]) => id !== canvasId),
      ),
      loading: { ...state.loading, [canvasId]: false },
    }));
  },

  reset() {
    for (const controller of controllers.values()) controller.abort();
    requests.clear();
    controllers.clear();
    set({ entries: {}, loading: {}, errors: {} });
  },
}));

/** A digest is readable only while both of its revisions are still current. */
export function currentRunDigest(
  canvasId: CanvasId,
  nodeId: NodeId,
): string | undefined {
  return currentRunDigests(canvasId)?.[nodeId];
}

/**
 * The whole revision-matched answer for one canvas, for readers that walk every
 * card at once. Undefined means no answer describes the document on screen, and
 * a card then says nothing about freshness rather than guessing.
 */
export function currentRunDigests(
  canvasId: CanvasId,
): Record<NodeId, string> | undefined {
  const held = useRunDigestStore.getState().entries[canvasId];
  if (held === undefined || !revisionsMatch(held)) return undefined;
  return held.digests;
}

/**
 * True when a current answer exists for the canvas but says nothing about this
 * card: the server could not prepare that card's request. Such a card has no
 * input to compare its result against, and reading as fresh is the one thing it
 * must not do, so the reader is told rather than left with a quiet card.
 */
export function digestUnanswered(canvasId: CanvasId, nodeId: NodeId): boolean {
  const held = currentRunDigests(canvasId);
  return held !== undefined && held[nodeId] === undefined;
}

/** The same reading, redrawn whenever this canvas's answer changes. */
export function useDigestUnanswered(
  canvasId: CanvasId,
  nodeId: NodeId,
): boolean {
  useRunDigestStore((state) => state.entries[canvasId]);
  return digestUnanswered(canvasId, nodeId);
}

export function useCurrentRunDigest(
  canvasId: CanvasId,
  nodeId: NodeId,
): string | undefined {
  const documentRevision = useProjectStore(
    (state) => state.moka?.metadata.revision,
  );
  const modelsRevision = useModelStore((state) => state.view?.revision);
  return useRunDigestStore((state) => {
    const held = state.entries[canvasId];
    return held?.documentRevision === documentRevision &&
      held.modelsRevision === modelsRevision
      ? held.digests[nodeId]
      : undefined;
  });
}

/**
 * Keeps one canvas's digests attached to the edits and model settings on screen.
 * A pending edit invalidates immediately; the following saved revision reloads.
 */
export function useRunDigestLoader(canvasId: CanvasId | null): void {
  const documentRevision = useProjectStore(
    (state) => state.moka?.metadata.revision,
  );
  const pending = useProjectStore((state) => state.pending.length);
  const modelsRevision = useModelStore((state) => state.view?.revision);

  useEffect(() => {
    if (canvasId === null || documentRevision === undefined) return;
    if (pending > 0 || modelsRevision === undefined) {
      useRunDigestStore.getState().invalidate(canvasId);
      return;
    }
    void useRunDigestStore.getState().load(canvasId);
  }, [canvasId, documentRevision, modelsRevision, pending]);
}

export function runDigestError(canvasId: CanvasId): string {
  return (
    useRunDigestStore.getState().errors[canvasId] ??
    i18n.t("editor:freshness.digestUnavailable")
  );
}
