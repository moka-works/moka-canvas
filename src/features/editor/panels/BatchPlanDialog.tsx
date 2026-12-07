import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BatchMode,
  BatchScope,
  CanvasBatchPlan,
} from "../../../api/batch";
import { focusNodes } from "../interactions/actions";
import {
  BATCH_MODE_LABEL,
  batchPlanIsStale,
  currentBatchRevisions,
  plannedExtensionNodes,
} from "../interactions/batchPlan";
import { startCanvasBatch } from "../interactions/batchCoordinator";
import { useBatchPlanStore } from "../stores/batchPlanStore";
import { useExtensionStore } from "../stores/extensionStore";
import { useModelStore } from "../../settings/modelStore";
import { useProjectStore } from "../stores/projectStore";

const SCOPE_LABEL: Record<BatchScope["kind"], string> = {
  nodes: "editor:batch.scopeNodes",
  group: "editor:batch.scopeGroup",
  act: "editor:batch.scopeAct",
  chapter: "editor:batch.scopeChapter",
};

/** What an execution set of nothing means, said for the mode that asked. */
const EMPTY_LABEL: Record<BatchMode, string> = {
  missing: "editor:batch.emptyMissing",
  stale: "editor:batch.emptyStale",
  all: "editor:batch.emptyAll",
  downstream: "editor:batch.emptyDownstream",
};

function countSkipped(plan: CanvasBatchPlan, reason: "fresh" | "notRequested") {
  return plan.skipped.filter((entry) => entry.reason === reason).length;
}

/**
 * What a batch would do, read once and confirmed once.
 *
 * The server computes the list from the stored document; this says what is in
 * it — how many nodes, what is skipped and why, what cannot run and what the
 * server actually said about each, how many calls each model would be asked
 * for, and which extension nodes are in it. An extension node never gets a
 * count made up for it: the installed definition's own ceiling, or nothing.
 *
 * A plan describes one document revision and one model configuration. If
 * either has moved — or the reader has made an edit that has not gone out —
 * the list on screen is not the list that would run, so confirming is refused
 * until it is planned again.
 */
export function BatchPlanDialog() {
  const { t } = useTranslation();
  const ask = useBatchPlanStore((state) => state.ask);
  const plan = useBatchPlanStore((state) => state.plan);
  const busy = useBatchPlanStore((state) => state.busy);
  const close = useBatchPlanStore((state) => state.close);
  const replan = useBatchPlanStore((state) => state.replan);
  const documentRevision = useProjectStore(
    (state) => state.moka?.metadata.revision ?? null,
  );
  const pending = useProjectStore((state) => state.pending.length);
  const modelsRevision = useModelStore((state) => state.view?.revision ?? null);
  // Subscribed so a catalog that lands while the plan is being read fills in
  // the ceilings; `plannedExtensionNodes` reads the store itself.
  useExtensionStore((state) => state.catalog);
  // A click refused between one render and the next has to say so even though
  // nothing on screen has moved yet.
  const [refused, setRefused] = useState(false);

  useEffect(() => setRefused(false), [plan]);

  useEffect(() => {
    if (ask === null) return;
    // What an installed definition declares is not held by this window until
    // it is read, and a ceiling is only ever shown from a definition.
    void useExtensionStore.getState().load();
  }, [ask]);

  useEffect(() => {
    if (ask === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ask, close]);

  if (ask === null) return null;

  const stale =
    plan !== null &&
    (refused ||
      batchPlanIsStale(plan, { documentRevision, modelsRevision, pending }));
  const nothingToRun = plan !== null && plan.items.length === 0;

  const confirm = () => {
    if (plan === null || plan.items.length === 0) return;
    // Asked again at the moment of the click: a document that moved since the
    // list was drawn must not be run from the list that was drawn.
    if (batchPlanIsStale(plan, currentBatchRevisions())) {
      setRefused(true);
      return;
    }
    void startCanvasBatch(plan);
    close();
  };

  const extensions = plan === null ? [] : plannedExtensionNodes(plan);

  return (
    <div className="dialog-backdrop" onClick={close} role="presentation">
      <div
        aria-labelledby="batch-plan-title"
        aria-modal="true"
        className="dialog is-wide batch-plan"
        data-testid="batch-plan-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <div className="dialog-head">
          <h2 id="batch-plan-title">{t("editor:batch.title")}</h2>
          <button
            aria-label={t("editor:action.close")}
            className="dialog-close"
            data-testid="batch-plan-close"
            onClick={close}
            type="button"
          >
            ✕
          </button>
        </div>

        {plan === null ? null : (
          <>
            <p className="batch-plan-scope" data-testid="batch-plan-scope">
              {t(SCOPE_LABEL[plan.scope.kind])} ·{" "}
              {t(BATCH_MODE_LABEL[plan.mode])}
            </p>

            {nothingToRun ? (
              <p className="dialog-note" data-testid="batch-plan-empty">
                {t(EMPTY_LABEL[plan.mode])}
              </p>
            ) : (
              <ul className="batch-plan-counts" data-testid="batch-plan-counts">
                <li>
                  {t("editor:batch.willRun", { count: plan.items.length })}
                </li>
                {countSkipped(plan, "fresh") > 0 && (
                  <li>
                    {t("editor:batch.skipFresh", {
                      count: countSkipped(plan, "fresh"),
                    })}
                  </li>
                )}
                {countSkipped(plan, "notRequested") > 0 && (
                  <li>
                    {t("editor:batch.skipNotRequested", {
                      count: countSkipped(plan, "notRequested"),
                    })}
                  </li>
                )}
                {plan.addedUpstream > 0 && (
                  <li>
                    {t("editor:batch.addedUpstream", {
                      count: plan.addedUpstream,
                    })}
                  </li>
                )}
              </ul>
            )}

            {plan.nativeCallsByModel.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:batch.callsTitle")}</h3>
                <ul className="batch-plan-calls" data-testid="batch-plan-calls">
                  {plan.nativeCallsByModel.map((call) => (
                    <li key={`${call.model}·${call.capability}`}>
                      <code>{call.model}</code>
                      <span>{call.capability}</span>
                      <strong>{call.count}</strong>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {extensions.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:batch.extensionTitle")}</h3>
                <ul
                  className="batch-plan-extensions"
                  data-testid="batch-plan-extensions"
                >
                  {extensions.map((node) => (
                    <li key={node.nodeId}>
                      <strong>{node.title}</strong>
                      {node.extensionId !== null && (
                        <code>{node.extensionId}</code>
                      )}
                      <p className="dialog-note">
                        {node.maxCalls === undefined
                          ? t("editor:batch.extensionNoCap")
                          : t("editor:batch.extensionCap", {
                              max: node.maxCalls,
                            })}
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {plan.blocked.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:batch.blockedTitle")}</h3>
                <ul
                  className="batch-plan-blocked"
                  data-testid="batch-plan-blocked"
                >
                  {plan.blocked.map((entry) => (
                    <li key={entry.nodeId}>
                      <strong>{entry.title}</strong>
                      <code>{entry.reason}</code>
                      {entry.detail !== undefined && entry.detail !== "" && (
                        <pre className="batch-plan-detail">{entry.detail}</pre>
                      )}
                      <button
                        data-testid={`batch-plan-blocked-${entry.nodeId}`}
                        onClick={() => focusNodes([entry.nodeId])}
                        type="button"
                      >
                        {t("editor:batch.openBlocked")}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {nothingToRun ? null : (
              <p className="dialog-note">{t("editor:batch.cancelNote")}</p>
            )}

            {stale && (
              <p className="dialog-error" data-testid="batch-plan-stale">
                {t("editor:batch.planStale")}
              </p>
            )}
          </>
        )}

        <div className="dialog-actions">
          <button data-testid="batch-plan-cancel" onClick={close} type="button">
            {t("editor:batch.cancel")}
          </button>
          {stale && (
            <button
              data-testid="batch-plan-replan"
              onClick={replan}
              type="button"
            >
              {t("editor:action.retry")}
            </button>
          )}
          <button
            className="primary"
            data-testid="batch-plan-confirm"
            disabled={plan === null || nothingToRun || stale || busy}
            onClick={confirm}
            type="button"
          >
            {t("editor:batch.confirm", { count: plan?.items.length ?? 0 })}
          </button>
        </div>
      </div>
    </div>
  );
}
