import { assetsApi } from "../../../api";
import { STORY_SOURCE_TEXT_MAX } from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute } from "../../editor/commands/execute";
import { useAppStore } from "../../editor/stores/appStore";
import { saveTrouble, useProjectStore } from "../../editor/stores/projectStore";
import { readTextAsset } from "../readText";

const ACCEPTED_TEXT = /\.(txt|md|markdown)$/i;
export const STORY_SOURCE_BYTES_MAX = 8 * 1024 * 1024;

function toast(kind: "info" | "error", message: string): void {
  useAppStore.getState().pushToast(kind, message);
}

function linkSource(storyId: string, assetId: string, name: string): void {
  execute(i18n.t("story:history.brief"), [
    {
      type: "updateStoryBrief",
      storyId,
      patch: { sourceAssetId: assetId, sourceName: name },
    },
  ]);
}

/**
 * Files one manuscript and links it only after its text passes the same limits
 * in both the story room and the canvas. Pending edits save before the upload
 * changes the server revision; no intermediate save button is involved.
 */
export async function importStorySource(
  storyId: string,
  file: File,
): Promise<{ id: string; name: string; text: string } | null> {
  if (!ACCEPTED_TEXT.test(file.name)) {
    toast("error", i18n.t("story:idea.badType"));
    return null;
  }
  if (file.size > STORY_SOURCE_BYTES_MAX) {
    toast("error", i18n.t("story:idea.tooBig"));
    return null;
  }
  try {
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) {
      const blocked = saveTrouble();
      useAppStore
        .getState()
        .pushToast("error", blocked.message, undefined, blocked.detail);
      return null;
    }
    const filed = await assetsApi.upload(file, { categoryHint: "texts" });
    useProjectStore.getState().integrateAssetEntry(filed.entry, {
      revision: filed.revision,
      updatedAt: filed.updatedAt,
    });
    const text = await readTextAsset(filed.entry.id);
    if (text.length > STORY_SOURCE_TEXT_MAX) {
      toast("error", i18n.t("story:idea.tooLong"));
      return null;
    }
    linkSource(storyId, filed.entry.id, filed.entry.name);
    return { id: filed.entry.id, name: filed.entry.name, text };
  } catch (problem) {
    toast(
      "error",
      problem instanceof Error ? problem.message : String(problem),
    );
    return null;
  }
}
