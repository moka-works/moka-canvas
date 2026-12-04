import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useProjectStore } from "../../editor/stores/projectStore";
import { removeTrackWithClips } from "../interactions/clipActions";
import { useClipStore } from "../stores/clipStore";

/**
 * The question a row that still holds clips is removed under.
 *
 * The clips are work, so taking the row takes them with it — but only after
 * the reader has seen the count. The ask lives in the store, so the trash,
 * the Delete key, the header menu and the inspector all raise this one.
 */
export function RemoveTrackDialog() {
  const { t } = useTranslation();
  const pending = useClipStore((state) => state.pendingTrackRemoval);
  const moka = useProjectStore((state) => state.moka);

  useEffect(() => {
    if (!pending) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape")
        useClipStore.getState().setPendingTrackRemoval(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending]);

  if (!pending) return null;
  const timeline = (moka?.timelines ?? []).find(
    (each) => each.id === pending.timelineId,
  );
  const track = timeline?.tracks.find((each) => each.id === pending.trackId);
  if (!timeline || !track) return null;
  const count = timeline.clips.filter(
    (clip) => clip.trackId === track.id,
  ).length;
  const close = () => useClipStore.getState().setPendingTrackRemoval(null);

  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      role="presentation"
    >
      <div
        aria-labelledby="remove-track-title"
        aria-modal="true"
        className="dialog"
        data-testid="remove-track-dialog"
        role="alertdialog"
      >
        <h2 id="remove-track-title">{t("clip:removeTrack.title")}</h2>
        <p>
          {t("clip:removeTrack.body", {
            name: track.name,
            count,
            noun: t(
              count === 1 ? "clip:common.clipOne" : "clip:common.clipMany",
            ),
          })}
        </p>
        <div className="dialog-actions">
          <button onClick={close} type="button">
            {t("clip:common.cancel")}
          </button>
          <button
            autoFocus
            className="primary"
            onClick={() => removeTrackWithClips(timeline, track.id)}
            type="button"
          >
            {t("clip:removeTrack.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
