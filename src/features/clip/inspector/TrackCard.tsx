import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  TIMELINE_NAME_MAX,
  type TimelineDocument,
  type TimelineTrack,
} from "../../../shared/domain";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  TrashIcon,
} from "../components/ClipIcons";
import {
  renameTrack,
  requestRemoveTrack,
  setTrackFlag,
} from "../interactions/clipActions";

/**
 * The row itself, when its header is chosen.
 *
 * A track is a subject of its own — its name, what it holds, whether it is
 * folded away, and the one press that takes it out. The clips on it carry
 * their own card; this one is about the row they sit in.
 */
export function TrackCard({
  timeline,
  track,
}: {
  timeline: TimelineDocument;
  track: TimelineTrack;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(track.name);
  const nameFocused = useRef(false);
  const count = timeline.clips.filter(
    (clip) => clip.trackId === track.id,
  ).length;
  const collapsed = track.collapsed === true;

  useEffect(() => {
    if (!nameFocused.current) setName(track.name);
  }, [track.name]);

  const commitName = () => {
    nameFocused.current = false;
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed === track.name) {
      setName(track.name);
      return;
    }
    renameTrack(timeline, track.id, trimmed);
  };

  const kind =
    track.kind === "video"
      ? t("clip:trackCard.kindVideo")
      : track.kind === "audio"
        ? t("clip:trackCard.kindAudio")
        : t("clip:trackCard.kindText");

  return (
    <div className="clip-inspector-body" data-testid="track-card">
      <section className="inspector-section">
        <h3>{t("clip:trackCard.title")}</h3>
        <label className="clip-inspector-field">
          <span>{t("clip:trackCard.name")}</span>
          <input
            maxLength={TIMELINE_NAME_MAX}
            onBlur={commitName}
            onChange={(event) => setName(event.target.value)}
            onFocus={() => {
              nameFocused.current = true;
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            value={name}
          />
        </label>
        <div className="inspector-row">
          <span>{t("clip:trackCard.kind")}</span>
          <span>{kind}</span>
        </div>
        <div className="inspector-row">
          <span>{t("clip:trackCard.clips")}</span>
          <span>{count}</span>
        </div>
      </section>

      <section className="inspector-section">
        <h3>{t("clip:trackCard.actionsSection")}</h3>
        <div className="clip-inspector-actions">
          <button
            aria-expanded={!collapsed}
            onClick={() =>
              setTrackFlag(timeline, track.id, "collapsed", !collapsed)
            }
            type="button"
          >
            {collapsed ? (
              <ChevronRightIcon size={14} />
            ) : (
              <ChevronDownIcon size={14} />
            )}
            {t(collapsed ? "clip:trackCard.expand" : "clip:trackCard.collapse")}
          </button>
          <button
            className="danger"
            onClick={() => requestRemoveTrack(timeline, track.id)}
            type="button"
          >
            <TrashIcon size={14} /> {t("clip:trackCard.remove")}
          </button>
        </div>
        {count > 0 && (
          <p className="inspector-note">{t("clip:trackCard.removeNote")}</p>
        )}
      </section>
    </div>
  );
}
