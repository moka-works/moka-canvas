import { create } from "zustand";
import type { StoryProjectionPreview } from "../interactions/storyProjection";

export type StoryProductionStage =
  "script" | "assets" | "storyboard" | "pictures" | "sound" | "film";

export interface StoryProductionView {
  preview: StoryProjectionPreview | null;
  error: string | null;
  busy: boolean;
  stage: StoryProductionStage | null;
  missingOnly: boolean;
  staleOnly: boolean;
  actId: string | null;
}

interface TrackedStoryJob {
  canvasId: string;
  storyId: string;
  signature: string;
}

interface StoryProductionState {
  views: Record<string, StoryProductionView>;
  trackedJobs: Record<string, TrackedStoryJob>;
  extractions: Record<string, TrackedStoryJob>;
  updateView: (canvasId: string, patch: Partial<StoryProductionView>) => void;
  clearPreview: (canvasId: string) => void;
  resetView: (canvasId: string) => void;
  trackJobs: (
    canvasId: string,
    storyId: string,
    jobIds: string[],
    signature: string,
  ) => void;
  untrackJob: (jobId: string) => void;
  trackExtraction: (
    canvasId: string,
    storyId: string,
    signature: string,
  ) => void;
  untrackExtraction: (storyId: string) => void;
  resetTracking: () => void;
}

export function emptyStoryProductionView(): StoryProductionView {
  return {
    preview: null,
    error: null,
    busy: false,
    stage: null,
    missingOnly: false,
    staleOnly: false,
    actId: null,
  };
}

/** UI and in-flight work are per canvas; none of this is story document state. */
export const useStoryProductionStore = create<StoryProductionState>()(
  (set) => ({
    views: {},
    trackedJobs: {},
    extractions: {},

    updateView(canvasId, patch) {
      set((state) => ({
        views: {
          ...state.views,
          [canvasId]: {
            ...(state.views[canvasId] ?? emptyStoryProductionView()),
            ...patch,
          },
        },
      }));
    },

    clearPreview(canvasId) {
      set((state) => {
        const held = state.views[canvasId];
        if (held === undefined) return state;
        return {
          views: {
            ...state.views,
            [canvasId]: { ...held, preview: null, error: null },
          },
        };
      });
    },

    resetView(canvasId) {
      set((state) => {
        if (state.views[canvasId] === undefined) return state;
        const views = { ...state.views };
        delete views[canvasId];
        return { views };
      });
    },

    trackJobs(canvasId, storyId, jobIds, signature) {
      if (jobIds.length === 0) return;
      set((state) => {
        const trackedJobs = { ...state.trackedJobs };
        for (const jobId of jobIds) {
          trackedJobs[jobId] = { canvasId, storyId, signature };
        }
        return { trackedJobs };
      });
    },

    untrackJob(jobId) {
      set((state) => {
        if (state.trackedJobs[jobId] === undefined) return state;
        const trackedJobs = { ...state.trackedJobs };
        delete trackedJobs[jobId];
        return { trackedJobs };
      });
    },

    trackExtraction(canvasId, storyId, signature) {
      set((state) => ({
        extractions: {
          ...state.extractions,
          [storyId]: { canvasId, storyId, signature },
        },
      }));
    },

    untrackExtraction(storyId) {
      set((state) => {
        if (state.extractions[storyId] === undefined) return state;
        const extractions = { ...state.extractions };
        delete extractions[storyId];
        return { extractions };
      });
    },

    resetTracking() {
      set({ trackedJobs: {}, extractions: {} });
    },
  }),
);
