import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ASPECT_LABELS,
  MAX_CHAPTERS_PER_STORY,
  MAX_CHAPTER_MS,
  MAX_TOTAL_DURATION_MS,
  MIN_CHAPTER_MS,
  MIN_TOTAL_DURATION_MS,
  STORY_ASPECTS,
  STORY_IDEA_MAX,
  STORY_NAME_MAX,
  defaultChapterCount,
  type StoryAspect,
  type StoryBriefPatch,
  type StoryId,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { StepConfirm } from "../../story/components/StepConfirm";
import { StoryModelPicks } from "../../story/components/StoryModelPicks";
import { planOutline, storySplitChars } from "../../story/jobs/plan";
import { SplitCancelled, runManuscriptSplit } from "../../story/jobs/split";
import { readTextAsset } from "../../story/readText";
import { Dropzone } from "../../story/steps/StorySource";
import { importStorySource } from "../../story/steps/sourceImport";
import {
  kindJob,
  useStoryJobs,
  useStoryJobStore,
} from "../../story/stores/storyJobStore";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";
import { useProjectStore } from "../stores/projectStore";
import { ScriptChapters } from "./ScriptChapters";
import { ScriptOutlineProposal } from "./ScriptOutlineProposal";
import { ScriptElements } from "./ScriptElements";
import { ScriptStoryboard } from "./ScriptStoryboard";
import {
  acceptCanvasOutlineProposal,
  dismissCanvasOutlineProposal,
  outlineProposalFromJob,
  outlineProposalFromManuscript,
  type CanvasOutlineProposal,
} from "./scriptOutline";

/** A field commits on leaving it, and on unmount so a selection change saves it. */
function AutoField({
  label,
  value,
  onCommit,
  maxLength,
  multiline = false,
  type = "text",
  min,
  max,
  step,
}: {
  label: string;
  value: string;
  onCommit: (value: string) => boolean;
  maxLength?: number;
  multiline?: boolean;
  type?: "text" | "number";
  min?: number;
  max?: number;
  step?: number;
}) {
  const [draft, setDraft] = useState(value);
  const held = useRef({ draft, committed: value, onCommit });
  held.current = { draft, committed: value, onCommit };

  useEffect(() => setDraft(value), [value]);

  const commit = () => {
    const current = held.current;
    if (current.draft === current.committed) return true;
    const applied = current.onCommit(current.draft);
    if (!applied) setDraft(current.committed);
    return applied;
  };

  useEffect(() => {
    return () => {
      const current = held.current;
      if (current.draft !== current.committed) {
        current.onCommit(current.draft);
      }
    };
  }, []);

  const shared = {
    "aria-label": label,
    maxLength,
    onBlur: commit,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => setDraft(event.target.value),
    onKeyDown: (
      event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      if (event.key === "Escape") setDraft(held.current.committed);
      if (!multiline && event.key === "Enter") {
        event.preventDefault();
        event.currentTarget.blur();
      }
    },
    value: draft,
  };
  return (
    <label className="dialog-field">
      <span>{label}</span>
      {multiline ? (
        <textarea {...shared} rows={6} />
      ) : (
        <input {...shared} max={max} min={min} step={step} type={type} />
      )}
    </label>
  );
}

function patchBrief(storyId: StoryId, patch: StoryBriefPatch): boolean {
  return (
    execute(i18n.t("story:history.brief"), [
      { type: "updateStoryBrief", storyId, patch },
    ]) !== null
  );
}

function stayOnCanvas(): void {
  // Confirming a canvas step must never navigate into StoryPage.
}

function messageOf(problem: unknown): string {
  return problem instanceof Error ? problem.message : String(problem);
}

/** The complete C05 script flow, native to a production canvas. */
export function ScriptPanel({
  storyId,
  canvasId,
}: {
  storyId: StoryId;
  canvasId: string;
}) {
  const { t } = useTranslation();
  const story = useProjectStore((state) =>
    state.moka?.stories?.find((held) => held.id === storyId),
  );
  const jobs = useStoryJobs(storyId);
  const [area, setArea] = useState<"script" | "elements" | "storyboard">(
    "script",
  );
  const writing = kindJob(jobs, "outline");
  const jobError = useStoryJobStore((state) => state.error);
  const [wanted, setWanted] = useState(() =>
    defaultChapterCount(
      story?.brief.totalDurationMs ?? 180_000,
      story?.brief.chapterMs ?? 60_000,
    ),
  );
  const [proposal, setProposal] = useState<CanvasOutlineProposal | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [accepting, setAccepting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [sourceText, setSourceText] = useState<string | null>(null);
  const [splitting, setSplitting] = useState(false);
  const [splitPart, setSplitPart] = useState(0);
  const [splitFound, setSplitFound] = useState(0);
  const [splitError, setSplitError] = useState<string | null>(null);

  useEffect(() => {
    setArea("script");
    setProposal(null);
    setDismissed(new Set());
    setSourceText(null);
    setSplitError(null);
  }, [storyId]);

  // A completed answer found without StoryPage is collected into exactly one
  // local proposal. Dismissal is remembered until the record's read marker lands.
  useEffect(() => {
    if (story === undefined || proposal !== null) return;
    for (const record of jobs) {
      if (dismissed.has(record.id)) continue;
      const next = outlineProposalFromJob(story, record);
      if (next !== null) {
        setProposal(next);
        return;
      }
    }
  }, [dismissed, jobs, proposal, story]);

  if (!story) {
    return (
      <section className="inspector-section" data-testid="script-panel">
        <p className="inspector-error">{t("editor:scriptPanel.missing")}</p>
      </section>
    );
  }

  const rename = (value: string) => {
    const name = value.trim();
    if (!name) return false;
    if (name === story.name) return true;
    return (
      execute(t("story:history.rename"), [
        { type: "renameStory", storyId: story.id, name },
      ]) !== null
    );
  };
  const minutes = (value: string, current: number) => {
    if (value.trim() === "") return current;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed * 60_000) : current;
  };
  const writeMinutes = (
    value: string,
    key: "totalDurationMs" | "chapterMs",
  ) => {
    const current = story.brief[key];
    const next = minutes(value, current);
    if (value.trim() === "" || !Number.isFinite(Number(value))) return false;
    if (next === current) return true;
    return patchBrief(story.id, { [key]: next });
  };
  const currentStory = () =>
    useProjectStore
      .getState()
      .moka?.stories?.find((held) => held.id === story.id) ?? story;

  const generate = (mode: "generate" | "continue" | "adapt") => {
    setSplitError(null);
    const held = currentStory();
    const chapters =
      mode === "continue"
        ? held.chapters.length + 1
        : mode === "adapt"
          ? Math.max(1, held.chapters.length)
          : wanted;
    void useStoryJobStore
      .getState()
      .start(held.id, "outline", planOutline(held, { chapters, mode }));
  };

  const split = async () => {
    const held = currentStory();
    const sourceId = held.brief.sourceAssetId;
    if (sourceId === undefined) {
      setSplitError(t("story:outline.splitNoSource"));
      return;
    }
    setSplitError(null);
    setSplitting(true);
    setSplitPart(1);
    setSplitFound(0);
    try {
      const text = sourceText ?? (await readTextAsset(sourceId));
      setSourceText(text);
      const cut = await runManuscriptSplit(held, text, {
        budget: storySplitChars(),
        onProgress: ({ part, chapters: found }) => {
          setSplitPart(part);
          setSplitFound(found);
        },
      });
      setProposal(outlineProposalFromManuscript(currentStory(), cut));
    } catch (problem) {
      if (problem instanceof SplitCancelled) return;
      const reason = messageOf(problem);
      setSplitError(reason);
      useAppStore.getState().pushToast("error", reason);
    } finally {
      setSplitting(false);
      setSplitPart(0);
    }
  };

  const accept = async () => {
    if (proposal === null) return;
    setAccepting(true);
    try {
      if (await acceptCanvasOutlineProposal(proposal, canvasId)) {
        setProposal(null);
      }
    } finally {
      setAccepting(false);
    }
  };
  const cancel = () => {
    if (proposal === null) return;
    const held = proposal;
    if (held.kind === "job") {
      setDismissed((known) => new Set(known).add(held.jobId));
    }
    setProposal(null);
    void dismissCanvasOutlineProposal(held);
  };

  const busy =
    writing !== null ||
    uploading ||
    splitting ||
    accepting ||
    proposal !== null;
  const sourceId = story.brief.sourceAssetId;
  const sourceName = story.brief.sourceName;

  return (
    <section
      className="inspector-section script-panel"
      data-testid="script-panel"
    >
      <h3>{t("editor:scriptPanel.title")}</h3>
      <div
        aria-label={t("editor:scriptPanel.areas")}
        className="story-chips script-panel-areas"
        role="tablist"
      >
        <button
          aria-selected={area === "script"}
          className={`story-choice${area === "script" ? " is-on" : ""}`}
          data-testid="script-area-script"
          onClick={() => setArea("script")}
          role="tab"
          type="button"
        >
          {t("editor:scriptPanel.scriptArea")}
        </button>
        <button
          aria-selected={area === "elements"}
          className={`story-choice${area === "elements" ? " is-on" : ""}`}
          data-testid="script-area-elements"
          onClick={() => setArea("elements")}
          role="tab"
          type="button"
        >
          {t("editor:scriptPanel.elementsArea", {
            count: story.elements.length,
          })}
        </button>
        <button
          aria-selected={area === "storyboard"}
          className={`story-choice${area === "storyboard" ? " is-on" : ""}`}
          data-testid="script-area-storyboard"
          onClick={() => setArea("storyboard")}
          role="tab"
          type="button"
        >
          {t("editor:scriptPanel.storyboardArea")}
        </button>
      </div>
      <div hidden={area !== "script"} data-testid="script-area-body">
        {story.chapters.length === 0 && (
          <p className="inspector-empty" data-testid="script-empty">
            {t("editor:scriptPanel.empty")}
          </p>
        )}
        <AutoField
          label={t("editor:scriptPanel.name")}
          maxLength={STORY_NAME_MAX}
          onCommit={rename}
          value={story.name}
        />
        <AutoField
          label={t("editor:scriptPanel.idea")}
          maxLength={STORY_IDEA_MAX}
          multiline
          onCommit={(idea) =>
            idea === story.brief.idea || patchBrief(story.id, { idea })
          }
          value={story.brief.idea}
        />
        <div className="settings-columns">
          <AutoField
            label={t("editor:scriptPanel.totalDuration")}
            max={MAX_TOTAL_DURATION_MS / 60_000}
            min={MIN_TOTAL_DURATION_MS / 60_000}
            onCommit={(value) => writeMinutes(value, "totalDurationMs")}
            step={0.5}
            type="number"
            value={String(story.brief.totalDurationMs / 60_000)}
          />
          <AutoField
            label={t("editor:scriptPanel.chapterDuration")}
            max={MAX_CHAPTER_MS / 60_000}
            min={MIN_CHAPTER_MS / 60_000}
            onCommit={(value) => writeMinutes(value, "chapterMs")}
            step={0.5}
            type="number"
            value={String(story.brief.chapterMs / 60_000)}
          />
        </div>
        <label className="dialog-field">
          <span>{t("editor:scriptPanel.aspect")}</span>
          <select
            aria-label={t("editor:scriptPanel.aspect")}
            onChange={(event) =>
              patchBrief(story.id, {
                aspect: event.target.value as StoryAspect,
              })
            }
            value={story.brief.aspect}
          >
            {STORY_ASPECTS.map((aspect) => (
              <option key={aspect} value={aspect}>
                {t(ASPECT_LABELS[aspect])}
              </option>
            ))}
          </select>
        </label>
        <AutoField
          label={t("editor:scriptPanel.genre")}
          maxLength={40}
          onCommit={(genre) =>
            genre === story.brief.genre || patchBrief(story.id, { genre })
          }
          value={story.brief.genre}
        />
        <AutoField
          label={t("editor:scriptPanel.style")}
          maxLength={60}
          onCommit={(style) =>
            style === story.brief.style || patchBrief(story.id, { style })
          }
          value={story.brief.style}
        />

        <section
          className="script-source"
          aria-label={t("editor:scriptPanel.source")}
        >
          <h4>{t("editor:scriptPanel.source")}</h4>
          {sourceId === undefined ? (
            <Dropzone
              busy={uploading}
              onFile={(file) => {
                setUploading(true);
                void importStorySource(story.id, file)
                  .then((filed) => {
                    if (filed !== null) setSourceText(filed.text);
                  })
                  .finally(() => setUploading(false));
              }}
            />
          ) : (
            <div className="story-source" data-testid="script-source">
              <div className="story-source-line">
                <span className="story-source-name">
                  {sourceName ?? t("story:idea.sourceUnnamed")}
                </span>
                {sourceText !== null && (
                  <span className="story-source-size">
                    {t("story:idea.sourceChars", { count: sourceText.length })}
                  </span>
                )}
                <button
                  className="link"
                  data-testid="script-source-remove"
                  onClick={() => {
                    setSourceText(null);
                    patchBrief(story.id, {
                      sourceAssetId: null,
                      sourceName: null,
                      sourceSplit: null,
                    });
                  }}
                  type="button"
                >
                  {t("story:idea.removeSource")}
                </button>
              </div>
            </div>
          )}
          <div className="story-step-bar">
            <span className="story-hint">
              {t("editor:scriptPanel.ideaConfirmHint")}
            </span>
            <StepConfirm goStep={stayOnCanvas} step="idea" story={story} />
          </div>
        </section>

        <section
          className="script-generation"
          aria-label={t("editor:scriptPanel.generation")}
        >
          <h4>{t("editor:scriptPanel.generation")}</h4>
          <StoryModelPicks places={["text"]} />
          <label className="dialog-field script-chapter-count">
            <span>{t("story:outline.chapters")}</span>
            <input
              aria-label={t("story:outline.chapters")}
              data-testid="script-outline-chapters"
              max={MAX_CHAPTERS_PER_STORY}
              min={1}
              onChange={(event) => {
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value)) {
                  setWanted(
                    Math.min(MAX_CHAPTERS_PER_STORY, Math.max(1, value)),
                  );
                }
              }}
              type="number"
              value={wanted}
            />
          </label>
          <div className="script-generation-actions">
            <button
              className={story.chapters.length === 0 ? "primary" : undefined}
              data-testid="script-generate-outline"
              disabled={busy}
              onClick={() => generate("generate")}
              type="button"
            >
              {t("editor:scriptPanel.generate")}
            </button>
            <span className="story-hint" data-testid="script-generate-scope">
              {t("editor:scriptPanel.generateScope", { count: wanted })}
            </span>
            <button
              data-testid="script-continue-outline"
              disabled={busy || story.chapters.length >= MAX_CHAPTERS_PER_STORY}
              onClick={() => generate("continue")}
              type="button"
            >
              {t("editor:scriptPanel.continue")}
            </button>
            <span className="story-hint" data-testid="script-continue-scope">
              {t("editor:scriptPanel.continueScope", {
                count: story.chapters.length + 1,
              })}
            </span>
            <button
              data-testid="script-adapt-outline"
              disabled={busy || story.chapters.length === 0}
              onClick={() => generate("adapt")}
              type="button"
            >
              {t("editor:scriptPanel.adapt")}
            </button>
            <span className="story-hint" data-testid="script-adapt-scope">
              {t("editor:scriptPanel.adaptScope", {
                count: story.chapters.length,
              })}
            </span>
            <button
              data-testid="script-split-manuscript"
              disabled={busy || sourceId === undefined}
              onClick={() => void split()}
              type="button"
            >
              {splitting
                ? t("story:outline.splittingButton", { part: splitPart })
                : t("editor:scriptPanel.split")}
            </button>
            <span className="story-hint" data-testid="script-split-scope">
              {t("editor:scriptPanel.splitScope")}
            </span>
          </div>
          {splitting && (
            <p
              className="story-hint"
              data-testid="script-splitting"
              role="status"
            >
              {t("story:outline.splitting", {
                part: splitPart,
                found: splitFound,
              })}
            </p>
          )}
          {writing !== null && (
            <div
              className="story-running"
              data-testid="script-outline-running"
              role="status"
            >
              <span>
                {t("story:jobs.busy", {
                  done: writing.items.filter(
                    (item) =>
                      item.status !== "queued" && item.status !== "running",
                  ).length,
                  total: writing.items.length,
                })}
              </span>
              <button
                className="link"
                data-testid="script-outline-stop"
                onClick={() =>
                  void useStoryJobStore.getState().cancel(writing.id)
                }
                type="button"
              >
                {t("story:outline.cancel")}
              </button>
            </div>
          )}
          {(splitError !== null || jobError !== null) && (
            <details
              className="script-error"
              data-testid="script-outline-error"
              open
            >
              <summary>{t("editor:scriptPanel.generationError")}</summary>
              <pre>{splitError ?? jobError}</pre>
            </details>
          )}
        </section>

        {proposal !== null && (
          <ScriptOutlineProposal
            busy={accepting}
            onAccept={() => void accept()}
            onCancel={cancel}
            proposal={proposal}
          />
        )}

        <ScriptChapters jobs={jobs} story={story} />
        <div className="story-step-bar script-outline-confirm">
          <span className="story-hint">
            {t("editor:scriptPanel.outlineConfirmHint")}
          </span>
          <StepConfirm
            goStep={stayOnCanvas}
            settle={(held) =>
              held.chapters.every((chapter) => chapter.outlineLocked === true)
                ? []
                : [
                    {
                      type: "setStoryChapters",
                      storyId: story.id,
                      chapters: held.chapters.map((chapter) => ({
                        ...chapter,
                        outlineLocked: true,
                      })),
                    },
                  ]
            }
            step="outline"
            story={story}
          />
        </div>
      </div>
      <div hidden={area !== "elements"} data-testid="script-elements-area-body">
        <ScriptElements canvasId={canvasId} story={story} />
      </div>
      <div
        hidden={area !== "storyboard"}
        data-testid="script-storyboard-area-body"
      >
        <ScriptStoryboard canvasId={canvasId} jobs={jobs} story={story} />
      </div>
    </section>
  );
}
