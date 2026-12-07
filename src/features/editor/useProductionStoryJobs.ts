import { useEffect } from "react";
import { useStoryJobStore } from "../story/stores/storyJobStore";

/**
 * Watches the active production canvas's story without mounting StoryPage.
 * Outline answers stay unread for the canvas diff; every other completed job
 * is collected by the same lifecycle the story room uses.
 */
export function useProductionStoryJobs(storyId: string | null): void {
  useEffect(() => {
    void useStoryJobStore.getState().load(storyId, { outline: "preview" });
    return () => useStoryJobStore.getState().stopWatching();
  }, [storyId]);
}
