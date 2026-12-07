import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";

import {
  VOICE_BATCH_MODES,
  VOICE_MODE_LABEL,
  VOICE_SCOPE_LABEL,
  cancelVoiceBatch,
  planVoiceBatch,
  startVoiceBatch,
  useVoiceBatchStore,
  type VoiceJobView,
  type VoiceLineView,
} from "../interactions/voiceBatch";
import { useProjectStore } from "../stores/projectStore";

function lineKey(line: VoiceLineView): string {
  return `${line.jobId}:${line.itemId}`;
}

/** What one batch has come back with, line by line. */
function JobResults({ job }: { job: VoiceJobView }) {
  const { t } = useTranslation();
  return (
    <section
      className="batch-plan-section"
      data-testid={`voice-batch-results-${job.jobId}`}
    >
      <h3>
        {t("editor:voice.results.title", {
          model: job.model ?? t("editor:voice.groupDefault"),
        })}
      </h3>
      <ul className="voice-batch-lines" data-testid="voice-batch-lines">
        {job.lines.map((line) => (
          <li
            data-testid={`voice-batch-line-${line.itemId}`}
            key={lineKey(line)}
          >
            <strong>
              {line.speaker === "" ? t("editor:voice.unnamed") : line.speaker}
            </strong>{" "}
            <span>{line.text}</span>{" "}
            <span data-testid={`voice-batch-status-${line.itemId}`}>
              {t(`editor:voice.status.${line.stale ? "stale" : line.status}`)}
            </span>
            {line.stale && (
              <p className="dialog-note" data-testid="voice-batch-stale-note">
                {t("editor:voice.staleNote")}
              </p>
            )}
            {line.error !== undefined && (
              <pre
                className="batch-plan-detail"
                data-testid={`voice-batch-error-${line.itemId}`}
              >
                {line.error}
              </pre>
            )}
          </li>
        ))}
      </ul>
      {!job.settled && (
        <button
          data-testid={`voice-batch-stop-${job.jobId}`}
          disabled={job.cancelling}
          onClick={() => void cancelVoiceBatch(job.jobId)}
          type="button"
        >
          {job.cancelling ? t("editor:voice.stopping") : t("editor:voice.stop")}
        </button>
      )}
      <p className="dialog-note">{t("editor:voice.cancelNote")}</p>
    </section>
  );
}

/**
 * What a dubbing batch would do, read once and confirmed once.
 *
 * Every entry — one line, one act, one chapter, the selected shots — opens the
 * same dialog over the same plan: which lines each model would read, how many
 * reference recordings travel with them, what the resolver had to fall back to,
 * and how many lines the chosen mode leaves alone. Nothing is asked of a model
 * before the one confirmation, and everything that came back stays on screen
 * with the provider's own words where a line failed.
 */
export function VoiceBatchDialog() {
  const { t } = useTranslation();
  const ask = useVoiceBatchStore((state) => state.ask);
  const starting = useVoiceBatchStore((state) => state.starting);
  const refusal = useVoiceBatchStore((state) => state.refusal);
  const jobs = useVoiceBatchStore((state) => state.jobs);
  const close = useVoiceBatchStore((state) => state.close);
  const setMode = useVoiceBatchStore((state) => state.setMode);
  const moka = useProjectStore((state) => state.moka);

  const story = moka?.stories?.find((held) => held.id === ask?.storyId);
  const preflight = useMemo(() => {
    if (ask === null || story === undefined) return null;
    return planVoiceBatch(story, ask.scope, ask.mode);
  }, [ask, story]);

  useEffect(() => {
    if (ask === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ask, close]);

  if (ask === null) return null;

  const mine = Object.values(jobs).filter(
    (job) => job.canvasId === ask.canvasId && job.storyId === ask.storyId,
  );
  const nothingToAsk = preflight === null || preflight.lines === 0;

  return (
    <div className="dialog-backdrop" onClick={close} role="presentation">
      <div
        aria-labelledby="voice-batch-title"
        aria-modal="true"
        className="dialog is-wide batch-plan"
        data-testid="voice-batch-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <div className="dialog-head">
          <h2 id="voice-batch-title">{t("editor:voice.title")}</h2>
          <button
            aria-label={t("editor:action.close")}
            className="dialog-close"
            data-testid="voice-batch-close"
            onClick={close}
            type="button"
          >
            ✕
          </button>
        </div>

        <p className="batch-plan-scope" data-testid="voice-batch-scope">
          {t(VOICE_SCOPE_LABEL[ask.scope.kind])}
        </p>

        <div
          aria-label={t("editor:voice.modeTitle")}
          className="voice-batch-modes"
          role="group"
        >
          {VOICE_BATCH_MODES.map((mode) => (
            <button
              aria-pressed={ask.mode === mode}
              data-testid={`voice-batch-mode-${mode}`}
              key={mode}
              onClick={() => setMode(mode)}
              type="button"
            >
              {t(VOICE_MODE_LABEL[mode])}
            </button>
          ))}
        </div>

        {preflight === null ? null : nothingToAsk ? (
          <p className="dialog-note" data-testid="voice-batch-empty">
            {t("editor:voice.nothingToAsk")}
          </p>
        ) : (
          <>
            <ul className="batch-plan-counts" data-testid="voice-batch-counts">
              <li data-testid="voice-batch-lines">
                {t("editor:voice.lines", { count: preflight.lines })}
              </li>
              {preflight.references > 0 && (
                <li data-testid="voice-batch-references">
                  {t("editor:voice.references", {
                    count: preflight.references,
                  })}
                </li>
              )}
              {preflight.skippedCurrent > 0 && (
                <li data-testid="voice-batch-skipped-current">
                  {t("editor:voice.skippedCurrent", {
                    count: preflight.skippedCurrent,
                  })}
                </li>
              )}
              {preflight.skippedMissing > 0 && (
                <li data-testid="voice-batch-skipped-missing">
                  {t("editor:voice.skippedMissing", {
                    count: preflight.skippedMissing,
                  })}
                </li>
              )}
            </ul>

            <section className="batch-plan-section">
              <h3>{t("editor:voice.groupTitle")}</h3>
              <ul className="batch-plan-calls" data-testid="voice-batch-groups">
                {preflight.groups.map((group) => (
                  <li key={group.model ?? ""}>
                    <code>{group.model ?? t("editor:voice.groupDefault")}</code>
                    <span>
                      {t("editor:voice.lines", { count: group.lines })}
                    </span>
                    <span>
                      {t("editor:voice.references", {
                        count: group.references,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            {preflight.fallbacks.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:voice.fallbackTitle")}</h3>
                <ul data-testid="voice-batch-fallbacks">
                  {preflight.fallbacks.map((fallback) => (
                    <li key={`${fallback.itemId}:${fallback.kind}`}>
                      {fallback.kind === "voice"
                        ? t("editor:voice.fallback.voice", {
                            speaker:
                              fallback.speaker === ""
                                ? t("editor:voice.unnamed")
                                : fallback.speaker,
                          })
                        : t("editor:voice.fallback.model", {
                            speaker:
                              fallback.speaker === ""
                                ? t("editor:voice.unnamed")
                                : fallback.speaker,
                            model: fallback.named,
                            fallback: t(
                              fallback.source === "room"
                                ? "editor:voice.fallback.room"
                                : "editor:voice.fallback.default",
                            ),
                          })}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {ask.mode === "all" && (
              <p className="dialog-note" data-testid="voice-batch-all-note">
                {t("editor:voice.modeAllNote", { count: preflight.lines })}
              </p>
            )}
          </>
        )}

        {refusal !== null && (
          <details
            className="production-error"
            data-testid="voice-batch-refused"
            open
          >
            <summary>{t("editor:voice.refused")}</summary>
            <pre>{refusal}</pre>
          </details>
        )}

        {mine.map((job) => (
          <JobResults job={job} key={job.jobId} />
        ))}

        <div className="dialog-actions">
          <button
            data-testid="voice-batch-cancel"
            onClick={close}
            type="button"
          >
            {t("editor:voice.cancel")}
          </button>
          <button
            className="primary"
            data-testid="voice-batch-confirm"
            disabled={nothingToAsk || starting}
            onClick={() => {
              if (preflight === null || preflight.lines === 0) return;
              void startVoiceBatch(ask.canvasId, ask.storyId, preflight);
            }}
            type="button"
          >
            {starting
              ? t("editor:voice.starting")
              : t("editor:voice.confirm", { count: preflight?.lines ?? 0 })}
          </button>
        </div>
      </div>
    </div>
  );
}
