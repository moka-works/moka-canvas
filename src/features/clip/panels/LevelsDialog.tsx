import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LevelReport } from "../api";
import { clipApi } from "../api";
import { execute } from "../../editor/commands/execute";
import { useProjectStore } from "../../editor/stores/projectStore";
import { useClipStore } from "../stores/clipStore";

const LEVELS_EVENT = "moka:clip-levels";

/** Asks the room to measure the chosen clips and offer their gains. */
export function openLevelsDialog(): void {
  window.dispatchEvent(new Event(LEVELS_EVENT));
}

/**
 * The loudness suggestions, and the one press that applies them.
 *
 * Measuring is a read: nothing changes until Apply, which writes every gain as
 * one `updateClips` step. A failure on one clip is shown beside the others
 * rather than hiding the whole answer.
 */
export function LevelsDialog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<LevelReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const close = () => {
    abort.current?.abort();
    abort.current = null;
    setOpen(false);
    setBusy(false);
    setReport(null);
    setError(null);
  };

  useEffect(() => {
    const openNow = () => {
      const moka = useProjectStore.getState().moka;
      const timeline = moka?.timelines?.find(
        (each) => each.id === useClipStore.getState().activeTimelineId,
      );
      if (!timeline) return;
      const chosen = useClipStore.getState().selection.clipIds;
      const controller = new AbortController();
      abort.current = controller;
      setOpen(true);
      setBusy(true);
      setReport(null);
      setError(null);
      clipApi
        .levels(timeline.id, chosen, controller.signal)
        .then((answer) => setReport(answer))
        .catch((problem: Error) => {
          if (!controller.signal.aborted) setError(problem.message);
        })
        .finally(() => {
          if (!controller.signal.aborted) setBusy(false);
        });
    };
    window.addEventListener(LEVELS_EVENT, openNow);
    return () => window.removeEventListener(LEVELS_EVENT, openNow);
  }, []);

  const apply = () => {
    if (report === null) return;
    const timeline = useProjectStore
      .getState()
      .moka?.timelines?.find(
        (each) => each.id === useClipStore.getState().activeTimelineId,
      );
    if (!timeline) return;
    const done = execute(t("clip:levels.applied"), [
      {
        type: "updateClips",
        timelineId: timeline.id,
        patches: report.suggestions.map((suggestion) => ({
          clipId: suggestion.clipId,
          patch: { volume: suggestion.volume },
        })),
      },
    ]);
    if (done) close();
  };

  if (!open) return null;
  return (
    <div
      aria-label={t("clip:levels.title")}
      aria-modal="true"
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      role="dialog"
    >
      <div className="dialog clip-levels-dialog">
        <h2>{t("clip:levels.title")}</h2>
        <p className="dialog-note">{t("clip:levels.note")}</p>
        {busy && <p className="dialog-note">{t("clip:levels.measuring")}</p>}
        {error !== null && (
          <p className="clip-export-error" role="alert">
            {error}
          </p>
        )}
        {report !== null && report.suggestions.length === 0 && (
          <p className="dialog-note">{t("clip:levels.none")}</p>
        )}
        {report !== null && report.suggestions.length > 0 && (
          <ul className="clip-levels-list">
            {report.suggestions.map((suggestion) => (
              <li key={suggestion.clipId}>
                <span>{suggestion.label}</span>
                <span>{suggestion.lufs.toFixed(1)} LUFS</span>
                <span>
                  {suggestion.gainDb >= 0 ? "+" : ""}
                  {suggestion.gainDb.toFixed(1)} dB
                </span>
              </li>
            ))}
          </ul>
        )}
        {report?.failures.map((failure) => (
          <p className="clip-export-error" key={failure.clipId}>
            {failure.message}
          </p>
        ))}
        <div className="dialog-actions">
          <button onClick={close} type="button">
            {t("clip:common.cancel")}
          </button>
          <button
            disabled={
              busy || report === null || report.suggestions.length === 0
            }
            onClick={apply}
            type="button"
          >
            {t("clip:levels.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}
