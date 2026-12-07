import { useTranslation } from "react-i18next";
import type { StoryChapter } from "../../../shared/domain/types";
import { formatDuration } from "../../../shared/domain";
import { diffChapters, type CanvasOutlineProposal } from "./scriptOutline";

function ChapterText({
  chapter,
  before,
}: {
  chapter: StoryChapter;
  before: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="script-diff-text">
      <strong>
        {before
          ? t("editor:scriptPanel.diffBefore")
          : t("editor:scriptPanel.diffAfter")}
      </strong>
      <span>{chapter.title || t("editor:scriptPanel.untitled")}</span>
      <p>{chapter.synopsis}</p>
      <small>{formatDuration(chapter.targetDurationMs)}</small>
    </div>
  );
}

/** The generated table remains a proposal until this inline diff is accepted. */
export function ScriptOutlineProposal({
  proposal,
  busy,
  onAccept,
  onCancel,
}: {
  proposal: CanvasOutlineProposal;
  busy: boolean;
  onAccept: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const diff = diffChapters(proposal.story.chapters, proposal.chapters);
  const count = (kind: "added" | "modified" | "deleted") =>
    diff.filter((entry) => entry.kind === kind).length;
  return (
    <section
      aria-label={t("editor:scriptPanel.previewTitle")}
      className="script-outline-preview"
      data-testid="script-outline-preview"
    >
      <h4>{t("editor:scriptPanel.previewTitle")}</h4>
      <p className="story-hint" data-testid="script-outline-diff-summary">
        {t("editor:scriptPanel.diffSummary", {
          added: count("added"),
          modified: count("modified"),
          deleted: count("deleted"),
        })}
      </p>
      {diff.length === 0 && (
        <p className="story-hint">{t("editor:scriptPanel.diffNone")}</p>
      )}
      <ol className="script-outline-diff">
        {diff.map((entry) => (
          <li
            className={`script-diff-${entry.kind}`}
            data-testid={`script-outline-diff-${entry.kind}-${entry.index}`}
            key={`${entry.kind}:${entry.id}`}
          >
            <strong>
              {t(`editor:scriptPanel.diff.${entry.kind}`, {
                number: entry.index + 1,
              })}
            </strong>
            <div className="script-diff-columns">
              {entry.before !== undefined && (
                <ChapterText before chapter={entry.before} />
              )}
              {entry.after !== undefined && (
                <ChapterText before={false} chapter={entry.after} />
              )}
            </div>
          </li>
        ))}
      </ol>
      {proposal.notes.length > 0 && (
        <details className="script-proposal-notes">
          <summary>{t("editor:scriptPanel.previewNotes")}</summary>
          <pre>{proposal.notes.join("\n")}</pre>
        </details>
      )}
      <div className="dialog-actions">
        <button
          data-testid="script-outline-cancel"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          {t("editor:scriptPanel.previewCancel")}
        </button>
        <button
          className="primary"
          data-testid="script-outline-accept"
          disabled={busy || diff.length === 0}
          onClick={onAccept}
          type="button"
        >
          {busy
            ? t("editor:scriptPanel.previewAccepting")
            : t("editor:scriptPanel.previewAccept")}
        </button>
      </div>
    </section>
  );
}
