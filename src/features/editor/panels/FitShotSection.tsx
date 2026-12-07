import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { CanvasId } from "../../../shared/domain";
import {
  adoptSuggestedShotLength,
  type ShotVoiceFit,
  type VoiceFitKind,
} from "../interactions/voiceProjection";

function seconds(ms: number): string {
  return (ms / 1000).toFixed(1);
}

/**
 * What one shot's lines would sound like under it, before anything is cut.
 *
 * The reading is the assembly's own: a line that fits is left alone, one that
 * does not is sped up no further than the ceiling, and one still too long past
 * that is said to overrun by the milliseconds it does. Adopting the suggested
 * length writes the board and nothing else — the shot's video card is left to
 * say that it no longer matches, and a reader who would rather keep the
 * overrun keeps it by not pressing anything.
 */
export function FitShotSection({
  canvasId,
  fit,
}: {
  canvasId: CanvasId;
  fit: ShotVoiceFit;
}) {
  const { t } = useTranslation();
  const [trouble, setTrouble] = useState<string | null>(null);
  const spoken = fit.lines.filter(
    (line) => line.kind === "sped" || line.kind === "overrun",
  );

  const kindText = (kind: VoiceFitKind): string => {
    switch (kind) {
      case "fit":
        return t("editor:fit.kind.fit");
      case "sped":
        return t("editor:fit.kind.sped", { speed: fit.speed.toFixed(2) });
      case "overrun":
        return t("editor:fit.kind.overrun", { overMs: fit.overMs });
      case "unmeasured":
        return t("editor:fit.kind.unmeasured");
      case "missing":
        return t("editor:fit.kind.missing", {
          count: fit.lines.filter((line) => line.kind === "missing").length,
        });
      case "unplaced":
        return t("editor:fit.kind.unplaced");
    }
  };

  return (
    <section
      className="voice-fit"
      data-testid={`voice-fit-${fit.keyframeId}`}
      aria-label={t("editor:fit.title")}
    >
      <p
        className="voice-fit-kind"
        data-testid={`voice-fit-kind-${fit.keyframeId}`}
      >
        {kindText(fit.kind)}
      </p>
      {spoken.length > 0 && (
        <ul className="voice-fit-lines">
          {spoken.map((line) => (
            <li key={line.lineId}>
              {line.kind === "overrun"
                ? t("editor:fit.overrunLine", {
                    line: line.words,
                    overMs: line.overMs ?? 0,
                  })
                : t("editor:fit.spedLine", {
                    line: line.words,
                    speed: line.speed.toFixed(2),
                  })}
            </li>
          ))}
        </ul>
      )}
      {fit.suggestedMs !== undefined && (
        <div className="voice-fit-suggestion">
          <span data-testid={`voice-fit-suggested-${fit.keyframeId}`}>
            {t("editor:fit.suggested", {
              seconds: seconds(fit.suggestedMs),
              current: seconds(fit.currentMs),
            })}
          </span>
          <button
            data-testid={`voice-fit-apply-${fit.keyframeId}`}
            onClick={() => {
              const outcome = adoptSuggestedShotLength(canvasId, {
                chapterId: fit.chapterId,
                actId: fit.actId,
                keyframeId: fit.keyframeId,
              });
              setTrouble(outcome.ok ? null : outcome.reason);
            }}
            type="button"
          >
            {t("editor:fit.useSuggested")}
          </button>
        </div>
      )}
      <p className="story-hint">{t("editor:fit.keepsOverrun")}</p>
      {trouble !== null && (
        <pre className="production-voice-trouble" role="alert">
          {trouble}
        </pre>
      )}
    </section>
  );
}
