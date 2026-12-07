import { useEffect } from "react";
import { useStoryJobStore } from "../story/stores/storyJobStore";

/**
 * Watches the active production canvas's story without mounting StoryPage.
 * Outline, act-plan and storyboard answers stay unread for canvas diffs; every
 * other completed job is collected by the same lifecycle the story room uses.
 */
export function useProductionStoryJobs(storyId: string | null): void {
  useEffect(() => {
    void useStoryJobStore
      .getState()
      .load(storyId, { outline: "preview", board: "preview" });
    return () => useStoryJobStore.getState().stopWatching();
  }, [storyId]);
}
