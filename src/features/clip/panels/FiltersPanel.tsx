import { useTranslation } from "react-i18next";
import { useState } from "react";
import type { ClipFilterPreset } from "../../../shared/domain";
import { allResources } from "../../../shared/domain/validate";
import { execute } from "../../editor/commands/execute";
import { useProjectStore } from "../../editor/stores/projectStore";
import { useClipStore } from "../stores/clipStore";
import { patchCommands, sharedValue } from "../inspector/clipFieldMath";

/**
 * The six looks a clip can be poured through, and nothing else.
 *
 * A tile is applied, not argued with: pressing it lays the preset over every
 * chosen clip as one step of history, and pressing the one that is already
 * worn takes it off again. The swatches are the colour each preset stands
 * for rather than a thumbnail of the reader's own picture — a look is a
 * decision about the whole cut, and six little previews of one frame would
 * promise more than they can show.
 */

/** The name and the wash each preset wears on its tile. */
const TILES: { preset: ClipFilterPreset; label: string }[] = [
  { preset: "none", label: "clip:filters.none" },
  { preset: "warm", label: "clip:filters.warm" },
  { preset: "cool", label: "clip:filters.cool" },
  { preset: "mono", label: "clip:filters.mono" },
  { preset: "fade", label: "clip:filters.fade" },
  { preset: "vivid", label: "clip:filters.vivid" },
];

export function FiltersPanel() {
  const { t } = useTranslation();
  const moka = useProjectStore((state) => state.moka);
  const activeTimelineId = useClipStore((state) => state.activeTimelineId);
  const clipIds = useClipStore((state) => state.selection.clipIds);
  const timeline =
    (moka?.timelines ?? []).find((each) => each.id === activeTimelineId) ??
    null;
  const chosen = new Set(clipIds);
  const clips = (timeline?.clips ?? []).filter((clip) => chosen.has(clip.id));

  const apply = (preset: ClipFilterPreset) => {
    if (!timeline || clips.length === 0) return;
    // Pressing what every chosen clip already wears takes it off again; the
    // untouched tile is the same gesture said a different way.
    const worn = clips.every((clip) => (clip.filter ?? "none") === preset);
    const next: ClipFilterPreset = worn ? "none" : preset;
    const patches = clips
      .filter((clip) => (clip.filter ?? "none") !== next)
      .map((clip) => ({ clipId: clip.id, patch: { filter: next } }));
    if (patches.length === 0) return;
    execute(
      t(next === "none" ? "clip:history.clearLook" : "clip:history.applyLook"),
      patchCommands(timeline.id, patches),
    );
  };

  const onNone = clips.every((clip) => (clip.filter ?? "none") === "none");

  const luts = moka
    ? allResources(moka).filter((entry) =>
        entry.path.toLowerCase().endsWith(".cube"),
      )
    : [];
  const look = sharedValue(clips.map((clip) => clip.look ?? ""));
  const gradeOn = clips.every((clip) => clip.gradeEnabled !== false);
  const [heldIntensity, setHeldIntensity] = useState<number | null>(null);
  const intensity =
    heldIntensity ??
    sharedValue(
      clips.map((clip) => Math.round((clip.lookIntensity ?? 1) * 100)),
    ) ??
    100;
  const setLut = (assetId: string) => {
    if (!timeline || clips.length === 0) return;
    const next = assetId.length === 0 ? null : assetId;
    execute(
      t(next === null ? "clip:history.clearLook" : "clip:history.applyLook"),
      patchCommands(
        timeline.id,
        clips.map((clip) => ({
          clipId: clip.id,
          patch: { look: next },
        })),
      ),
    );
  };

  const setIntensity = (value: number) => {
    setHeldIntensity(null);
    if (!timeline || clips.length === 0) return;
    execute(
      t("clip:history.applyLook"),
      patchCommands(
        timeline.id,
        clips.map((clip) => ({
          clipId: clip.id,
          patch: { lookIntensity: value / 100 },
        })),
      ),
    );
  };

  const toggleGrade = () => {
    if (!timeline || clips.length === 0) return;
    execute(
      t("clip:history.applyLook"),
      patchCommands(
        timeline.id,
        clips.map((clip) => ({
          clipId: clip.id,
          patch: { gradeEnabled: !gradeOn },
        })),
      ),
    );
  };

  return (
    <div className="clip-filter-page" data-testid="clip-filters-panel">
      <div className="clip-filter-grid">
        {TILES.map(({ preset, label }) => (
          <button
            aria-label={t(label)}
            aria-pressed={
              preset === "none"
                ? clips.length > 0 && onNone
                : clips.length > 0 &&
                  clips.every((clip) => (clip.filter ?? "none") === preset)
            }
            className={`clip-filter-tile is-${preset}`}
            data-testid={`clip-filter-${preset}`}
            disabled={clips.length === 0}
            key={preset}
            onClick={() => apply(preset)}
            type="button"
          >
            <span aria-hidden="true" className="clip-filter-swatch" />
            <span>{t(label)}</span>
          </button>
        ))}
      </div>
      <div className="clip-lut-row" data-testid="clip-lut-row">
        <label className="clip-lut-field">
          <span>{t("clip:filters.lut")}</span>
          <select
            aria-label={t("clip:filters.lut")}
            disabled={clips.length === 0}
            onChange={(event) => setLut(event.target.value)}
            value={look ?? ""}
          >
            <option value="">{t("clip:filters.noLut")}</option>
            {luts.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
        <label className="clip-lut-field">
          <span>{t("clip:filters.lutIntensity")}</span>
          <input
            aria-label={t("clip:filters.lutIntensity")}
            disabled={clips.length === 0 || look === null || look.length === 0}
            max={100}
            min={0}
            onBlur={() => {
              if (heldIntensity !== null) setIntensity(heldIntensity);
            }}
            onChange={(event) => {
              setHeldIntensity(Number(event.target.value));
            }}
            type="range"
            value={intensity}
          />
          <span>{intensity}%</span>
        </label>
        <button
          aria-pressed={!gradeOn}
          disabled={clips.length === 0}
          onClick={toggleGrade}
          type="button"
        >
          {t(gradeOn ? "clip:filters.gradeOff" : "clip:filters.gradeOn")}
        </button>
      </div>
      {clips.length === 0 ? (
        <p className="clip-filter-hint">{t("clip:filters.selectHint")}</p>
      ) : (
        <p className="clip-filter-hint">{t("clip:filters.toggleHint")}</p>
      )}
    </div>
  );
}
