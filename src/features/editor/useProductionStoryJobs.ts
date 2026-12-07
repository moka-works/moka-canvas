import { useEffect, useRef } from "react";
import { useStoryJobs, useStoryJobStore } from "../story/stores/storyJobStore";
import {
  activateStoryProjection,
  deactivateStoryProjection,
  hasTrackedStoryWork,
  observeStoryProjection,
  requestStoryProjection,
} from "./interactions/storyProjection";
import { useProjectStore } from "./stores/projectStore";
import { useStoryProductionStore } from "./stores/storyProductionStore";

function settled(status: string): boolean {
  return status !== "queued" && status !== "running";
}

/**
 * Watches only the active production canvas. Canvas-originated jobs request one
 * serial apply after their answers are saved; every other story change is diffed
 * for review and never applied merely because this hook noticed it.
 */
export function useProductionStoryJobs(
  canvasId: string | null,
  storyId: string | null,
): void {
  const story = useProjectStore((state) =>
    storyId === null
      ? undefined
      : state.moka?.stories?.find((held) => held.id === storyId),
  );
  const jobs = useStoryJobs(storyId);
  const elementRun = useStoryJobStore((state) => state.elementRun);
  const applying = useStoryJobStore((state) => state.applying);
  const trackedJobs = useStoryProductionStore((state) => state.trackedJobs);
  const extractions = useStoryProductionStore((state) => state.extractions);
  const previousSignature = useRef<string | null>(null);

  useEffect(() => {
    void useStoryJobStore
      .getState()
      .load(storyId, { outline: "preview", board: "preview" });
    return () => useStoryJobStore.getState().stopWatching();
  }, [storyId]);

  useEffect(() => {
    if (canvasId === null || storyId === null) return;
    activateStoryProjection(canvasId);
    previousSignature.current = null;
    return () => {
      deactivateStoryProjection(canvasId);
      // Once this canvas is no longer current, a late answer is external work.
      // It may produce a preview on the next open, but never a background apply.
      const store = useStoryProductionStore.getState();
      for (const [jobId, held] of Object.entries(store.trackedJobs)) {
        if (held.canvasId === canvasId) store.untrackJob(jobId);
      }
      const extraction = store.extractions[storyId];
      if (extraction?.canvasId === canvasId) {
        store.untrackExtraction(storyId);
      }
    };
  }, [canvasId, storyId]);

  useEffect(() => {
    if (canvasId === null || storyId === null || story === undefined) return;
    const signature = JSON.stringify(story);
    if (previousSignature.current === signature) return;
    const first = previousSignature.current === null;
    previousSignature.current = signature;
    if (first) {
      // Reopening a project is deliberately preview-only, including an empty
      // script-only canvas. The first local confirmation will request an apply.
      void requestStoryProjection(canvasId, storyId, "preview");
      return;
    }
    if (hasTrackedStoryWork(storyId)) return;
    observeStoryProjection(canvasId, storyId, signature);
  }, [canvasId, story, storyId]);

  useEffect(() => {
    if (canvasId === null || storyId === null) return;
    const owned = Object.entries(trackedJobs).filter(
      ([, held]) => held.canvasId === canvasId && held.storyId === storyId,
    );
    if (owned.length === 0) return;
    const complete = owned.every(([jobId]) => {
      const record = jobs.find((held) => held.id === jobId);
      return (
        record !== undefined &&
        settled(record.status) &&
        record.readAt !== undefined &&
        !applying.includes(jobId)
      );
    });
    if (!complete) return;
    const store = useStoryProductionStore.getState();
    for (const [jobId] of owned) store.untrackJob(jobId);
    void requestStoryProjection(canvasId, storyId);
  }, [applying, canvasId, jobs, storyId, trackedJobs]);

  useEffect(() => {
    if (canvasId === null || storyId === null) return;
    const extraction = extractions[storyId];
    if (
      extraction === undefined ||
      extraction.canvasId !== canvasId ||
      elementRun !== null
    ) {
      return;
    }
    useStoryProductionStore.getState().untrackExtraction(storyId);
    const signature = story === undefined ? "" : JSON.stringify(story);
    if (signature !== extraction.signature) {
      void requestStoryProjection(canvasId, storyId);
    }
  }, [canvasId, elementRun, extractions, story, storyId]);
}
