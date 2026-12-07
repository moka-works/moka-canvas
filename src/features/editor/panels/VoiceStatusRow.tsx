import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { CanvasId } from "../../../shared/domain";
import {
  expandShotVoice,
  foldShotVoice,
  useVoiceFoldStore,
  type VoiceShotRow as Row,
} from "../interactions/voiceProjection";

/**
 * What one shot's dubbing stands at, and the hand that opens its line cards.
 *
 * The row is the whole of what a folded shot shows: how many of its lines have
 * been read, how long the longest reading runs, and whether any line's words
 * have moved since it was read. The cards behind it exist or do not exist on
 * their own account — folding hides them and never takes them away.
 */
export function VoiceStatusRow({
  canvasId,
  row,
}: {
  canvasId: CanvasId;
  row: Row;
}) {
  const { t } = useTranslation();
  const expanded = useVoiceFoldStore((state) =>
    state.isExpanded(canvasId, row.key),
  );
  const [trouble, setTrouble] = useState<string | null>(null);
  const shot = {
    chapterId: row.chapterId,
    actId: row.actId,
    keyframeId: row.keyframeId,
  };
  const missing = row.lineCount - row.recordedCount;

  const toggle = () => {
    if (expanded) {
      foldShotVoice(canvasId, shot);
      setTrouble(null);
      return;
    }
    const outcome = expandShotVoice(canvasId, shot);
    setTrouble(outcome.ok ? null : outcome.reason);
  };

  return (
    <div
      className="production-voice-row"
      data-testid={`voice-row-${row.keyframeId}`}
    >
      <span className="production-voice-shot">
        {row.actTitle} · {row.shotTitle}
      </span>
      <span data-testid={`voice-row-recorded-${row.keyframeId}`}>
        {t("editor:voiceRow.recorded", {
          count: row.recordedCount,
          total: row.lineCount,
        })}
      </span>
      {row.longestMs !== undefined && (
        <span data-testid={`voice-row-longest-${row.keyframeId}`}>
          {t("editor:voiceRow.longest", {
            seconds: (row.longestMs / 1000).toFixed(1),
          })}
        </span>
      )}
      {missing > 0 && (
        <span
          className="has-missing"
          data-testid={`voice-row-missing-${row.keyframeId}`}
        >
          {t("editor:voiceRow.missing", { count: missing })}
        </span>
      )}
      {row.staleLineIds.length > 0 && (
        <span
          className="is-stale"
          data-testid={`voice-row-stale-${row.keyframeId}`}
        >
          {t("editor:voiceRow.stale", { count: row.staleLineIds.length })}
        </span>
      )}
      <button
        aria-expanded={expanded}
        data-testid={`voice-row-toggle-${row.keyframeId}`}
        onClick={toggle}
        type="button"
      >
        {expanded ? t("editor:voiceRow.fold") : t("editor:voiceRow.expand")}
      </button>
      {trouble !== null && (
        <pre className="production-voice-trouble" role="alert">
          {trouble}
        </pre>
      )}
    </div>
  );
}
