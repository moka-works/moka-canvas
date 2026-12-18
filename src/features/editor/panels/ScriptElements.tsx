import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  elementCount,
  elementDescribed,
  formName,
  type StoryDocument,
  type StoryElementKind,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import {
  effectiveDefaultId,
  modelNameOf,
  useModelStore,
} from "../../settings/modelStore";
import { ConfirmDialog } from "../../story/components/ConfirmDialog";
import { DrawCountButton } from "../../story/components/DrawCountButton";
import { StepConfirm } from "../../story/components/StepConfirm";
import { StoryModelPicks } from "../../story/components/StoryModelPicks";
import { readElementsAnswer } from "../../story/jobs/apply";
import { busyPlaces } from "../../story/jobs/places";
import { ELEMENT_MERGE_ID, resolveVoice } from "../../story/jobs/plan";
import { ElementCard } from "../../story/panels/ElementCard";
import { VoiceFields } from "../../story/panels/VoiceFields";
import {
  jobProgress,
  kindJob,
  useStoryJobStore,
  useStoryJobs,
  useStoryWavesAsk,
} from "../../story/stores/storyJobStore";
import { usePromptRewrite } from "../../story/steps/usePromptRewrite";
import {
  trackElementExtractionForProjection,
  trackStoryJobsForProjection,
} from "../interactions/storyProjection";
import { execute } from "../commands/execute";
import { useProjectStore } from "../stores/projectStore";
import {
  canvasElementArtTargets,
  planCanvasElementArt,
  type CanvasElementArtPreflight,
  type CanvasElementArtScope,
} from "./canvasElementArt";

const KINDS: StoryElementKind[] = ["character", "scene", "prop"];

/** The canvas's native element and asset preparation area. */
export function ScriptElements({
  story,
  canvasId,
}: {
  story: StoryDocument;
  canvasId: string;
}) {
  const { t } = useTranslation();
  const jobs = useStoryJobs(story.id);
  const extraction = useStoryJobStore((state) => state.elementRun);
  const starting = useStoryJobStore((state) => state.starting);
  const failure = useStoryJobStore((state) => state.error);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [scope, setScope] = useState<CanvasElementArtScope>("all");
  const [imageCount, setImageCount] = useState(1);
  const [rewritePrompts, setRewritePrompts] = useState(false);
  const [asking, setAsking] = useState(false);
  const [preflight, setPreflight] = useState<CanvasElementArtPreflight | null>(
    null,
  );
  const run = useStoryWavesAsk();
  const {
    state: rewriting,
    prepare: preparePrompts,
    cancel: stopRewriting,
  } = usePromptRewrite();

  const busyTargets = useMemo(() => busyPlaces(jobs), [jobs]);
  const targets = useMemo(
    () => canvasElementArtTargets(story, scope, picked, busyTargets),
    [busyTargets, picked, scope, story],
  );
  const planned = useMemo(
    () =>
      planCanvasElementArt(
        story,
        targets.map((target) => ({ ...target, count: imageCount })),
      ),
    [imageCount, story, targets],
  );
  const reading = kindJob(jobs, "elements");
  const extracting = extraction?.storyId === story.id ? extraction : null;
  const merging =
    extracting?.merging === true ||
    (reading?.items.some((item) => item.id.startsWith(ELEMENT_MERGE_ID)) ??
      false);
  const spoken = story.elements.some(elementDescribed);
  const answerJob = jobs.find(
    (job) =>
      job.kind === "elements" &&
      job.items.some(
        (item) =>
          item.text !== undefined && !item.id.startsWith(ELEMENT_MERGE_ID),
      ),
  );
  const warnings = useMemo(
    () =>
      (answerJob?.items ?? [])
        .filter(
          (item) =>
            item.text !== undefined && !item.id.startsWith(ELEMENT_MERGE_ID),
        )
        .flatMap((item) =>
          readElementsAnswer(item.text ?? "").warnings.map(
            (warning) => `${item.id}: ${warning}`,
          ),
        ),
    [answerJob],
  );
  const failures = jobs.flatMap((job) =>
    job.kind !== "elements" && job.kind !== "elementArt"
      ? []
      : job.items
          .filter((item) => item.status === "failed")
          .map((item) => ({ job, item })),
  );

  const begin = () => {
    setAsking(false);
    trackElementExtractionForProjection(canvasId, story.id);
    void useStoryJobStore.getState().extractElements(story);
  };
  const confirmArt = async () => {
    if (preflight === null) return;
    const confirmed = preflight;
    setPreflight(null);
    const prepared = rewritePrompts
      ? await preparePrompts(story, "elementArt", confirmed.waves)
      : confirmed.waves;
    if (prepared.length === 0) return;
    const jobIds = await run(story.id, "elementArt", prepared);
    trackStoryJobsForProjection(canvasId, story.id, jobIds);
  };

  return (
    <div className="script-elements" data-testid="script-elements">
      <section className="script-elements-tools">
        <h4>{t("editor:scriptPanel.elementsTitle")}</h4>
        <p className="story-hint">{t("editor:scriptPanel.elementsLead")}</p>
        <StoryModelPicks places={["text", "image"]} withParallel />
        <button
          className={story.elements.length === 0 ? "primary" : undefined}
          data-testid="script-elements-extract"
          disabled={
            story.chapters.length === 0 ||
            extracting !== null ||
            reading !== null ||
            starting
          }
          onClick={() =>
            story.elements.length === 0 || !spoken ? begin() : setAsking(true)
          }
          type="button"
        >
          {merging
            ? t("story:elements.merging")
            : extracting !== null || reading !== null
              ? t("editor:scriptPanel.extractingElements")
              : story.elements.length === 0
                ? t("editor:scriptPanel.extractElements")
                : t("editor:scriptPanel.extractElementsAgain")}
        </button>
        <p className="story-hint" data-testid="script-elements-extract-scope">
          {t("editor:scriptPanel.extractElementsScope")}
        </p>
        {(extracting !== null || reading !== null) && (
          <div className="story-running" role="status">
            <span data-testid="script-elements-running">
              {reading === null
                ? t("editor:scriptPanel.extractWaiting")
                : t("story:jobs.busy", jobProgress(reading))}
              {extracting !== null && extracting.totalWaves > 1
                ? ` · ${t("editor:scriptPanel.extractWave", {
                    at: extracting.wave,
                    of: extracting.totalWaves,
                  })}`
                : ""}
            </span>
          </div>
        )}
      </section>

      <section className="script-voice-narrator">
        <h4>{t("editor:scriptPanel.narrator")}</h4>
        <p className="story-hint">{t("story:elements.narratorTip")}</p>
        <VoiceFields
          fallbackVoice={resolveVoice(story, undefined)}
          onWrite={(narrator) =>
            execute(i18n.t("story:history.elements"), [
              { type: "updateStoryNarrator", storyId: story.id, narrator },
            ])
          }
          story={story}
          testId="script-voice-narrator"
          voice={story.narrator}
        />
      </section>

      {warnings.length > 0 && (
        <div
          className="story-warnings"
          data-testid="script-elements-warnings"
          role="status"
        >
          <ul>
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </div>
      )}

      {story.elements.length === 0 ? (
        <p className="inspector-empty" data-testid="script-elements-empty">
          {t("editor:scriptPanel.elementsEmpty")}
        </p>
      ) : (
        <>
          <section className="script-art-controls">
            <h4>{t("editor:scriptPanel.artBatch")}</h4>
            <label className="dialog-field">
              <span>{t("editor:scriptPanel.artScope")}</span>
              <select
                aria-label={t("editor:scriptPanel.artScope")}
                data-testid="script-art-scope"
                onChange={(event) =>
                  setScope(event.target.value as CanvasElementArtScope)
                }
                value={scope}
              >
                <option value="selected">
                  {t("editor:scriptPanel.artScopeSelected")}
                </option>
                <option value="main">
                  {t("editor:scriptPanel.artScopeMain")}
                </option>
                <option value="turnaround">
                  {t("editor:scriptPanel.artScopeTurnaround")}
                </option>
                <option value="all">
                  {t("editor:scriptPanel.artScopeAll")}
                </option>
              </select>
            </label>
            <div className="story-step-actions">
              <button
                className="link"
                data-testid="script-elements-select-all"
                onClick={() =>
                  setPicked(
                    picked.size === story.elements.length
                      ? new Set()
                      : new Set(story.elements.map((element) => element.id)),
                  )
                }
                type="button"
              >
                {picked.size === story.elements.length
                  ? t("story:elements.bulkClear")
                  : t("story:elements.selectAll", {
                      count: story.elements.length,
                    })}
              </button>
              <span className="story-hint" data-testid="script-art-count">
                {t("editor:scriptPanel.artPlanned", {
                  places: planned.rows.length,
                  pictures: planned.pictures,
                })}
              </span>
            </div>
            <DrawCountButton
              count={imageCount}
              disabled={planned.rows.length === 0 || rewriting !== null}
              label={t("editor:scriptPanel.generateAssets")}
              onCount={setImageCount}
              onRewrite={setRewritePrompts}
              onRun={() => setPreflight(planned)}
              primary
              rewrite={rewritePrompts}
              testId="script-art-generate"
            />
            {scope === "selected" && picked.size === 0 && (
              <p className="story-hint">
                {t("editor:scriptPanel.artSelectHint")}
              </p>
            )}
            {rewriting !== null && (
              <span
                className="story-hint"
                data-testid="script-elements-rewriting"
              >
                <span className="story-spin" />
                {t("story:panels.rewriteProgress", { ...rewriting })}
                <button
                  className="link"
                  data-testid="script-elements-rewriting-stop"
                  onClick={stopRewriting}
                  type="button"
                >
                  {t("story:panels.rewriteStop")}
                </button>
              </span>
            )}
            <p className="story-hint">
              {t("editor:scriptPanel.descriptionNoRedraw")}
            </p>
          </section>

          <div className="script-element-groups">
            {KINDS.map((kind) => {
              const elements = story.elements.filter(
                (element) => element.kind === kind,
              );
              return (
                <section
                  data-testid={`script-elements-group-${kind}`}
                  key={kind}
                >
                  <h4>
                    {t(`story:elements.group_${kind}`, {
                      count: elementCount(elements),
                    })}
                  </h4>
                  {elements.length > 0 && (
                    <ul className="story-elements">
                      {elements.map((element) => (
                        <ElementCard
                          busyTargets={busyTargets}
                          element={element}
                          key={element.id}
                          onSelect={(elementId, selected) =>
                            setPicked((held) => {
                              const next = new Set(held);
                              if (selected) next.add(elementId);
                              else next.delete(elementId);
                              return next;
                            })
                          }
                          selected={picked.has(element.id)}
                          story={story}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}

      {(failure !== null || failures.length > 0) && (
        <details
          className="script-error"
          data-testid="script-elements-error"
          open
        >
          <summary>{t("editor:scriptPanel.elementsError")}</summary>
          <pre>
            {[
              ...(failure === null ? [] : [failure]),
              ...failures.map(({ job, item }) =>
                [
                  `${job.id} / ${item.id}`,
                  item.errorCode ?? "",
                  item.error ?? "",
                  item.errorDetails === undefined
                    ? ""
                    : JSON.stringify(item.errorDetails, null, 2),
                ]
                  .filter((line) => line !== "")
                  .join("\n"),
              ),
            ].join("\n\n")}
          </pre>
        </details>
      )}

      <div className="story-step-bar">
        <span className="story-hint">
          {t("editor:scriptPanel.elementsConfirmHint")}
        </span>
        <StepConfirm goStep={() => undefined} step="elements" story={story} />
      </div>

      {asking && (
        <ConfirmDialog
          body={t("story:elements.recogniseBody", {
            count: story.elements.length,
          })}
          confirm={t("story:elements.recogniseConfirm")}
          note={t("story:elements.recogniseNote")}
          onCancel={() => setAsking(false)}
          onConfirm={begin}
          testId="script-recognise-elements"
          title={t("story:elements.recogniseTitle")}
        />
      )}
      {preflight !== null && (
        <ArtPreflightDialog
          onCancel={() => setPreflight(null)}
          onConfirm={() => void confirmArt()}
          preflight={preflight}
        />
      )}
    </div>
  );
}

/** One whole batch, itemised before a single confirmation starts any wave. */
function ArtPreflightDialog({
  preflight,
  onCancel,
  onConfirm,
}: {
  preflight: CanvasElementArtPreflight;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const models = useModelStore((state) => state.view);
  const defaultModel = effectiveDefaultId(models, "image");
  const images = useProjectStore((state) => state.moka?.resources.images) ?? [];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return createPortal(
    <div className="dialog-backdrop" role="presentation">
      <div
        aria-labelledby="script-art-preflight-title"
        aria-modal="true"
        className="dialog script-art-preflight"
        data-testid="script-art-preflight"
        role="alertdialog"
      >
        <h2 id="script-art-preflight-title">
          {t("editor:scriptPanel.artPreflightTitle")}
        </h2>
        <p>
          {t("editor:scriptPanel.artPreflightBody", {
            places: preflight.rows.length,
            pictures: preflight.pictures,
            waves: preflight.waves.length,
          })}
        </p>
        <div className="script-art-preflight-list">
          <table>
            <thead>
              <tr>
                <th>{t("editor:scriptPanel.artElement")}</th>
                <th>{t("editor:scriptPanel.artView")}</th>
                <th>{t("editor:scriptPanel.artModel")}</th>
                <th>{t("editor:scriptPanel.artReferences")}</th>
                <th>{t("editor:scriptPanel.artPictures")}</th>
              </tr>
            </thead>
            <tbody>
              {preflight.rows.map((row) => {
                const target = row.item.target;
                if (target.kind !== "elementArt") return null;
                const references = row.referenceAssetIds.map(
                  (id) => images.find((entry) => entry.id === id)?.name ?? id,
                );
                return (
                  <tr
                    data-testid={`script-art-row-${row.item.id}`}
                    key={row.item.id}
                  >
                    <td>{formName(row.element, row.variant)}</td>
                    <td>
                      {t(
                        target.view === "main"
                          ? "story:elements.main"
                          : "story:elements.turnaround",
                      )}
                    </td>
                    <td>
                      {row.model === null
                        ? defaultModel === null
                          ? t("editor:scriptPanel.artDefaultModel")
                          : `${modelNameOf(models, defaultModel)} · ${t("editor:scriptPanel.artDefaultModel")}`
                        : modelNameOf(models, row.model)}
                    </td>
                    <td>
                      {references.length === 0
                        ? t("editor:scriptPanel.artNoReferences")
                        : references.join(", ")}
                    </td>
                    <td>{row.pictures}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="dialog-note">
          {t("editor:scriptPanel.artPreflightNote")}
        </p>
        <div className="dialog-actions">
          <button
            data-testid="script-art-preflight-cancel"
            onClick={onCancel}
            type="button"
          >
            {t("story:panels.cancel")}
          </button>
          <button
            autoFocus
            className="primary"
            data-testid="script-art-preflight-confirm"
            onClick={onConfirm}
            type="button"
          >
            {t("editor:scriptPanel.artPreflightConfirm", {
              count: preflight.pictures,
            })}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
