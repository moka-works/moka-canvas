import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { assetUrl } from "../../../api";
import { findNode, type NodeId } from "../../../shared/domain";
import { buildResourceIndex } from "../canvas/mediaCards";
import {
  connectAsNextFirstFrame,
  continuationTargets,
  type ContinuationTarget,
} from "../interactions/frameCapture";
import { useAppStore } from "../stores/appStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";

/** One card that can take the picture, with what the choice will do to it. */
function TargetRow({
  target,
  onChoose,
}: {
  target: ContinuationTarget;
  onChoose: (nodeId: NodeId) => void;
}) {
  const { t } = useTranslation();
  return (
    <li className="frame-target">
      <button
        data-testid="frame-target"
        onClick={() => onChoose(target.node.id)}
        type="button"
      >
        {target.node.title}
      </button>
      {target.occupied && (
        <span className="frame-target-note">
          {t("editor:frames.replacesFirstFrame")}
        </span>
      )}
    </li>
  );
}

/**
 * Which video card a captured frame starts, asked before anything is wired.
 *
 * The cards the story links as production cards come first, since one of them
 * is the shot the frame was taken for; and when the canvas holds none, the
 * dialog says so rather than letting an unrelated card pass for the next shot —
 * continuing never adds a shot to the story on its own.
 *
 * Choosing one connects this picture to that card's first frame and closes.
 * Nothing runs: the card's prompt, model and parameters are left exactly as
 * they are, and the reader presses Run when the shot reads the way they want.
 */
export function NextFirstFrameDialog() {
  const { t } = useTranslation();
  const ask = useEditorStore((state) => state.frameContinuation);
  const moka = useProjectStore((state) => state.moka);
  const [refused, setRefused] = useState<string | null>(null);

  const key = ask ? `${ask.nodeId}:${ask.assetId}` : null;
  useEffect(() => setRefused(null), [key]);

  // Escape closes it, the way every other dialog on this canvas does.
  useEffect(() => {
    if (!ask) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      useEditorStore.getState().closeFrameContinuation();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ask]);

  if (!ask || !moka) return null;
  const canvas =
    moka.canvas.find((held) =>
      held.nodes.some((node) => node.id === ask.nodeId),
    ) ?? null;
  const frame = canvas ? findNode(canvas, ask.nodeId) : undefined;
  const entry = buildResourceIndex(moka).get(ask.assetId);
  if (!canvas || !frame || !entry) return null;

  const targets = continuationTargets(moka, canvas);
  const linked = targets.filter((target) => target.linked);
  const others = targets.filter((target) => !target.linked);
  const close = () => useEditorStore.getState().closeFrameContinuation();

  const choose = (targetNodeId: NodeId) => {
    setRefused(null);
    const outcome = connectAsNextFirstFrame(canvas.id, frame.id, targetNodeId);
    if (!outcome.ok) {
      setRefused(outcome.reason);
      return;
    }
    close();
    useAppStore
      .getState()
      .pushToast("success", t("editor:frames.connectedToast"));
  };

  return (
    <div className="dialog-backdrop" onClick={close} role="presentation">
      <div
        aria-labelledby="next-first-frame-title"
        aria-modal="true"
        className="dialog"
        data-testid="next-first-frame-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <h2 id="next-first-frame-title">{t("editor:frames.continueTitle")}</h2>
        <div className="frame-dialog-preview">
          <img alt="" src={assetUrl(entry.id)} />
          <span>{entry.name}</span>
        </div>
        <p className="dialog-note">{t("editor:frames.continueNote")}</p>

        {targets.length === 0 ? (
          <p className="dialog-note" data-testid="frame-targets-none">
            {t("editor:frames.noVideoCards")}
          </p>
        ) : (
          <p className="dialog-note">
            {t("editor:frames.targetsCount", { count: targets.length })}
          </p>
        )}
        {targets.length > 0 && linked.length === 0 && (
          <p className="dialog-note" data-testid="frame-targets-unlinked">
            {t("editor:frames.noLinked")}
          </p>
        )}

        {linked.length > 0 && (
          <>
            <h3>{t("editor:frames.linkedHeading")}</h3>
            <ul className="frame-targets" data-testid="frame-targets-linked">
              {linked.map((target) => (
                <TargetRow
                  key={target.node.id}
                  onChoose={choose}
                  target={target}
                />
              ))}
            </ul>
          </>
        )}
        {others.length > 0 && (
          <>
            <h3>{t("editor:frames.otherHeading")}</h3>
            <ul className="frame-targets" data-testid="frame-targets-other">
              {others.map((target) => (
                <TargetRow
                  key={target.node.id}
                  onChoose={choose}
                  target={target}
                />
              ))}
            </ul>
          </>
        )}

        {refused !== null && (
          <p
            className="dialog-error"
            data-testid="frame-continue-refused"
            role="alert"
          >
            {refused}
          </p>
        )}

        <div className="dialog-actions">
          <button onClick={close} type="button">
            {t("editor:action.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
