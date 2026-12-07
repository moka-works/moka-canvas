import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { CanvasDocument, MokaFile } from "../../../shared/domain";
import { focusNodes } from "../interactions/actions";
import {
  readAssembly,
  type AssemblyIssue,
  type AssemblyReading,
} from "../interactions/assemblyPreflight";
import {
  assembleAndFineCut,
  assembleAndPreview,
  reassembleStoryCut,
  useAssemblyStore,
} from "../interactions/canvasAssembly";
import { lineVoiceScope, useVoiceBatchStore } from "../interactions/voiceBatch";
import { useProjectStore } from "../stores/projectStore";
import { storyboardTargetNodeIds } from "./productionStages";

/** What an issue can be handled from: the card, or the shot's dubbing. */
function isVoiceIssue(issue: AssemblyIssue): boolean {
  return (
    issue.kind === "lineMissing" ||
    issue.kind === "lineOverrun" ||
    issue.kind === "lineUnmeasured"
  );
}

/** A stable name for one issue, so a list of them can be drawn and pressed. */
function issueKey(issue: AssemblyIssue): string {
  return [issue.kind, issue.actId, issue.keyframeId, issue.lineId]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("-");
}

/**
 * The cards a picture issue is handled on: everything this board holds for the
 * act the issue names, and — when nothing at all can be laid down — everything
 * the board holds for the telling.
 */
function cardsFor(
  moka: MokaFile,
  canvas: CanvasDocument,
  storyId: string,
  issue: AssemblyIssue,
): string[] {
  const inAct =
    issue.actId === undefined
      ? []
      : storyboardTargetNodeIds(moka, canvas, issue.actId);
  if (inAct.length > 0) return inAct;
  return canvas.nodes
    .filter((node) => node.story?.storyId === storyId)
    .map((node) => node.id);
}

/** One thing the reader is told, with the hand that goes and deals with it. */
function IssueRow({
  issue,
  onHandle,
  testId,
}: {
  issue: AssemblyIssue;
  onHandle: (issue: AssemblyIssue) => void;
  testId: string;
}) {
  const { t } = useTranslation();
  return (
    <li data-testid={testId}>
      <strong>{issue.place}</strong>
      <span>{issue.reason}</span>
      <button
        data-testid={`${testId}-go`}
        onClick={() => onHandle(issue)}
        type="button"
      >
        {isVoiceIssue(issue)
          ? t("editor:assemble.goDub")
          : t("editor:assemble.goHandle")}
      </button>
    </li>
  );
}

/**
 * What assembling one episode would do, said before anything is done.
 *
 * Everything on this dialog is a reading of the document as it stands — what
 * the story's current takes would lay down, how long that runs, what is
 * missing, what is only worth knowing, and which cards on the board hold work
 * that will not be in the film. Every one of those rows has a hand on it: a
 * card is selected, a shot's dubbing is opened, an unarchived card is opened.
 *
 * The three buttons are three different things and say so. Nothing here
 * exports anything: a cut is rendered in the cutting room, where the
 * destination is the reader's to choose.
 */
export function AssemblyDialog() {
  const { t } = useTranslation();
  const ask = useAssemblyStore((state) => state.ask);
  const withSubtitles = useAssemblyStore((state) => state.withSubtitles);
  const fineCutName = useAssemblyStore((state) => state.fineCutName);
  const busy = useAssemblyStore((state) => state.busy);
  const refusal = useAssemblyStore((state) => state.refusal);
  const close = useAssemblyStore((state) => state.close);
  const setSubtitles = useAssemblyStore((state) => state.setSubtitles);
  const setFineCutName = useAssemblyStore((state) => state.setFineCutName);
  const moka = useProjectStore((state) => state.moka);

  const story = moka?.stories?.find((held) => held.id === ask?.storyId);
  const canvas = moka?.canvas.find((held) => held.id === ask?.canvasId);
  const chapterAt =
    story?.chapters.findIndex((held) => held.id === ask?.chapterId) ?? -1;
  const chapter = story?.chapters[chapterAt];

  const reading: AssemblyReading | null = useMemo(() => {
    if (ask === null || moka === null || story === undefined) return null;
    return readAssembly(story, moka, ask.chapterId, {
      ...(canvas === undefined ? {} : { canvas }),
      withSubtitles,
    });
  }, [ask, moka, story, canvas, withSubtitles]);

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

  const preflight = reading?.preflight ?? null;
  const warnings =
    preflight === null
      ? []
      : [...preflight.missingMedia, ...preflight.voiceWarnings].filter(
          // What stops the assembly is said once, under what stops it.
          (issue) => !preflight.blockers.includes(issue),
        );
  const canAssemble = preflight?.canAssemble ?? false;

  const handle = (issue: AssemblyIssue) => {
    if (isVoiceIssue(issue)) {
      // The shot's dubbing opens over the same board, and the reader is left
      // looking at it rather than at a dialog they would have to close first.
      useVoiceBatchStore.getState().open({
        canvasId: ask.canvasId,
        storyId: ask.storyId,
        scope:
          issue.lineId !== undefined && issue.keyframeId !== undefined
            ? lineVoiceScope({
                chapterId: issue.chapterId,
                actId: issue.actId ?? "",
                keyframeId: issue.keyframeId,
                lineId: issue.lineId,
              })
            : {
                kind: "shots",
                shots: [
                  {
                    chapterId: issue.chapterId,
                    actId: issue.actId ?? "",
                    keyframeId: issue.keyframeId ?? "",
                  },
                ],
              },
        mode: "missing",
      });
      close();
      return;
    }
    if (moka !== null && canvas !== undefined) {
      const ids = cardsFor(moka, canvas, ask.storyId, issue);
      if (ids.length > 0) focusNodes(ids);
    }
    close();
  };

  return (
    <div className="dialog-backdrop" onClick={close} role="presentation">
      <div
        aria-labelledby="assembly-title"
        aria-modal="true"
        className="dialog is-wide batch-plan"
        data-testid="assembly-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <div className="dialog-head">
          <h2 id="assembly-title">{t("editor:assemble.title")}</h2>
          <button
            aria-label={t("editor:action.close")}
            className="dialog-close"
            data-testid="assembly-close"
            onClick={close}
            type="button"
          >
            ✕
          </button>
        </div>

        <p className="batch-plan-scope" data-testid="assembly-scope">
          {t("editor:assemble.scope", {
            chapter: chapterAt + 1,
            title: chapter?.title ?? "",
          })}
        </p>

        {preflight === null || reading === null ? null : (
          <>
            <ul className="batch-plan-counts" data-testid="assembly-counts">
              <li data-testid="assembly-units">
                {t("editor:assemble.units", { count: preflight.units })}
              </li>
              <li data-testid="assembly-seconds">
                {t("editor:assemble.seconds", { seconds: preflight.seconds })}
              </li>
            </ul>

            <label className="assembly-subtitles">
              <input
                checked={withSubtitles}
                data-testid="assembly-subtitles"
                onChange={(event) => setSubtitles(event.target.checked)}
                type="checkbox"
              />
              {t("editor:assemble.subtitles")}
            </label>

            <section className="batch-plan-section">
              <h3>{t("editor:assemble.tracksTitle")}</h3>
              <ul className="batch-plan-calls" data-testid="assembly-tracks">
                <li data-testid="assembly-track-pictures">
                  {t("editor:assemble.track.pictures", {
                    count: reading.tracks.pictures,
                  })}
                </li>
                <li data-testid="assembly-track-voices">
                  {t("editor:assemble.track.voices", {
                    count: reading.tracks.voices,
                  })}
                </li>
                <li data-testid="assembly-track-music">
                  {t("editor:assemble.track.music", {
                    count: reading.tracks.music,
                  })}
                </li>
                <li data-testid="assembly-track-captions">
                  {withSubtitles
                    ? t("editor:assemble.track.captionsOn", {
                        count: reading.tracks.lines,
                      })
                    : t("editor:assemble.track.captionsOff")}
                </li>
              </ul>
            </section>

            <section className="batch-plan-section">
              <h3>{t("editor:assemble.usedTitle")}</h3>
              <ul className="assembly-used" data-testid="assembly-used">
                {preflight.usedTakes.map((used, at) => (
                  <li
                    data-testid={`assembly-used-${used.target.kind}-${at}`}
                    key={`${used.target.kind}:${JSON.stringify(used.target)}`}
                  >
                    {t(`editor:assemble.target.${used.target.kind}`)} ·{" "}
                    <code>{used.assetIds.join(", ")}</code>
                  </li>
                ))}
              </ul>
              <p className="dialog-note">{t("editor:assemble.usedNote")}</p>
            </section>

            {preflight.blockers.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:assemble.blockersTitle")}</h3>
                <ul
                  className="assembly-blockers"
                  data-testid="assembly-blockers"
                >
                  {preflight.blockers.map((issue) => (
                    <IssueRow
                      issue={issue}
                      key={issueKey(issue)}
                      onHandle={handle}
                      testId={`assembly-blocker-${issueKey(issue)}`}
                    />
                  ))}
                </ul>
              </section>
            )}

            {warnings.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:assemble.warningsTitle")}</h3>
                <ul
                  className="assembly-warnings"
                  data-testid="assembly-warnings"
                >
                  {warnings.map((issue) => (
                    <IssueRow
                      issue={issue}
                      key={issueKey(issue)}
                      onHandle={handle}
                      testId={`assembly-warning-${issueKey(issue)}`}
                    />
                  ))}
                </ul>
                <p className="dialog-note">
                  {t("editor:assemble.warningsNote")}
                </p>
              </section>
            )}

            {preflight.unarchivedCanvasResults.length > 0 && (
              <section className="batch-plan-section">
                <h3>{t("editor:assemble.unarchivedTitle")}</h3>
                <ul
                  className="assembly-unarchived"
                  data-testid="assembly-unarchived"
                >
                  {preflight.unarchivedCanvasResults.map((row) => (
                    <li
                      data-testid={`assembly-unarchived-${row.nodeId}`}
                      key={row.nodeId}
                    >
                      <strong>{row.label}</strong>
                      <span>{row.reason}</span>
                      <button
                        data-testid={`assembly-unarchived-${row.nodeId}-open`}
                        onClick={() => {
                          focusNodes([row.nodeId]);
                          close();
                        }}
                        type="button"
                      >
                        {t("editor:assemble.openCard")}
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="dialog-note">
                  {t("editor:assemble.unarchivedNote")}
                </p>
              </section>
            )}
          </>
        )}

        {refusal !== null && (
          <details
            className="production-error"
            data-testid="assembly-refused"
            open
          >
            <summary>{t("editor:assemble.refused")}</summary>
            <pre>{refusal}</pre>
          </details>
        )}

        <section className="batch-plan-section">
          <h3>{t("editor:assemble.actionsTitle")}</h3>
          <div className="assembly-actions">
            <div className="assembly-action">
              <button
                className="primary"
                data-testid="assembly-preview"
                disabled={!canAssemble || busy}
                onClick={() => void assembleAndPreview(ask, { withSubtitles })}
                type="button"
              >
                {busy
                  ? t("editor:assemble.working")
                  : t("editor:assemble.preview.label")}
              </button>
              <p className="dialog-note">{t("editor:assemble.preview.note")}</p>
            </div>

            <div className="assembly-action">
              <label>
                <span>{t("editor:assemble.fineCut.name")}</span>
                <input
                  data-testid="assembly-finecut-name"
                  onChange={(event) => setFineCutName(event.target.value)}
                  type="text"
                  value={fineCutName}
                />
              </label>
              <button
                data-testid="assembly-finecut"
                disabled={!canAssemble || busy}
                onClick={() =>
                  void assembleAndFineCut(ask, {
                    withSubtitles,
                    name: fineCutName,
                  })
                }
                type="button"
              >
                {busy
                  ? t("editor:assemble.working")
                  : t("editor:assemble.fineCut.label")}
              </button>
              <p className="dialog-note">{t("editor:assemble.fineCut.note")}</p>
            </div>

            <div className="assembly-action">
              <button
                data-testid="assembly-reassemble"
                disabled={!canAssemble || busy}
                onClick={() => void reassembleStoryCut(ask, { withSubtitles })}
                type="button"
              >
                {busy
                  ? t("editor:assemble.working")
                  : t("editor:assemble.reassemble.label")}
              </button>
              <p className="dialog-note" data-testid="assembly-reassemble-note">
                {t("editor:assemble.reassemble.note")}
              </p>
              {reading !== null && reading.cut.handClips > 0 && (
                <p className="dialog-note" data-testid="assembly-hand-clips">
                  {t("editor:assemble.reassemble.handClips", {
                    count: reading.cut.handClips,
                  })}
                </p>
              )}
              {reading !== null && reading.cut.trimmedClips > 0 && (
                <>
                  <p
                    className="dialog-error"
                    data-testid="assembly-trimmed-note"
                  >
                    {t("editor:assemble.reassemble.trimmed", {
                      count: reading.cut.trimmedClips,
                    })}
                  </p>
                  <button
                    data-testid="assembly-finecut-instead"
                    disabled={busy}
                    onClick={() =>
                      void assembleAndFineCut(ask, {
                        withSubtitles,
                        name: fineCutName,
                      })
                    }
                    type="button"
                  >
                    {t("editor:assemble.reassemble.instead")}
                  </button>
                </>
              )}
            </div>
          </div>
          <p className="dialog-note">{t("editor:assemble.exportNote")}</p>
        </section>

        <div className="dialog-actions">
          <button data-testid="assembly-cancel" onClick={close} type="button">
            {t("editor:assemble.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
