import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoryJobRecord } from "../../../api/story";
import {
  MAX_CHAPTERS_PER_STORY,
  MAX_TOTAL_DURATION_MS,
  MIN_TOTAL_DURATION_MS,
  chapterOutlineAhead,
  chapterRevision,
  createChapter,
  reviseChapter,
  type StoryChapter,
  type StoryDocument,
} from "../../../shared/domain";
import { ConfirmDialog } from "../../story/components/ConfirmDialog";
import { planChapterRewrite } from "../../story/jobs/plan";
import {
  boardRuns,
  pieceRunning,
  useStoryJobStore,
} from "../../story/stores/storyJobStore";
import { pendingRevision, revisionRuns } from "../../story/jobs/revision";
import { useField } from "../../story/panels/useField";
import { execute } from "../commands/execute";
import { useAppStore } from "../stores/appStore";

function clampDuration(ms: number): number {
  return Math.min(MAX_TOTAL_DURATION_MS, Math.max(MIN_TOTAL_DURATION_MS, ms));
}

/** Native chapter editing: no storyboard or element controls belong to C05. */
export function ScriptChapters({
  story,
  jobs,
}: {
  story: StoryDocument;
  jobs: StoryJobRecord[];
}) {
  const { t } = useTranslation();
  const [deleting, setDeleting] = useState<number | null>(null);

  const writeTable = (
    chapters: StoryChapter[],
    label = "story:history.chapters",
  ) => {
    execute(t(label), [
      { type: "setStoryChapters", storyId: story.id, chapters },
    ]);
  };

  const insertAfter = (index: number) => {
    if (story.chapters.length >= MAX_CHAPTERS_PER_STORY) {
      useAppStore
        .getState()
        .pushToast(
          "info",
          t("story:outline.chapterLimit", { max: MAX_CHAPTERS_PER_STORY }),
        );
      return;
    }
    const before = story.chapters[index];
    const chapter = {
      ...createChapter(""),
      targetDurationMs: clampDuration(
        before !== undefined && before.targetDurationMs > 0
          ? before.targetDurationMs
          : story.brief.chapterMs,
      ),
    };
    writeTable([
      ...story.chapters.slice(0, index + 1),
      chapter,
      ...story.chapters.slice(index + 1),
    ]);
  };

  const move = (index: number, by: -1 | 1) => {
    const destination = index + by;
    if (destination < 0 || destination >= story.chapters.length) return;
    const chapters = [...story.chapters];
    const [chapter] = chapters.splice(index, 1);
    if (chapter === undefined) return;
    chapters.splice(destination, 0, chapter);
    writeTable(chapters);
  };

  const remove = () => {
    if (deleting === null) return;
    writeTable(story.chapters.filter((_, index) => index !== deleting));
    setDeleting(null);
  };

  return (
    <>
      <ol
        className="story-chapters script-chapters"
        data-testid="script-chapters"
      >
        {story.chapters.map((chapter, index) => (
          <CanvasChapter
            chapter={chapter}
            index={index}
            jobs={jobs}
            key={chapter.id}
            onDelete={() => setDeleting(index)}
            onInsert={() => insertAfter(index)}
            onMove={(by) => move(index, by)}
            story={story}
            write={(next, label) => writeTable(next, label)}
          />
        ))}
      </ol>
      {deleting !== null && story.chapters[deleting] !== undefined && (
        <ConfirmDialog
          body={t("story:outline.deleteBody", {
            number: deleting + 1,
            title:
              story.chapters[deleting]!.title.trim() ||
              t("story:outline.untitled", { number: deleting + 1 }),
          })}
          confirm={t("story:outline.deleteConfirm")}
          note={
            story.chapters[deleting]!.acts.length > 0
              ? t("story:outline.deleteActs", {
                  acts: story.chapters[deleting]!.acts.length,
                })
              : undefined
          }
          onCancel={() => setDeleting(null)}
          onConfirm={remove}
          testId="delete-chapter"
          title={t("story:outline.deleteTitle")}
        />
      )}
    </>
  );
}

function CanvasChapter({
  story,
  chapter,
  index,
  jobs,
  onInsert,
  onDelete,
  onMove,
  write,
}: {
  story: StoryDocument;
  chapter: StoryChapter;
  index: number;
  jobs: StoryJobRecord[];
  onInsert: () => void;
  onDelete: () => void;
  onMove: (by: -1 | 1) => void;
  write: (chapters: StoryChapter[], label?: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{
    title: string;
    synopsis: string;
  } | null>(null);
  const boarded = chapter.acts.length > 0;
  const locked = chapter.outlineLocked === true;
  const gated = boarded || locked;
  const editing = draft !== null;
  const busy =
    boardRuns(jobs, chapter.id).length > 0 ||
    revisionRuns(jobs, chapter.id).length > 0 ||
    pendingRevision(jobs, chapter.id) !== undefined;
  const redoBusy = pieceRunning(jobs, `outline:rewrite:${index + 1}`);

  const writeChapter = (next: StoryChapter, label?: string) => {
    write(
      story.chapters.map((held, at) => (at === index ? next : held)),
      label,
    );
  };
  const title = useField(chapter.title, (value) => {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === chapter.title) return;
    writeChapter(
      reviseChapter(chapter, {
        title: trimmed,
        synopsis: chapter.synopsis,
      }),
    );
  });
  const content = useField(chapter.synopsis, (value) => {
    if (value === chapter.synopsis) return;
    writeChapter(
      reviseChapter(chapter, {
        title: chapter.title,
        synopsis: value,
      }),
    );
  });

  const confirmEdit = () => {
    if (draft === null) return;
    const nextTitle = draft.title.trim() || chapter.title;
    writeChapter(
      {
        ...reviseChapter(chapter, {
          title: nextTitle,
          synopsis: draft.synopsis,
        }),
        outlineLocked: true,
      },
      "story:history.reviseChapter",
    );
    setDraft(null);
  };
  const titleValue = draft?.title ?? title.value;
  const contentValue = draft?.synopsis ?? content.value;
  const manuscript = story.brief.sourceSplit === true;
  const minutes = Math.round((chapter.targetDurationMs / 60_000) * 10) / 10;

  return (
    <li
      className={`story-chapter${locked ? " is-confirmed" : ""}`}
      data-testid={`script-chapter-${index}`}
    >
      <div className="story-chapter-head">
        <span className="story-chapter-index">{index + 1}</span>
        <input
          aria-label={t("story:outline.title")}
          className="story-chapter-title"
          data-testid={`script-chapter-title-${index}`}
          maxLength={60}
          onBlur={() => {
            if (draft === null) title.commit();
          }}
          onChange={(event) => {
            if (draft === null) title.set(event.target.value);
            else setDraft({ ...draft, title: event.target.value });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (draft === null) title.commit();
              else confirmEdit();
            }
          }}
          readOnly={gated && !editing}
          value={titleValue}
        />
        <span
          className={`story-chapter-version${chapterOutlineAhead(chapter) ? " is-behind" : ""}`}
          data-testid={`script-chapter-version-${index}`}
        >
          {t("story:outline.version", { revision: chapterRevision(chapter) })}
          {chapterOutlineAhead(chapter)
            ? ` · ${t("story:outline.versionBehind", {
                board: chapter.boardRevision ?? 0,
              })}`
            : ""}
          {locked ? ` · ${t("story:outline.locked")}` : ""}
        </span>
      </div>
      <textarea
        aria-label={t(
          manuscript ? "story:outline.chapterSource" : "story:outline.synopsis",
        )}
        className="story-chapter-synopsis"
        data-testid={`script-chapter-synopsis-${index}`}
        maxLength={manuscript ? undefined : 2000}
        onBlur={() => {
          if (draft === null) content.commit();
        }}
        onChange={(event) => {
          if (draft === null) content.set(event.target.value);
          else setDraft({ ...draft, synopsis: event.target.value });
        }}
        readOnly={gated && !editing}
        rows={manuscript ? 6 : 3}
        value={contentValue}
      />
      {editing && gated && (
        <span
          className="story-hint"
          data-testid={`script-chapter-edit-hint-${index}`}
        >
          {t("story:outline.editBoardHint")}
        </span>
      )}
      <div className="story-chapter-foot">
        <label className="story-stepper">
          <span className="sr-only">{t("story:outline.duration")}</span>
          <input
            aria-label={t("story:outline.duration")}
            data-testid={`script-chapter-duration-${index}`}
            max={MAX_TOTAL_DURATION_MS / 60_000}
            min={MIN_TOTAL_DURATION_MS / 60_000}
            onChange={(event) => {
              const value = Number(event.target.value);
              if (Number.isFinite(value)) {
                writeChapter({
                  ...chapter,
                  targetDurationMs: clampDuration(value * 60_000),
                });
              }
            }}
            step={0.5}
            type="number"
            value={minutes}
          />
          <span className="story-stepper-unit">
            {t("story:outline.minutes")}
          </span>
        </label>
        <span className="story-chapter-actions">
          <button
            aria-label={t("editor:scriptPanel.moveEarlier")}
            data-testid={`script-chapter-earlier-${index}`}
            disabled={index === 0 || editing}
            onClick={() => onMove(-1)}
            type="button"
          >
            ↑
          </button>
          <button
            aria-label={t("editor:scriptPanel.moveLater")}
            data-testid={`script-chapter-later-${index}`}
            disabled={index === story.chapters.length - 1 || editing}
            onClick={() => onMove(1)}
            type="button"
          >
            ↓
          </button>
          {editing ? (
            <>
              <button
                className="link"
                data-testid={`script-chapter-cancel-${index}`}
                onClick={() => setDraft(null)}
                type="button"
              >
                {t("story:outline.cancelEdit")}
              </button>
              <button
                className="primary"
                data-testid={`script-chapter-confirm-${index}`}
                onClick={confirmEdit}
                type="button"
              >
                {t("story:outline.confirmEdit")}
              </button>
            </>
          ) : (
            gated && (
              <button
                className="link"
                data-testid={`script-chapter-edit-${index}`}
                disabled={busy}
                onClick={() =>
                  setDraft({ title: chapter.title, synopsis: chapter.synopsis })
                }
                title={t("story:outline.editHint")}
                type="button"
              >
                {t("story:outline.edit")}
              </button>
            )
          )}
          {!manuscript && (
            <button
              className="link"
              data-testid={`script-chapter-redo-${index}`}
              disabled={redoBusy || editing}
              onClick={() => {
                const item = planChapterRewrite(story, index);
                if (item !== undefined) {
                  void useStoryJobStore
                    .getState()
                    .start(story.id, "outline", [item]);
                }
              }}
              title={t("editor:scriptPanel.redoScope")}
              type="button"
            >
              {t("story:outline.redo")}
            </button>
          )}
          <button
            className="link"
            data-testid={`script-chapter-insert-${index}`}
            disabled={
              editing || story.chapters.length >= MAX_CHAPTERS_PER_STORY
            }
            onClick={onInsert}
            type="button"
          >
            {t("story:outline.insertChapter")}
          </button>
          <button
            className="link"
            data-testid={`script-chapter-delete-${index}`}
            disabled={editing}
            onClick={onDelete}
            type="button"
          >
            {t("story:outline.deleteChapter")}
          </button>
        </span>
      </div>
    </li>
  );
}
