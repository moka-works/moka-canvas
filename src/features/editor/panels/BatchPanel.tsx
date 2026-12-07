import { useTranslation } from "react-i18next";
import { useUnarchived } from "../archive";
import {
  cancelBatchItem,
  cancelBatchQueued,
  clearBatch,
  retryBatchItem,
} from "../interactions/batchCoordinator";
import { viewCurrentNodeTask } from "../interactions/runFreshness";
import { guardedAdopt } from "../interactions/storyAdoption";
import {
  BATCH_STATUS_LABEL,
  useBatchActive,
  useBatchStore,
  type BatchItemStatus,
} from "../stores/batchStore";
import { useProjectStore } from "../stores/projectStore";

/** How each status reads as a chip; the words are the catalogue's own. */
const CHIP: Record<BatchItemStatus, string> = {
  queued: "run-chip-queued",
  running: "run-chip-running",
  done: "run-chip-succeeded",
  failed: "run-chip-failed",
  blocked: "run-chip-failed",
  cancelled: "run-chip-cancelled",
  interrupted: "run-chip-cancelled",
};

/**
 * What one confirmed batch is doing, node by node.
 *
 * A record of decisions rather than a second executor: every node here is run
 * by the ordinary runner, and this only says what was asked, what is waiting,
 * and how each one ended — with the server's whole reason kept under a failure
 * rather than a headline, and the one press that asks a node again from the
 * input it has now.
 */
export function BatchPanel() {
  const { t } = useTranslation();
  const planId = useBatchStore((state) => state.planId);
  const canvasId = useBatchStore((state) => state.canvasId);
  const order = useBatchStore((state) => state.order);
  const items = useBatchStore((state) => state.items);
  const titles = useBatchStore((state) => state.titles);
  const active = useBatchActive();
  const moka = useProjectStore((state) => state.moka);
  // The canvas this batch was confirmed for, rather than whichever one is
  // open: a batch keeps its record while the reader looks elsewhere.
  const canvas = moka?.canvas.find((held) => held.id === canvasId) ?? null;
  const unarchived = useUnarchived(canvas);

  if (planId === null || order.length === 0) {
    return (
      <aside
        aria-label={t("editor:batchRun.title")}
        className="editor-inspector"
        data-testid="batch-panel"
      >
        <h2>{t("editor:batchRun.title")}</h2>
        <p className="inspector-empty">{t("editor:batchRun.empty")}</p>
      </aside>
    );
  }

  const count = (status: BatchItemStatus) =>
    order.filter((nodeId) => items[nodeId]?.status === status).length;
  const queued = order.some((nodeId) => items[nodeId]?.status === "queued");
  // A node this batch drove whose answer the story is not using. Read from the
  // document and the run records rather than from the batch's own record, so
  // an archive that failed after the run had already been called done is still
  // found here.
  const stranded = unarchived.filter((item) => order.includes(item.nodeId));

  return (
    <aside
      aria-label={t("editor:batchRun.title")}
      className="editor-inspector"
      data-testid="batch-panel"
    >
      <h2>{t("editor:batchRun.title")}</h2>
      <p className="batch-summary" data-testid="batch-summary">
        {t("editor:batchRun.summary", {
          done: count("done"),
          failed: count("failed"),
          blocked: count("blocked"),
          cancelled: count("cancelled"),
        })}
      </p>
      <ul className="history-list">
        {order.map((nodeId) => {
          const held = items[nodeId];
          if (held === undefined) return null;
          const canView =
            held.runId !== undefined &&
            (held.status === "running" || held.status === "failed");
          const canRetry =
            held.status === "failed" || held.status === "blocked";
          return (
            <li
              className="history-step"
              data-testid={`batch-item-${nodeId}`}
              key={nodeId}
            >
              <span className="history-step-node">
                {titles[nodeId] ?? nodeId}
              </span>
              <span className={`run-chip ${CHIP[held.status]}`}>
                {t(BATCH_STATUS_LABEL[held.status])}
              </span>
              {held.error !== undefined && (
                <p
                  className="history-step-error"
                  data-testid={`batch-item-error-${nodeId}`}
                >
                  {held.error}
                </p>
              )}
              {(canView || canRetry || held.status === "queued") && (
                <div className="history-run-head">
                  {canView && held.runId !== undefined && (
                    <button
                      data-testid={`batch-view-${nodeId}`}
                      onClick={() => viewCurrentNodeTask(held.runId as string)}
                      type="button"
                    >
                      {t("editor:batchRun.viewTask")}
                    </button>
                  )}
                  {canRetry && (
                    <button
                      data-testid={`batch-retry-${nodeId}`}
                      onClick={() => void retryBatchItem(nodeId)}
                      type="button"
                    >
                      {t("editor:batchRun.retry")}
                    </button>
                  )}
                  {held.status === "queued" && (
                    <button
                      data-testid={`batch-cancel-${nodeId}`}
                      onClick={() => cancelBatchItem(nodeId)}
                      type="button"
                    >
                      {t("editor:batchRun.cancelQueued")}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {stranded.length > 0 && (
        <div data-testid="batch-unarchived">
          <h3>{t("editor:archive.notArchived")}</h3>
          <ul className="history-list">
            {stranded.map((item) => (
              <li
                className="history-step"
                data-testid={`batch-unarchived-${item.nodeId}`}
                key={item.nodeId}
              >
                <span className="history-step-node">{item.title}</span>
                {/* The server's own words where the archive failed, kept whole;
                    otherwise what the document says about the take it is using. */}
                <p
                  className="history-step-error"
                  data-testid={`batch-unarchived-reason-${item.nodeId}`}
                >
                  {item.archiveError ?? t("editor:archive.driftReason")}
                </p>
                <div className="history-run-head">
                  <button
                    data-testid={`batch-archive-retry-${item.nodeId}`}
                    onClick={() => {
                      if (canvasId === null) return;
                      void guardedAdopt(
                        canvasId,
                        item.nodeId,
                        item.resultSlotId,
                      );
                    }}
                    type="button"
                  >
                    {t("editor:archive.retry")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="history-run-head">
        {queued && (
          <button
            data-testid="batch-cancel-rest"
            onClick={() => cancelBatchQueued()}
            type="button"
          >
            {t("editor:batchRun.cancelRest")}
          </button>
        )}
        <button
          data-testid="batch-close"
          disabled={active}
          onClick={() => clearBatch()}
          type="button"
        >
          {t("editor:batchRun.close")}
        </button>
      </div>
    </aside>
  );
}
