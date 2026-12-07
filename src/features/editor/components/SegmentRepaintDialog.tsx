import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { assetUrl } from "../../../api";
import type { SegmentPath, SegmentPreflight } from "../../../api/segment";
import type {
  AssetId,
  GenerationSpec,
  ResultSlot,
} from "../../../shared/domain";
import { buildResourceIndex, formatDuration } from "../canvas/mediaCards";
import { playheadProps, useVideoPlayheads } from "../canvas/videoPlayhead";
import {
  clampWindow,
  MIN_WINDOW_MS,
  preflightSegmentRepaint,
  runSegmentRepaint,
  setSegmentPrompt,
  type SegmentLength,
  type SegmentWindow,
} from "../interactions/segmentRepaint";
import { segmentCapableModels } from "../modelCapabilities";
import { warningText } from "../warningText";
import { useModelStore } from "../../settings/modelStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";
import { LocalCandidates } from "./LocalCandidates";

/** How each path the server can take is named where its answer is read out. */
const PATH_LABELS: Record<SegmentPath, string> = {
  native: "editor:segment.pathNative",
  cutAndRepaint: "editor:segment.pathCut",
};

/** The refusal that means the repaint came back a different length. */
const MISMATCH = "SEGMENT_DURATION_MISMATCH";

/** A whole number of milliseconds, or null when the field is not one. */
function msOf(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? Math.round(value) : null;
}

/** A length as it is read out: on the clock, and in the milliseconds asked. */
function lengthOf(ms: number): string {
  const clock = formatDuration(ms);
  return clock === "" ? `${ms} ms` : `${clock} · ${ms} ms`;
}

/**
 * Marks a window of a video card's own film and has that window repainted.
 *
 * The preview is the card's own film and nothing else, and the window is
 * marked on it — from where the preview stands, by dragging, or by typing — and
 * can never leave the film: whatever is asked for is held inside it before it
 * goes anywhere.
 *
 * What the server answers before anything is spent is shown whole: which path
 * would run, the film, the window, the model, the length that would come back
 * and every warning it gave. Nothing runs until the reader confirms, and what
 * comes back is a candidate on this same card — the film the card shows and
 * the take the story holds are left exactly as they were, and only the guarded
 * choice under the candidate makes the new film the story's take.
 */
export function SegmentRepaintDialog() {
  const { t } = useTranslation();
  const asked = useEditorStore((state) => state.segmentRepaint);
  const moka = useProjectStore((state) => state.moka);
  const view = useModelStore((state) => state.view);
  const protocols = useModelStore((state) => state.protocols);
  const loadProtocols = useModelStore((state) => state.loadProtocols);
  const [duration, setDuration] = useState<number | null>(null);
  const [inText, setInText] = useState("");
  const [outText, setOutText] = useState("");
  const [model, setModel] = useState("");
  const [words, setWords] = useState("");
  const [keepAudio, setKeepAudio] = useState(true);
  const [report, setReport] = useState<SegmentPreflight | null>(null);
  const [checking, setChecking] = useState(false);
  const [askedRefused, setAskedRefused] = useState<string | null>(null);
  const [runRefused, setRunRefused] = useState<string | null>(null);
  const [lengths, setLengths] = useState<SegmentLength[]>([]);
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filed, setFiled] = useState<ResultSlot[]>([]);
  // Where this card's own preview stands, watched rather than read once: the
  // mark buttons are enabled by the preview having shown the film at all, and
  // the number they mark is the position it is standing on now.
  const playhead =
    useVideoPlayheads((state) =>
      asked ? state.positions[asked.nodeId] : undefined,
    ) ?? null;

  const key = asked ? `${asked.nodeId}:${asked.assetId}` : null;
  const assetId: AssetId | null = asked?.assetId ?? null;

  // What a protocol takes a window of a film as is declared in its own
  // model.json, so the registry is read before the model list is drawn. A read
  // already held is reused; one that failed leaves no model on offer, which is
  // what an unknown protocol deserves.
  useEffect(() => {
    void loadProtocols();
  }, [loadProtocols]);

  useEffect(() => {
    if (!asked) return;
    const held = useProjectStore.getState().moka;
    const canvas = held?.canvas.find((entry) =>
      entry.nodes.some((node) => node.id === asked.nodeId),
    );
    const node = canvas?.nodes.find((entry) => entry.id === asked.nodeId);
    const spec = (node?.data as { generation?: GenerationSpec } | undefined)
      ?.generation;
    const film = held?.resources.videos.find(
      (entry) => entry.id === asked.assetId,
    );
    setDuration(film?.probe?.durationMs ?? null);
    setInText("");
    setOutText("");
    setModel("");
    // What the card is already asked for is offered as the words to start
    // from: a repaint is usually that same shot with a window held back.
    setWords(spec?.prompt ?? "");
    setKeepAudio(true);
    setReport(null);
    setChecking(false);
    setAskedRefused(null);
    setRunRefused(null);
    setLengths([]);
    setMismatch(false);
    setBusy(false);
    setFiled([]);
    // The key is the ask: what was typed belongs to the film this dialog came
    // up for, and not to the one before it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Escape closes it, the way every other dialog on this canvas does.
  useEffect(() => {
    if (!asked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      useEditorStore.getState().closeSegmentRepaint();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [asked]);

  const canvasId =
    moka?.canvas.find((entry) =>
      entry.nodes.some((node) => node.id === asked?.nodeId),
    )?.id ?? null;

  const rawIn = msOf(inText);
  const rawOut = msOf(outText);
  const marked = duration !== null && rawIn !== null && rawOut !== null;
  const pane: SegmentWindow | null =
    marked && duration !== null
      ? clampWindow({ inMs: rawIn, outMs: rawOut }, duration)
      : null;
  const heldInside =
    pane !== null &&
    rawIn !== null &&
    rawOut !== null &&
    (pane.inMs !== rawIn || pane.outMs !== rawOut);

  // Everything the server's answer depends on, as one string: the ask is only
  // made again when one of them has really moved.
  const askKey =
    pane === null || canvasId === null || !asked
      ? null
      : `${canvasId}:${asked.nodeId}:${pane.inMs}:${pane.outMs}:${model}:${keepAudio}`;

  useEffect(() => {
    if (askKey === null || pane === null || canvasId === null || !asked) {
      setReport(null);
      setChecking(false);
      setAskedRefused(null);
      return;
    }
    let live = true;
    setChecking(true);
    setReport(null);
    setAskedRefused(null);
    void preflightSegmentRepaint(canvasId, asked.nodeId, {
      inMs: pane.inMs,
      outMs: pane.outMs,
      ...(model === "" ? {} : { model }),
      keepOriginalAudio: keepAudio,
    }).then((outcome) => {
      if (!live) return;
      setChecking(false);
      if (outcome.ok) {
        setReport(outcome.report);
        return;
      }
      setAskedRefused(outcome.reason);
      setLengths(outcome.lengths);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askKey]);

  if (!asked || !moka || !assetId) return null;
  const entry = buildResourceIndex(moka).get(assetId);
  if (!entry) return null;
  const close = () => useEditorStore.getState().closeSegmentRepaint();
  const models = segmentCapableModels(view, protocols);
  // A card that carries no ask of its own has no words for a repaint to change:
  // the field is not offered rather than offered and quietly dropped.
  const spec = (
    moka.canvas
      .flatMap((canvas) => canvas.nodes)
      .find((node) => node.id === asked.nodeId)?.data as
      { generation?: GenerationSpec } | undefined
  )?.generation;

  /** Puts both ends of the window where they stand inside the film. */
  const settle = (next: SegmentWindow) => {
    setInText(String(next.inMs));
    setOutText(String(next.outMs));
  };

  /** Marks one end of the window where the preview is standing. */
  const mark = (which: "in" | "out") => {
    if (playhead === null || duration === null) return;
    settle(
      clampWindow(
        which === "in"
          ? { inMs: playhead, outMs: rawOut ?? duration }
          : { inMs: rawIn ?? 0, outMs: playhead },
        duration,
      ),
    );
  };

  /** Moves one end of the window, holding the pair inside the film. */
  const slide = (which: "in" | "out", at: number) => {
    if (duration === null) return;
    settle(
      clampWindow(
        which === "in"
          ? { inMs: at, outMs: rawOut ?? duration }
          : { inMs: rawIn ?? 0, outMs: at },
        duration,
      ),
    );
  };

  const confirm = async (retime?: "keepOriginal") => {
    if (busy || pane === null || canvasId === null || report === null) return;
    setBusy(true);
    setRunRefused(null);
    setMismatch(false);
    try {
      // The words a repaint is asked with are the card's own ask, so changing
      // them here is an ordinary edit of this card, saved before the repaint
      // reads the stored document.
      setSegmentPrompt(canvasId, asked.nodeId, words.trim());
      const outcome = await runSegmentRepaint(canvasId, asked.nodeId, {
        inMs: pane.inMs,
        outMs: pane.outMs,
        ...(model === "" ? {} : { model }),
        keepOriginalAudio: keepAudio,
        ...(retime === undefined ? {} : { retime }),
      });
      if (outcome.ok) {
        setFiled(outcome.slots);
        return;
      }
      setRunRefused(outcome.reason);
      setLengths(outcome.lengths);
      setMismatch(outcome.code === MISMATCH);
    } finally {
      setBusy(false);
    }
  };

  const refusal =
    duration === null
      ? t("editor:segment.noDuration")
      : !marked
        ? t("editor:segment.emptyWindow")
        : null;
  const canConfirm =
    !busy && !checking && report !== null && refusal === null && !mismatch;

  return (
    <div className="dialog-backdrop" onClick={close} role="presentation">
      <form
        aria-labelledby="segment-repaint-title"
        aria-modal="true"
        className="dialog tool-dialog"
        data-testid="segment-dialog"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
        role="dialog"
      >
        <h2 id="segment-repaint-title">
          {t("editor:segment.title", { name: entry.name })}
        </h2>
        <p className="dialog-note">{t("editor:segment.note")}</p>

        <div className="tool-stage">
          <div className="tool-frame">
            <video
              controls
              data-testid="segment-preview"
              onLoadedMetadata={(event) => {
                playheadProps(asked.nodeId).onLoadedMetadata(event);
                // The length the project measured is the one the window is held
                // inside; the element's own reading only stands in where the
                // project never measured the file.
                setDuration((known) => {
                  if (known !== null) return known;
                  const seconds = event.currentTarget.duration;
                  return Number.isFinite(seconds) && seconds > 0
                    ? Math.round(seconds * 1000)
                    : null;
                });
              }}
              onSeeked={playheadProps(asked.nodeId).onSeeked}
              onTimeUpdate={playheadProps(asked.nodeId).onTimeUpdate}
              playsInline
              preload="metadata"
              src={assetUrl(assetId)}
            />
          </div>
        </div>

        <div className="tool-params">
          <div
            aria-label={t("editor:segment.windowAria")}
            className="tool-choices-line"
            role="group"
          >
            <div className="tool-choices">
              <button
                data-testid="segment-mark-in"
                disabled={playhead === null || duration === null}
                onClick={() => mark("in")}
                title={
                  playhead === null
                    ? t("editor:segment.noPlayhead")
                    : t("editor:segment.markIn")
                }
                type="button"
              >
                {t("editor:segment.markIn")}
              </button>
              <button
                data-testid="segment-mark-out"
                disabled={playhead === null || duration === null}
                onClick={() => mark("out")}
                title={
                  playhead === null
                    ? t("editor:segment.noPlayhead")
                    : t("editor:segment.markOut")
                }
                type="button"
              >
                {t("editor:segment.markOut")}
              </button>
            </div>
            {playhead !== null && (
              <span className="dialog-note" data-testid="segment-playhead">
                {t("editor:segment.playhead", { ms: playhead })}
              </span>
            )}
          </div>

          {duration !== null && (
            <div className="settings-columns">
              <label className="dialog-field">
                <span>{t("editor:segment.inLabel")}</span>
                <input
                  data-testid="segment-in"
                  max={Math.max(0, duration - MIN_WINDOW_MS)}
                  min={0}
                  onChange={(event) => slide("in", Number(event.target.value))}
                  step={1}
                  type="range"
                  value={pane?.inMs ?? 0}
                />
                <input
                  aria-label={t("editor:segment.inLabel")}
                  data-testid="segment-in-value"
                  max={duration}
                  min={0}
                  onBlur={() => pane !== null && settle(pane)}
                  onChange={(event) => setInText(event.target.value)}
                  type="number"
                  value={inText}
                />
              </label>
              <label className="dialog-field">
                <span>{t("editor:segment.outLabel")}</span>
                <input
                  data-testid="segment-out"
                  max={duration}
                  min={MIN_WINDOW_MS}
                  onChange={(event) => slide("out", Number(event.target.value))}
                  step={1}
                  type="range"
                  value={pane?.outMs ?? duration}
                />
                <input
                  aria-label={t("editor:segment.outLabel")}
                  data-testid="segment-out-value"
                  max={duration}
                  min={0}
                  onBlur={() => pane !== null && settle(pane)}
                  onChange={(event) => setOutText(event.target.value)}
                  type="number"
                  value={outText}
                />
              </label>
            </div>
          )}

          {heldInside && pane !== null && duration !== null && (
            <p className="dialog-note" data-testid="segment-held">
              {t("editor:segment.heldInside", {
                inMs: pane.inMs,
                outMs: pane.outMs,
                durationMs: duration,
              })}
            </p>
          )}

          <label className="dialog-field">
            <span>{t("editor:segment.promptLabel")}</span>
            {spec === undefined ? (
              <p className="dialog-note" data-testid="segment-no-ask">
                {t("editor:segment.noAsk")}
              </p>
            ) : (
              <textarea
                data-testid="segment-prompt"
                onChange={(event) => setWords(event.target.value)}
                placeholder={t("editor:segment.promptPlaceholder")}
                rows={3}
                value={words}
              />
            )}
          </label>

          <label className="dialog-field">
            <span>{t("editor:segment.modelLabel")}</span>
            <select
              data-testid="segment-model-select"
              onChange={(event) => setModel(event.target.value)}
              value={model}
            >
              <option value="">{t("editor:segment.modelOwn")}</option>
              {models.map((offered) => (
                <option key={offered.id} value={offered.id}>
                  {offered.displayName}
                </option>
              ))}
            </select>
          </label>

          <label className="dialog-field">
            <span>{t("editor:segment.keepAudio")}</span>
            <input
              checked={keepAudio}
              data-testid="segment-keep-audio"
              onChange={(event) => setKeepAudio(event.target.checked)}
              title={t("editor:segment.keepAudioHint")}
              type="checkbox"
            />
          </label>
        </div>

        {refusal !== null && (
          <p className="dialog-error" data-testid="segment-window-refused">
            {refusal}
          </p>
        )}

        {checking && (
          <p className="dialog-note" data-testid="segment-checking">
            {t("editor:segment.checking")}
          </p>
        )}

        {askedRefused !== null && (
          <p
            className="dialog-error"
            data-testid="segment-preflight-refused"
            role="alert"
          >
            {askedRefused}
          </p>
        )}

        {report !== null && (
          <>
            <dl className="segment-report" data-testid="segment-preflight">
              <div>
                <dt>{t("editor:segment.pathLabel")}</dt>
                <dd data-testid="segment-path">
                  {t(PATH_LABELS[report.path])}
                </dd>
              </div>
              <div>
                <dt>{t("editor:segment.sourceLabel")}</dt>
                <dd data-testid="segment-source">
                  {moka.resources.videos.find(
                    (held) => held.id === report.sourceAssetId,
                  )?.name ?? report.sourceAssetId}
                </dd>
              </div>
              <div>
                <dt>{t("editor:segment.windowLabel")}</dt>
                <dd data-testid="segment-window">
                  {lengthOf(report.inMs)} – {lengthOf(report.outMs)}
                </dd>
              </div>
              <div>
                <dt>{t("editor:segment.modelChosenLabel")}</dt>
                <dd data-testid="segment-model">{report.model}</dd>
              </div>
              <div>
                <dt>{t("editor:segment.expectedLabel")}</dt>
                <dd data-testid="segment-expected">
                  {lengthOf(report.expectedOutputMs)}
                </dd>
              </div>
              <div>
                <dt>{t("editor:segment.soundLabel")}</dt>
                <dd data-testid="segment-sound">
                  {report.keepsOriginalAudio
                    ? t("editor:segment.audioKept")
                    : t("editor:segment.audioDropped")}
                </dd>
              </div>
            </dl>
            {report.warnings.length > 0 && (
              <div data-testid="segment-warnings">
                <p className="dialog-note">
                  {t("editor:segment.warningCount", {
                    count: report.warnings.length,
                  })}
                </p>
                <ul className="segment-warnings">
                  {report.warnings.map((warning, at) => (
                    <li key={`${at}:${warning}`}>{warningText(warning)}</li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {runRefused !== null && (
          <p
            className="dialog-error"
            data-testid="segment-refused"
            role="alert"
          >
            {runRefused}
          </p>
        )}

        {mismatch && (
          <div
            className="dialog-error"
            data-testid="segment-mismatch"
            role="alert"
          >
            <p>{t("editor:segment.mismatchTitle")}</p>
            <ul>
              {lengths.map((length) => (
                <li data-testid="segment-mismatch-length" key={length.name}>
                  {length.name}: {lengthOf(length.ms)}
                </li>
              ))}
            </ul>
            <p>{t("editor:segment.mismatchNote")}</p>
            <div className="tool-choices">
              <button
                data-testid="segment-retime"
                disabled={busy}
                onClick={() => void confirm("keepOriginal")}
                type="button"
              >
                {t("editor:segment.retime")}
              </button>
              <button
                data-testid="segment-leave"
                disabled={busy}
                onClick={() => {
                  setMismatch(false);
                  setRunRefused(null);
                }}
                type="button"
              >
                {t("editor:segment.leaveAlone")}
              </button>
            </div>
          </div>
        )}

        {filed.length > 0 && canvasId !== null && (
          <div className="tool-filed">
            <p className="dialog-note" data-testid="segment-filed-note">
              {t("editor:segment.filedNote")}
            </p>
            <LocalCandidates
              canvasId={canvasId}
              nodeId={asked.nodeId}
              slots={filed}
            />
          </div>
        )}

        <div className="dialog-actions">
          <button disabled={busy} onClick={close} type="button">
            {t("editor:action.cancel")}
          </button>
          <button
            className="primary"
            data-testid="segment-confirm"
            disabled={!canConfirm}
            title={refusal ?? undefined}
            type="submit"
          >
            {busy ? t("editor:segment.working") : t("editor:segment.confirm")}
          </button>
        </div>
      </form>
    </div>
  );
}
