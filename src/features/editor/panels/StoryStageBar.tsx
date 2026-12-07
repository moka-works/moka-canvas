import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BatchMode, BatchScope } from "../../../api/batch";
import type { CanvasDocument } from "../../../shared/domain";
import { focusNodes } from "../interactions/actions";
import {
  BATCH_ENTRY_MODES,
  BATCH_MODE_LABEL,
  actBatchScope,
  chapterBatchScope,
  storyBatchScopes,
} from "../interactions/batchPlan";
import { useAssemblyStore } from "../interactions/canvasAssembly";
import { requestStoryProjection } from "../interactions/storyProjection";
import { warningText } from "../warningText";
import { projectVoice } from "../interactions/voiceProjection";
import {
  actVoiceScope,
  chapterVoiceScope,
  selectedLineScope,
  shotsVoiceScope,
  useVoiceBatchStore,
  type VoiceBatchScope,
} from "../interactions/voiceBatch";
import { useBatchPlanStore } from "../stores/batchPlanStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import {
  emptyStoryProductionView,
  useStoryProductionStore,
  type StoryProductionStage,
  type StoryProductionView,
} from "../stores/storyProductionStore";
import { FitShotSection } from "./FitShotSection";
import { AssemblyDialog } from "./AssemblyDialog";
import { VoiceBatchDialog } from "./VoiceBatchDialog";
import { VoiceStatusRow } from "./VoiceStatusRow";
import {
  deriveProductionStages,
  storyboardTargetNodeIds,
} from "./productionStages";

const STAGES: StoryProductionStage[] = [
  "script",
  "assets",
  "storyboard",
  "pictures",
  "sound",
  "film",
];

function PreviewDetails({
  canvasId,
  view,
}: {
  canvasId: string;
  view: StoryProductionView;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const preview = view.preview;
  const baseRevision = preview?.baseRevision;
  useEffect(() => setOpen(true), [baseRevision]);
  if (preview === null || preview === undefined) return null;
  const { plan } = preview;
  const warnings = [...new Set([...plan.warnings, ...preview.warnings])];
  return (
    <section
      className="production-diff"
      data-testid="production-diff"
      aria-label={t("editor:production.diffTitle")}
    >
      <button
        aria-expanded={open}
        className="link"
        data-testid="production-diff-toggle"
        onClick={() => setOpen(!open)}
        type="button"
      >
        {t("editor:production.diffSummary", {
          created: plan.createNodes.length,
          updated: plan.updateNodes.length,
          drafts: plan.markDraft.length,
          edges: plan.createEdges.length + plan.deleteEdges.length,
          groups:
            plan.createGroups.length +
            plan.updateGroups.length +
            plan.deleteGroups.length,
        })}
      </button>
      {open && (
        <div className="production-diff-body">
          <p className="story-hint">{t("editor:production.externalOnly")}</p>
          <ol className="production-diff-list">
            {plan.createNodes.map((node) => (
              <li key={`create:${node.id}`}>
                <strong>{t("editor:production.diffCreate")}</strong>{" "}
                {node.title} <code>{node.id}</code>
              </li>
            ))}
            {plan.createGroups.map((node) => (
              <li key={`group:${node.id}`}>
                <strong>{t("editor:production.diffCreateGroup")}</strong>{" "}
                {node.title} <code>{node.id}</code>
              </li>
            ))}
            {plan.updateGroups.map((group) => (
              <li key={`members:${group.groupId}`}>
                <strong>{t("editor:production.diffUpdateGroup")}</strong>{" "}
                <code>{group.groupId}</code> — {group.childNodeIds.length}
              </li>
            ))}
            {plan.deleteGroups.map((id) => (
              <li key={`delete-group:${id}`}>
                <strong>{t("editor:production.diffDeleteGroup")}</strong>{" "}
                <code>{id}</code>
              </li>
            ))}
            {plan.updateNodes.map(({ id, patch }) => (
              <li key={`update:${id}`}>
                <strong>{t("editor:production.diffUpdate")}</strong>{" "}
                <code>{id}</code>
                <details>
                  <summary>{t("editor:production.diffPatch")}</summary>
                  <pre>{JSON.stringify(patch, null, 2)}</pre>
                </details>
              </li>
            ))}
            {plan.markDraft.map(({ id, reason }) => (
              <li key={`draft:${id}`}>
                <strong>{t("editor:production.diffDraft")}</strong>{" "}
                <code>{id}</code> — {warningText(reason)}
              </li>
            ))}
            {plan.deleteEdges.map((id) => (
              <li key={`edge:${id}`}>
                <strong>{t("editor:production.diffDeleteEdge")}</strong>{" "}
                <code>{id}</code>
              </li>
            ))}
          </ol>
          {warnings.length > 0 && (
            <details className="production-diff-warnings" open>
              <summary>{t("editor:production.warnings")}</summary>
              <pre>{warnings.map(warningText).join("\n")}</pre>
            </details>
          )}
          <div className="dialog-actions">
            <button
              data-testid="production-diff-dismiss"
              disabled={view.busy}
              onClick={() =>
                useStoryProductionStore.getState().clearPreview(canvasId)
              }
              type="button"
            >
              {t("editor:production.dismissDiff")}
            </button>
            <button
              className="primary"
              data-testid="production-diff-apply"
              disabled={view.busy}
              onClick={() =>
                void requestStoryProjection(
                  canvasId,
                  plan.storyId,
                  "applyPreview",
                  plan.chapterId,
                )
              }
              type="button"
            >
              {t("editor:production.applyDiff")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** The production flow stays on the canvas: stages focus cards, never StoryPage. */
export function StoryStageBar({ canvas }: { canvas: CanvasDocument }) {
  const { t } = useTranslation();
  const moka = useProjectStore((state) => state.moka);
  const heldView = useStoryProductionStore((state) => state.views[canvas.id]);
  const view = heldView ?? emptyStoryProductionView();
  const derived = useMemo(
    () => (moka === null ? null : deriveProductionStages(moka, canvas)),
    [canvas, moka],
  );
  // Every shot that says something, read once for the whole bar: what its
  // dubbing stands at, and what its lines would sound like under it.
  const voice = useMemo(
    () => (moka === null ? null : projectVoice(moka, canvas)),
    [canvas, moka],
  );
  // What the reader has selected, read as dubbing scopes: the one line a card
  // stands for, and the shots the cards stand for.
  const selection = useEditorStore((state) => state.selection);
  const lineScope = useMemo(
    () => selectedLineScope(canvas, selection.nodeIds),
    [canvas, selection.nodeIds],
  );
  const shotsScope = useMemo(
    () => shotsVoiceScope(canvas, selection.nodeIds),
    [canvas, selection.nodeIds],
  );
  if (moka === null || derived === null || canvas.storyId === undefined) {
    return null;
  }
  const storyId = canvas.storyId;
  const chapters = storyBatchScopes(moka, storyId);

  /** Opens the one dubbing dialog over the scope an entry stands for. */
  const openDubbing = (scope: VoiceBatchScope) => {
    useVoiceBatchStore
      .getState()
      .open({ canvasId: canvas.id, storyId, scope, mode: "missing" });
  };

  /** Asks what a batch over one act or one chapter would do. */
  const askBatch = (scope: BatchScope, mode: BatchMode) => {
    useBatchPlanStore.getState().open({ canvasId: canvas.id, scope, mode });
  };

  const chooseStage = (stage: StoryProductionStage) => {
    useStoryProductionStore.getState().updateView(canvas.id, { stage });
    const nodeIds = derived.stages[stage].nodeIds;
    if (nodeIds.length > 0) focusNodes(nodeIds);
    else useEditorStore.getState().clearSelection();
  };

  const chooseFilter = (
    patch: Partial<
      Pick<StoryProductionView, "missingOnly" | "staleOnly" | "actId">
    >,
  ) => {
    if (view.stage !== "pictures" && view.stage !== "sound") return;
    const next = { ...view, ...patch };
    useStoryProductionStore.getState().updateView(canvas.id, patch);
    const stage = derived.stages[view.stage];
    let nodeIds = stage.nodeIds;
    if (next.missingOnly) {
      const wanted = new Set(stage.missingNodeIds);
      nodeIds = nodeIds.filter((id) => wanted.has(id));
    }
    if (next.staleOnly) {
      const wanted = new Set(stage.staleNodeIds);
      nodeIds = nodeIds.filter((id) => wanted.has(id));
    }
    if (next.actId !== null) {
      const wanted = new Set(storyboardTargetNodeIds(moka, canvas, next.actId));
      nodeIds = nodeIds.filter((id) => wanted.has(id));
    }
    if (nodeIds.length > 0) focusNodes(nodeIds);
    else useEditorStore.getState().clearSelection();
  };

  return (
    <section className="production-bar" data-testid="production-bar">
      <div className="production-stage-row">
        <nav
          aria-label={t("editor:production.stages")}
          className="production-stages"
        >
          {STAGES.map((id, index) => {
            const stage = derived.stages[id];
            return (
              <span className="production-stage-item" key={id}>
                <button
                  aria-pressed={view.stage === id}
                  className={view.stage === id ? "is-active" : undefined}
                  data-testid={`production-stage-${id}`}
                  onClick={() => chooseStage(id)}
                  type="button"
                >
                  <span>{t(`editor:production.stage.${id}`)}</span>
                  <small
                    className={stage.missing > 0 ? "has-missing" : undefined}
                    data-testid={`production-stage-${id}-missing`}
                  >
                    {t("editor:production.missing", {
                      count: stage.missing,
                    })}
                  </small>
                </button>
                {index < STAGES.length - 1 && <span aria-hidden="true">→</span>}
              </span>
            );
          })}
        </nav>
        <button
          data-testid="production-sync"
          disabled={view.busy}
          onClick={() => void requestStoryProjection(canvas.id, storyId)}
          type="button"
        >
          {view.busy
            ? t("editor:production.syncing")
            : t("editor:production.sync")}
        </button>
      </div>

      {chapters.length > 0 && (
        <details className="production-batch" data-testid="production-batch">
          <summary>{t("editor:batch.title")}</summary>
          <ul className="production-batch-list">
            {chapters.map((chapter) => (
              <li key={chapter.chapterId}>
                <div className="production-batch-row">
                  <strong>{chapter.title}</strong>
                  {BATCH_ENTRY_MODES.map((mode) => (
                    <button
                      data-testid={`production-batch-chapter-${chapter.chapterId}-${mode}`}
                      key={mode}
                      onClick={() =>
                        askBatch(
                          chapterBatchScope(storyId, chapter.chapterId),
                          mode,
                        )
                      }
                      type="button"
                    >
                      {t(BATCH_MODE_LABEL[mode])}
                    </button>
                  ))}
                </div>
                {chapter.acts.length > 0 && (
                  <ul className="production-batch-acts">
                    {chapter.acts.map((act) => (
                      <li className="production-batch-row" key={act.actId}>
                        <span>{act.title}</span>
                        {BATCH_ENTRY_MODES.map((mode) => (
                          <button
                            data-testid={`production-batch-act-${act.actId}-${mode}`}
                            key={mode}
                            onClick={() =>
                              askBatch(
                                actBatchScope(
                                  storyId,
                                  chapter.chapterId,
                                  act.actId,
                                ),
                                mode,
                              )
                            }
                            type="button"
                          >
                            {t(BATCH_MODE_LABEL[mode])}
                          </button>
                        ))}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {voice !== null && voice.rows.length > 0 && (
        <details
          className="production-voice"
          data-testid="production-voice"
          open
        >
          <summary>
            {t("editor:voiceRow.summary", { count: voice.rows.length })}
          </summary>
          <ul className="production-voice-list">
            {voice.rows.map((row) => {
              const fit = voice.fits.get(row.key);
              return (
                <li key={row.key}>
                  <VoiceStatusRow canvasId={canvas.id} row={row} />
                  {fit !== undefined && (
                    <FitShotSection canvasId={canvas.id} fit={fit} />
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      <details className="production-batch" data-testid="production-dubbing">
        <summary>{t("editor:voice.entry")}</summary>
        <ul className="production-batch-list">
          <li className="production-batch-row">
            <span>{t("editor:voice.selectionLabel")}</span>
            <button
              data-testid="production-dub-line"
              disabled={lineScope === null}
              onClick={() => {
                if (lineScope !== null) openDubbing(lineScope);
              }}
              type="button"
            >
              {t("editor:voice.entryLine")}
            </button>
            <button
              data-testid="production-dub-shots"
              disabled={shotsScope.shots.length === 0}
              onClick={() => openDubbing(shotsScope)}
              type="button"
            >
              {t("editor:voice.entryShots")}
            </button>
          </li>
          {chapters.map((chapter) => (
            <li key={chapter.chapterId}>
              <div className="production-batch-row">
                <strong>{chapter.title}</strong>
                <button
                  data-testid={`production-dub-chapter-${chapter.chapterId}`}
                  onClick={() =>
                    openDubbing(chapterVoiceScope(chapter.chapterId))
                  }
                  type="button"
                >
                  {t("editor:voice.entryChapter")}
                </button>
              </div>
              {chapter.acts.length > 0 && (
                <ul className="production-batch-acts">
                  {chapter.acts.map((act) => (
                    <li className="production-batch-row" key={act.actId}>
                      <span>{act.title}</span>
                      <button
                        data-testid={`production-dub-act-${act.actId}`}
                        onClick={() =>
                          openDubbing(
                            actVoiceScope(chapter.chapterId, act.actId),
                          )
                        }
                        type="button"
                      >
                        {t("editor:voice.entryAct")}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </details>

      <details className="production-batch" data-testid="production-assemble">
        <summary>{t("editor:assemble.entry")}</summary>
        <ul className="production-batch-list">
          {chapters.map((chapter) => (
            <li className="production-batch-row" key={chapter.chapterId}>
              <strong>{chapter.title}</strong>
              <button
                data-testid={`production-assemble-chapter-${chapter.chapterId}`}
                onClick={() =>
                  useAssemblyStore.getState().open({
                    canvasId: canvas.id,
                    storyId,
                    chapterId: chapter.chapterId,
                  })
                }
                type="button"
              >
                {t("editor:assemble.entryChapter")}
              </button>
            </li>
          ))}
        </ul>
      </details>

      {(view.stage === "pictures" || view.stage === "sound") && (
        <div className="production-filters" data-testid="production-filters">
          <label>
            <input
              checked={view.missingOnly}
              data-testid="production-filter-missing"
              onChange={(event) =>
                chooseFilter({ missingOnly: event.target.checked })
              }
              type="checkbox"
            />
            {t("editor:production.onlyMissing")}
          </label>
          <label>
            <input
              checked={view.staleOnly}
              data-testid="production-filter-stale"
              onChange={(event) =>
                chooseFilter({ staleOnly: event.target.checked })
              }
              type="checkbox"
            />
            {t("editor:production.onlyStale")}
          </label>
          <label>
            <span>{t("editor:production.currentAct")}</span>
            <select
              aria-label={t("editor:production.currentAct")}
              data-testid="production-filter-act"
              onChange={(event) =>
                chooseFilter({ actId: event.target.value || null })
              }
              value={view.actId ?? ""}
            >
              <option value="">{t("editor:production.allActs")}</option>
              {derived.acts.map((act) => (
                <option key={act.id} value={act.id}>
                  {act.chapterTitle} · {act.title}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {view.error !== null && (
        <details
          className="production-error"
          data-testid="production-error"
          open
        >
          <summary>{t("editor:menu.projectionFailed")}</summary>
          <pre>{view.error}</pre>
        </details>
      )}
      <PreviewDetails canvasId={canvas.id} view={view} />
      <AssemblyDialog />
      <VoiceBatchDialog />
    </section>
  );
}
