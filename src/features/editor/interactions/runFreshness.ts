import { ApiError, errorText, isApiError } from "../../../api";
import type { CanvasId, NodeId, RunId } from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useEditorStore } from "../stores/editorStore";
import { saveTrouble, useProjectStore } from "../stores/projectStore";
import { currentRunDigest, useRunDigestStore } from "../stores/runDigestStore";
import { useRunStore } from "../stores/runStore";

/**
 * What a failure actually said, never only its headline.
 *
 * An API problem carries the server's own words and, where it has them, the
 * details it answered with — the run id of a task already in progress, for
 * one — and a reader deciding what to do next needs those as much as the title.
 */
export function failureDetail(error: unknown): string {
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

function saveFailure(): Error {
  const trouble = saveTrouble();
  return new Error(
    [trouble.message, trouble.detail].filter(Boolean).join("\n"),
  );
}

/** Opens the existing task rather than starting a duplicate paid request. */
export function viewCurrentNodeTask(runId: RunId): void {
  useRunStore.getState().select(runId);
  useEditorStore.getState().setSidePanelTab("history");
}

/** Starts only from an explicit user action, after the current edits are saved. */
export async function rerunNode(
  canvasId: CanvasId,
  nodeId: NodeId,
): Promise<boolean> {
  try {
    await useProjectStore.getState().flush();
    const record = await useRunStore.getState().start(canvasId, [nodeId]);
    viewCurrentNodeTask(record.id);
    return true;
  } catch (error) {
    if (isApiError(error, "NODE_RUN_IN_PROGRESS")) {
      const currentRunId = error.details?.currentRunId;
      if (typeof currentRunId === "string") viewCurrentNodeTask(currentRunId);
      useAppStore
        .getState()
        .pushToast(
          "info",
          i18n.t("editor:freshness.alreadyRunning"),
          undefined,
          failureDetail(error),
        );
      return false;
    }
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:freshness.rerunFailed"),
        undefined,
        failureDetail(error),
      );
    return false;
  }
}

/**
 * Dismisses exactly the digest on screen through its dedicated command.
 *
 * The digest comes from the server's answer for this document revision, so a
 * later input produces another digest and the old dismissal cannot hide it.
 * Nothing is run and no result is touched: hiding a warning is not a rerun,
 * and the planner still reads the result as stale.
 */
export async function dismissNodeStale(
  canvasId: CanvasId,
  nodeId: NodeId,
): Promise<boolean> {
  try {
    // The digest describes the stored document, so the document has to be the
    // stored one before it is asked for.
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) throw saveFailure();
    let currentDigest = currentRunDigest(canvasId, nodeId);
    if (currentDigest === undefined) {
      await useRunDigestStore.getState().load(canvasId);
      currentDigest = currentRunDigest(canvasId, nodeId);
    }
    if (currentDigest === undefined) {
      const held = useRunDigestStore.getState().errors[canvasId];
      throw new Error(
        held === undefined || held === null
          ? i18n.t("editor:freshness.digestUnavailable")
          : [i18n.t("editor:freshness.digestUnavailable"), held].join("\n"),
      );
    }
    const applied = execute(i18n.t("editor:history.dismissStale"), [
      {
        type: "dismissNodeStale",
        canvasId,
        nodeId,
        currentDigest,
      },
    ]);
    // `execute` already said why the document refused the change.
    if (applied === null) return false;
    await useProjectStore.getState().flush();
    if (useProjectStore.getState().pending.length > 0) throw saveFailure();
    return true;
  } catch (error) {
    useAppStore
      .getState()
      .pushToast(
        "error",
        i18n.t("editor:freshness.dismissFailed"),
        undefined,
        failureDetail(error),
      );
    return false;
  }
}
