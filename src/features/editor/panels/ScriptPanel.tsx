import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ASPECT_LABELS,
  MAX_CHAPTER_MS,
  MAX_TOTAL_DURATION_MS,
  MIN_CHAPTER_MS,
  MIN_TOTAL_DURATION_MS,
  STORY_ASPECTS,
  STORY_IDEA_MAX,
  STORY_NAME_MAX,
  type StoryAspect,
  type StoryBriefPatch,
  type StoryId,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";
import { execute } from "../commands/execute";
import { useProjectStore } from "../stores/projectStore";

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

/**
 * The native script editor keeps the premise and brief on the story document.
 * Every accepted edit goes straight through document commands and autosaves.
 */
export function ScriptPanel({ storyId }: { storyId: StoryId }) {
  const { t } = useTranslation();
  const story = useProjectStore((state) =>
    state.moka?.stories?.find((held) => held.id === storyId),
  );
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

  return (
    <section
      className="inspector-section script-panel"
      data-testid="script-panel"
    >
      <h3>{t("editor:scriptPanel.title")}</h3>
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
    </section>
  );
}
