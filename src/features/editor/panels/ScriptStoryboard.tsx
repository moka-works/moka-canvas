import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoryJobRecord } from "../../../api/story";
import {
  createAct,
  targetKey,
  type StoryAct,
  type StoryDocument,
  type StoryShotGranularity,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { StepConfirm } from "../../story/components/StepConfirm";
import { StoryModelPicks } from "../../story/components/StoryModelPicks";
import { chapterGuesses } from "../../story/jobs/apply";
import { runBoards } from "../../story/jobs/boardRun";
import { busyPlaces, type PlaceBusy } from "../../story/jobs/places";
import { planActPlan } from "../../story/jobs/plan";
import { ActCard } from "../../story/panels/ActCard";
import { TransitionCard } from "../../story/panels/TransitionCard";
import {
  actVideoPromptDrifted,
  driftedFrameTargets,
  promptSnapshots,
} from "../../story/panels/promptDrift";
import {
  addTransitionAt,
  mergeActsAt,
  writeActs,
} from "../../story/panels/writeBoard";
import {
  actRuns,
  kindJob,
  useStoryJobStore,
  useStoryRun,
} from "../../story/stores/storyJobStore";
import { executeCanvasStoryEdit } from "../interactions/canvasStoryCommands";
import { useProjectStore } from "../stores/projectStore";
import {
  acceptCanvasBoardProposal,
  actPlanProposalFromJob,
  boardAnswerProblemFromJob,
  boardProposalFromFallback,
  boardProposalFromJob,
  diffActs,
  dismissCanvasBoardProposal,
  type ActDiff,
  type CanvasBoardProposal,
  type FieldDiff,
} from "./scriptBoard";

function FieldChanges({ fields }: { fields: FieldDiff[] }) {
  const { t } = useTranslation();
  return (
    <dl className="script-board-field-diff">
      {fields.map((field) => (
        <Fragment key={field.field}>
          <dt>{t(`editor:scriptPanel.boardFields.${field.field}`)}</dt>
          <dd>
            <pre>{field.before ?? "—"}</pre>
            <span aria-hidden="true">→</span>
            <pre>{field.after ?? "—"}</pre>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function ActDiffRow({ entry }: { entry: ActDiff }) {
  const { t } = useTranslation();
  return (
    <li
      className={`script-diff-${entry.kind}`}
      data-testid={`script-board-act-${entry.kind}-${entry.index}`}
    >
      <strong>
        {t(`editor:scriptPanel.boardDiff.act_${entry.kind}`, {
          number: entry.index + 1,
          title: entry.title,
        })}
      </strong>
      <FieldChanges fields={entry.fields} />
      {entry.shots.length > 0 && (
        <ol className="script-board-shot-diff">
          {entry.shots.map((shot) => (
            <li
              className={`script-diff-${shot.kind}`}
              data-testid={`script-board-shot-${shot.kind}-${entry.index}-${shot.index}`}
              key={`${shot.kind}:${shot.id}`}
            >
              <strong>
                {t(`editor:scriptPanel.boardDiff.shot_${shot.kind}`, {
                  number: shot.index + 1,
                  title: shot.title,
                })}
              </strong>
              <FieldChanges fields={shot.fields} />
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function BoardProposal({
  proposal,
  busy,
  stale,
  onAccept,
  onCancel,
}: {
  proposal: CanvasBoardProposal;
  busy: boolean;
  stale: boolean;
  onAccept: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const chapter = proposal.story.chapters.find(
    (held) => held.id === proposal.chapterId,
  );
  const diff = diffActs(chapter?.acts ?? [], proposal.acts);
  const count = (kind: "added" | "modified" | "deleted") =>
    diff.filter((entry) => entry.kind === kind).length;
  const shots = (kind: "added" | "modified" | "deleted") =>
    diff.reduce(
      (sum, entry) =>
        sum + entry.shots.filter((shot) => shot.kind === kind).length,
      0,
    );
  return (
    <section
      aria-label={t("editor:scriptPanel.boardPreviewTitle")}
      className="script-outline-preview script-board-preview"
      data-testid="script-board-preview"
    >
      <h4>
        {t(
          proposal.source === "actPlan"
            ? "editor:scriptPanel.actPlanPreviewTitle"
            : proposal.source === "fallback"
              ? "editor:scriptPanel.fallbackPreviewTitle"
              : "editor:scriptPanel.boardPreviewTitle",
        )}
      </h4>
      <p className="story-hint" data-testid="script-board-diff-summary">
        {t("editor:scriptPanel.boardDiffSummary", {
          added: count("added"),
          modified: count("modified"),
          deleted: count("deleted"),
          shotsAdded: shots("added"),
          shotsModified: shots("modified"),
          shotsDeleted: shots("deleted"),
        })}
      </p>
      {stale && (
        <p
          className="inspector-error"
          data-testid="script-board-stale"
          role="alert"
        >
          {t("editor:scriptPanel.boardProposalStale")}
        </p>
      )}
      {diff.length === 0 && (
        <p className="story-hint">{t("editor:scriptPanel.boardDiffNone")}</p>
      )}
      <ol className="script-outline-diff script-board-diff">
        {diff.map((entry) => (
          <ActDiffRow entry={entry} key={`${entry.kind}:${entry.id}`} />
        ))}
      </ol>
      {proposal.notes.length > 0 && (
        <details className="script-proposal-notes" open>
          <summary>{t("editor:scriptPanel.previewNotes")}</summary>
          <pre>{proposal.notes.join("\n")}</pre>
        </details>
      )}
      <div className="dialog-actions">
        <button
          data-testid="script-board-cancel"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          {t("editor:scriptPanel.previewCancel")}
        </button>
        <button
          className="primary"
          data-testid="script-board-accept"
          disabled={busy || stale || diff.length === 0}
          onClick={onAccept}
          type="button"
        >
          {busy
            ? t("editor:scriptPanel.boardAccepting")
            : t("editor:scriptPanel.boardAccept")}
        </button>
      </div>
    </section>
  );
}

function itemProblem(item: StoryJobRecord["items"][number]): string | null {
  if (item.status !== "failed") return null;
  return [
    item.id,
    item.errorCode ?? "MODEL_FAILED",
    item.error ?? "The model call failed without an error message.",
    item.errorDetails === undefined
      ? undefined
      : JSON.stringify(item.errorDetails, null, 2),
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** The canvas's native board editor and reviewed ActPlan/Storyboard jobs. */
export function ScriptStoryboard({
  story,
  jobs,
  canvasId,
}: {
  story: StoryDocument;
  jobs: StoryJobRecord[];
  canvasId: string;
}) {
  const { t } = useTranslation();
  const run = useStoryRun();
  const resources = useProjectStore((state) => state.moka?.resources);
  const jobError = useStoryJobStore((state) => state.error);
  const [chapterId, setChapterId] = useState(story.chapters[0]?.id ?? "");
  const [proposal, setProposal] = useState<CanvasBoardProposal | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [accepting, setAccepting] = useState(false);
  const acceptingRef = useRef(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const actPlanning = kindJob(jobs, "actPlan");
  const boarding = kindJob(jobs, "storyboard");

  useEffect(() => {
    setChapterId("");
    setProposal(null);
    setDismissed(new Set());
    setLocalError(null);
    acceptingRef.current = false;
  }, [story.id]);

  useEffect(() => {
    if (proposal !== null) return;
    for (const record of jobs) {
      if (dismissed.has(record.id)) continue;
      const next =
        record.kind === "actPlan"
          ? actPlanProposalFromJob(story, record, jobs)
          : boardProposalFromJob(story, record, jobs);
      if (next !== null) {
        setProposal(next);
        return;
      }
    }
  }, [dismissed, jobs, proposal, story]);

  const chapter =
    story.chapters.find((held) => held.id === chapterId) ?? story.chapters[0];
  const snapshots = useMemo(() => promptSnapshots(resources), [resources]);
  const driftedTargets = useMemo(
    () =>
      chapter === undefined
        ? []
        : driftedFrameTargets(story, chapter, snapshots),
    [chapter, snapshots, story],
  );
  const driftedFrames = useMemo(
    () => new Set(driftedTargets.map((target) => target.keyframeId)),
    [driftedTargets],
  );
  const places = busyPlaces(jobs);
  const guesses =
    chapter === undefined ? new Map() : chapterGuesses(story, chapter.id, jobs);
  const currentStory = () =>
    useProjectStore
      .getState()
      .moka?.stories?.find((held) => held.id === story.id) ?? story;

  const planActs = async (actId?: string) => {
    if (chapter === undefined || actPlanning !== null || proposal !== null) {
      return;
    }
    setLocalError(null);
    const planned = planActPlan(currentStory(), chapter.id, actId);
    if (planned === undefined) return;
    await run(story.id, "actPlan", [planned]);
  };

  const boardChapter = async () => {
    if (chapter === undefined || boarding !== null || proposal !== null) return;
    setLocalError(null);
    const result = await runBoards(story.id, [chapter.id]);
    const fallback = result.fallbacks?.[0];
    if (fallback === undefined) return;
    const next = boardProposalFromFallback(currentStory(), fallback);
    if (next !== null) setProposal(next);
  };

  const accept = async () => {
    if (proposal === null || acceptingRef.current) return;
    acceptingRef.current = true;
    setAccepting(true);
    try {
      if (await acceptCanvasBoardProposal(proposal, canvasId))
        setProposal(null);
    } finally {
      acceptingRef.current = false;
      setAccepting(false);
    }
  };

  const cancel = () => {
    if (proposal === null) return;
    const held = proposal;
    setDismissed((known) => {
      const next = new Set(known);
      for (const id of held.jobIds) next.add(id);
      return next;
    });
    setProposal(null);
    void dismissCanvasBoardProposal(held);
  };

  const insertAct = (at: number) => {
    if (chapter === undefined) return;
    const acts = [...chapter.acts];
    acts.splice(at, 0, createAct(t("story:storyboard.newAct", { at: at + 1 })));
    writeActs(story, chapter.id, acts, canvasId);
  };

  const writeGranularity = (shotGranularity: StoryShotGranularity) => {
    executeCanvasStoryEdit(canvasId, i18n.t("story:history.storyboard"), [
      { type: "updateStoryGranularity", storyId: story.id, shotGranularity },
    ]);
  };

  const failures = jobs.flatMap((record) =>
    record.kind === "actPlan" || record.kind === "storyboard"
      ? record.items.flatMap((item) => {
          const problem = itemProblem(item);
          return problem === null ? [] : [`${record.id}\n${problem}`];
        })
      : [],
  );
  const answerProblems =
    proposal === null
      ? jobs.flatMap((record) => {
          const problem = boardAnswerProblemFromJob(story, record);
          return problem === null ? [] : [`${record.id}\n${problem}`];
        })
      : [];
  const error = localError ?? jobError;
  const stale =
    proposal !== null &&
    JSON.stringify(currentStory()) !== JSON.stringify(proposal.story);

  return (
    <div className="script-storyboard" data-testid="script-storyboard">
      <section
        className="script-generation"
        aria-label={t("editor:scriptPanel.storyboardTitle")}
      >
        <h4>{t("editor:scriptPanel.storyboardTitle")}</h4>
        <p className="story-hint">{t("editor:scriptPanel.storyboardLead")}</p>
        <StoryModelPicks places={["text", "image", "video"]} />
        {story.chapters.length === 0 ? (
          <p className="inspector-empty" data-testid="script-board-no-chapters">
            {t("editor:scriptPanel.boardNoChapters")}
          </p>
        ) : (
          <>
            <label className="dialog-field">
              <span>{t("editor:scriptPanel.boardChapter")}</span>
              <select
                aria-label={t("editor:scriptPanel.boardChapter")}
                data-testid="script-board-chapter"
                onChange={(event) => setChapterId(event.target.value)}
                value={chapter?.id ?? ""}
              >
                {story.chapters.map((held, index) => (
                  <option key={held.id} value={held.id}>
                    {index + 1}. {held.title}
                  </option>
                ))}
              </select>
            </label>
            {chapter !== undefined && (
              <div className="script-generation-actions">
                <button
                  data-testid="script-board-plan-acts"
                  disabled={
                    actPlanning !== null ||
                    boarding !== null ||
                    proposal !== null
                  }
                  onClick={() => void planActs()}
                  type="button"
                >
                  {actPlanning !== null
                    ? t("story:storyboard.planActsRunning")
                    : t("story:storyboard.planActs")}
                </button>
                <span
                  className="story-hint"
                  data-testid="script-board-plan-scope"
                >
                  {t("editor:scriptPanel.actPlanScope", {
                    title: chapter.title,
                  })}
                </span>
                <button
                  className="primary"
                  data-testid="script-board-generate"
                  disabled={
                    actPlanning !== null ||
                    boarding !== null ||
                    proposal !== null
                  }
                  onClick={() => void boardChapter()}
                  type="button"
                >
                  {boarding !== null
                    ? t("story:storyboard.writing")
                    : chapter.acts.some((act) => act.keyframes.length > 0)
                      ? t("story:storyboard.regenerate")
                      : t("story:storyboard.generate")}
                </button>
                <span
                  className="story-hint"
                  data-testid="script-board-generate-scope"
                >
                  {t("editor:scriptPanel.storyboardScope", {
                    title: chapter.title,
                  })}
                </span>
              </div>
            )}
          </>
        )}
        {(actPlanning !== null || boarding !== null) && (
          <div
            className="story-running"
            data-testid="script-board-running"
            role="status"
          >
            <span>
              {t("story:jobs.busy", {
                done: (actPlanning ?? boarding)?.items.filter(
                  (item) =>
                    item.status !== "queued" && item.status !== "running",
                ).length,
                total: (actPlanning ?? boarding)?.items.length ?? 0,
              })}
            </span>
            <button
              className="link"
              data-testid="script-board-stop"
              onClick={() =>
                void useStoryJobStore
                  .getState()
                  .cancel((actPlanning ?? boarding)!.id)
              }
              type="button"
            >
              {t("story:outline.cancel")}
            </button>
          </div>
        )}
        {(error !== null ||
          failures.length > 0 ||
          answerProblems.length > 0) && (
          <details
            className="script-error"
            data-testid="script-board-error"
            open
          >
            <summary>{t("editor:scriptPanel.boardError")}</summary>
            <pre>
              {[error, ...failures, ...answerProblems]
                .filter((line) => line !== null)
                .join("\n\n")}
            </pre>
          </details>
        )}
        <p className="story-hint">{t("editor:scriptPanel.boardEditScope")}</p>
      </section>

      {proposal !== null && (
        <BoardProposal
          busy={accepting}
          onAccept={() => void accept()}
          onCancel={cancel}
          proposal={proposal}
          stale={stale}
        />
      )}

      {chapter !== undefined && (
        <>
          <div className="story-step-bar">
            <label className="story-model">
              <span className="story-hint">
                {t("story:storyboard.granularityDefault")}
              </span>
              <select
                aria-label={t("story:storyboard.granularityDefault")}
                data-testid="script-board-granularity"
                onChange={(event) =>
                  writeGranularity(event.target.value as StoryShotGranularity)
                }
                value={story.shotGranularity}
              >
                <option value="act">
                  {t("story:storyboard.granularity_act")}
                </option>
                <option value="keyframe">
                  {t("story:storyboard.granularity_keyframe")}
                </option>
              </select>
            </label>
            <StepConfirm
              goStep={() => undefined}
              step="storyboard"
              story={story}
            />
          </div>
          <ol className="story-acts script-board-acts">
            {chapter.acts.map((act, index) => {
              const busy = busyIn(places, chapter.id, act);
              return (
                <Fragment key={act.id}>
                  <li className="story-insert">
                    <span className="story-insert-actions">
                      <button
                        data-testid={`script-board-act-insert-${index}`}
                        onClick={() => insertAct(index)}
                        type="button"
                      >
                        {t("story:storyboard.insertAct")}
                      </button>
                      {index > 0 &&
                        chapter.acts[index - 1]?.transition === undefined &&
                        act.transition === undefined && (
                          <>
                            <button
                              data-testid={`script-board-act-merge-${index}`}
                              onClick={() =>
                                mergeActsAt(story, chapter.id, index, canvasId)
                              }
                              type="button"
                            >
                              {t("story:storyboard.mergeActs")}
                            </button>
                            <button
                              data-testid={`script-board-act-transition-${index}`}
                              onClick={() =>
                                addTransitionAt(
                                  story,
                                  chapter.id,
                                  index,
                                  canvasId,
                                )
                              }
                              type="button"
                            >
                              {t("story:storyboard.addTransition")}
                            </button>
                          </>
                        )}
                    </span>
                  </li>
                  {act.transition !== undefined ? (
                    <TransitionCard
                      act={act}
                      chapter={chapter}
                      index={index}
                      productionCanvasId={canvasId}
                      runs={actRuns(jobs, chapter.id, act.id)}
                      story={story}
                      videoBusy={busy.video}
                    />
                  ) : (
                    <ActCard
                      act={act}
                      busyClips={busy.clips}
                      busyKeyframes={busy.frames}
                      busyLines={busy.lines}
                      chapterId={chapter.id}
                      clipPromptDrifted={actVideoPromptDrifted(
                        story,
                        chapter.id,
                        act,
                        snapshots,
                      )}
                      driftedFrames={driftedFrames}
                      guesses={guesses.get(act.id) ?? []}
                      index={index}
                      last={index === chapter.acts.length - 1}
                      musicBusy={busy.music}
                      onPlan={() => void planActs(act.id)}
                      planDisabled={proposal !== null || boarding !== null}
                      planScope={t("editor:scriptPanel.actPlanOneScope")}
                      productionCanvasId={canvasId}
                      runs={actRuns(jobs, chapter.id, act.id)}
                      story={story}
                      videoBusy={busy.video}
                      voiceBusy={busy.voice}
                    />
                  )}
                </Fragment>
              );
            })}
            <li className="story-insert">
              <span className="story-insert-actions">
                <button
                  data-testid={`script-board-act-insert-${chapter.acts.length}`}
                  onClick={() => insertAct(chapter.acts.length)}
                  type="button"
                >
                  {t("story:storyboard.insertAct")}
                </button>
              </span>
            </li>
          </ol>
        </>
      )}
    </div>
  );
}

/** Per-leaf running state, derived from job records rather than mirrored in React. */
function busyIn(
  places: Map<string, PlaceBusy>,
  chapterId: string,
  act: StoryAct,
): {
  frames: Map<string, PlaceBusy>;
  clips: Map<string, PlaceBusy>;
  lines: Map<string, PlaceBusy>;
  video: PlaceBusy | undefined;
  voice: PlaceBusy | undefined;
  music: PlaceBusy | undefined;
} {
  const frames = new Map<string, PlaceBusy>();
  const clips = new Map<string, PlaceBusy>();
  const lines = new Map<string, PlaceBusy>();
  for (const keyframe of act.keyframes) {
    const frame = places.get(
      targetKey({
        kind: "keyframe",
        chapterId,
        actId: act.id,
        keyframeId: keyframe.id,
      }),
    );
    if (frame !== undefined) frames.set(keyframe.id, frame);
    const clip = places.get(
      targetKey({
        kind: "keyframeVideo",
        chapterId,
        actId: act.id,
        keyframeId: keyframe.id,
      }),
    );
    if (clip !== undefined) clips.set(keyframe.id, clip);
    for (const line of keyframe.dialogue) {
      const busy = places.get(
        targetKey({
          kind: "lineVoice",
          chapterId,
          actId: act.id,
          keyframeId: keyframe.id,
          lineId: line.id,
        }),
      );
      if (busy !== undefined) lines.set(line.id, busy);
    }
  }
  return {
    frames,
    clips,
    lines,
    video: places.get(
      targetKey({ kind: "actVideo", chapterId, actId: act.id }),
    ),
    voice: places.get(
      targetKey({ kind: "actVoice", chapterId, actId: act.id }),
    ),
    music: places.get(
      targetKey({ kind: "actMusic", chapterId, actId: act.id }),
    ),
  };
}
