import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SilenceReport } from "../api";
import { clipApi } from "../api";
import { execute } from "../../editor/commands/execute";
import { useProjectStore } from "../../editor/stores/projectStore";
import { useClipStore } from "../stores/clipStore";

const SILENCE_EVENT = "moka:clip-silence";

/** Asks the room to measure the chosen clips' quiet stretches. */
export function openSilenceDialog(): void {
  window.dispatchEvent(new Event(SILENCE_EVENT));
}

/**
 * The quiet stretches a cut would lose, and the one press that removes them.
 *
 * Detection writes nothing. Applying turns every range into one `removeRange`
 * command, taken from the end of the cut backwards so earlier moments do not
 * shift under the ranges still to come.
 */
export function SilenceDialog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SilenceReport | null>(null);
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
      const controller = new AbortController();
      abort.current = controller;
      setOpen(true);
      setBusy(true);
      setReport(null);
      setError(null);
      clipApi
        .silence(
          timeline.id,
          useClipStore.getState().selection.clipIds,
          controller.signal,
        )
        .then((answer) => setReport(answer))
        .catch((problem: Error) => {
          if (!controller.signal.aborted) setError(problem.message);
        })
        .finally(() => {
          if (!controller.signal.aborted) setBusy(false);
        });
    };
    window.addEventListener(SILENCE_EVENT, openNow);
    return () => window.removeEventListener(SILENCE_EVENT, openNow);
  }, []);

  const apply = () => {
    if (report === null || report.ranges.length === 0) return;
    const timeline = useProjectStore
      .getState()
      .moka?.timelines?.find(
        (each) => each.id === useClipStore.getState().activeTimelineId,
      );
    if (!timeline) return;
    const commands = [...report.ranges]
      .sort((a, b) => b.startMs - a.startMs)
      .map((range) => ({
        type: "removeRange" as const,
        timelineId: timeline.id,
        startMs: range.startMs,
        endMs: range.endMs,
        scope: "all" as const,
      }));
    if (!execute(t("clip:silence.applied"), commands)) return;
    close();
  };

  if (!open) return null;
  return (
    <div
      aria-label={t("clip:silence.title")}
      aria-modal="true"
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      role="dialog"
    >
      <div className="dialog clip-levels-dialog">
        <h2>{t("clip:silence.title")}</h2>
        <p className="dialog-note">{t("clip:silence.note")}</p>
        {busy && <p className="dialog-note">{t("clip:silence.measuring")}</p>}
        {error !== null && (
          <p className="clip-export-error" role="alert">
            {error}
          </p>
        )}
        {report !== null && (
          <p className="dialog-note">
            {t("clip:silence.summary", {
              count: report.ranges.length,
              seconds: (report.savedMs / 1_000).toFixed(1),
            })}
          </p>
        )}
        {report !== null && report.ranges.length > 0 && (
          <ul className="clip-levels-list">
            {report.ranges.map((range) => (
              <li key={`${range.startMs}-${range.endMs}`}>
                <span>
                  {formatMs(range.startMs)} – {formatMs(range.endMs)}
                </span>
                <span>
                  {((range.endMs - range.startMs) / 1_000).toFixed(1)}s
                </span>
              </li>
            ))}
          </ul>
        )}
        {report?.skipped.map((skip) => (
          <p className="clip-export-error" key={skip.clipId}>
            {skip.reason}
          </p>
        ))}
        <div className="dialog-actions">
          <button onClick={close} type="button">
            {t("clip:common.cancel")}
          </button>
          <button
            disabled={busy || report === null || report.ranges.length === 0}
            onClick={apply}
            type="button"
          >
            {t("clip:silence.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}

function formatMs(ms: number): string {
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${String(
    Math.floor(ms % 1_000),
  ).padStart(3, "0")}`;
}
