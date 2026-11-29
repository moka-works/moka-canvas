import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useProjectStore } from "../../editor/stores/projectStore";
import { insertTimelineAt } from "../interactions/clipActions";
import { useClipStore } from "../stores/clipStore";
import { formatTimecode } from "../timeline/timecode";

const INSERT_EVENT = "moka:clip-insert-timeline";

/** Asks the room to offer another timeline for the moment given. */
export function openInsertTimelineDialog(atMs: number): void {
  window.dispatchEvent(new CustomEvent(INSERT_EVENT, { detail: { atMs } }));
}

/**
 * Picks another timeline and lays a copy of it at the chosen moment.
 *
 * The choice is only offered for timelines that can actually land: a source
 * with transitions would lose its crossfades, so it is left out rather than
 * refused after the fact.
 */
export function InsertTimelineDialog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [atMs, setAtMs] = useState(0);
  const [sourceId, setSourceId] = useState("");

  const close = () => {
    setOpen(false);
    setSourceId("");
  };

  useEffect(() => {
    const openNow = (event: Event) => {
      const detail = (event as CustomEvent<{ atMs?: number }>).detail;
      setAtMs(detail?.atMs ?? 0);
      setSourceId("");
      setOpen(true);
    };
    window.addEventListener(INSERT_EVENT, openNow);
    return () => window.removeEventListener(INSERT_EVENT, openNow);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const moka = useProjectStore((state) => state.moka);
  const activeId = useClipStore((state) => state.activeTimelineId);
  const fps =
    moka?.timelines?.find((timeline) => timeline.id === activeId)?.settings
      .fps ?? 30;
  const candidates = (moka?.timelines ?? []).filter(
    (timeline) => timeline.id !== activeId && timeline.clips.length > 0,
  );
  const sources = candidates.filter(
    (timeline) => timeline.transitions.length === 0,
  );
  const source = sources.find((timeline) => timeline.id === sourceId);

  if (!open) return null;
  return (
    <div
      aria-label={t("clip:insertTimeline.title")}
      aria-modal="true"
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      role="dialog"
    >
      <div className="dialog clip-levels-dialog">
        <h2>{t("clip:insertTimeline.title")}</h2>
        <p className="dialog-note">
          {t("clip:insertTimeline.at", { time: formatTimecode(atMs, fps) })}
        </p>
        {sources.length === 0 ? (
          <p className="dialog-note">
            {t(
              candidates.length > 0
                ? "clip:insertTimeline.transitionsOnly"
                : "clip:insertTimeline.none",
            )}
          </p>
        ) : (
          <label className="clip-inspector-field">
            <span>{t("clip:insertTimeline.source")}</span>
            <select
              onChange={(event) => setSourceId(event.target.value)}
              value={sourceId}
            >
              <option value="">{t("clip:insertTimeline.choose")}</option>
              {sources.map((timeline) => (
                <option key={timeline.id} value={timeline.id}>
                  {timeline.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {source !== undefined && (
          <p className="dialog-note">
            {t("clip:insertTimeline.summary", {
              count: source.clips.length,
              seconds: (
                (Math.max(
                  ...source.clips.map((clip) => clip.startMs + clip.durationMs),
                ) -
                  Math.min(...source.clips.map((clip) => clip.startMs))) /
                1000
              ).toFixed(1),
            })}
          </p>
        )}
        <div className="dialog-actions">
          <button onClick={close} type="button">
            {t("clip:common.cancel")}
          </button>
          <button
            disabled={source === undefined}
            onClick={() => {
              if (source !== undefined && insertTimelineAt(source, atMs))
                close();
            }}
            type="button"
          >
            {t("clip:insertTimeline.insert")}
          </button>
        </div>
      </div>
    </div>
  );
}
