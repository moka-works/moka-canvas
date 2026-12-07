import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  findNode,
  type AssetId,
  type CanvasId,
  type NodeId,
} from "../../../shared/domain";
import { formatDuration } from "../canvas/mediaCards";
import { playheadOf, useVideoPlayheads } from "../canvas/videoPlayhead";
import {
  captureCurrentFrame,
  captureFrame,
  type FrameOutcome,
} from "../interactions/frameCapture";
import {
  SEGMENT_EDIT_FEATURE,
  videoNodeModel,
  videoNodeSegmentAbility,
} from "../modelCapabilities";
import { useModelStore } from "../../settings/modelStore";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";

/** The three frames a film can be asked for, in the order a shot reads. */
const ASKS = [
  { id: "current", label: "editor:frames.captureCurrent" },
  { id: "first", label: "editor:frames.captureFirst" },
  { id: "last", label: "editor:frames.captureLast" },
] as const;

type Ask = (typeof ASKS)[number]["id"];

/**
 * The three frames a video card can be asked for, offered on the card itself.
 *
 * "Current" is the frame the card's own preview is standing on, which is why
 * it is refused rather than guessed while nothing has shown the film: the
 * button says so before it is pressed. None of the three asks anything of a
 * model, and a refusal from the server is shown whole, in its own words.
 */
export function CaptureFrameButtons({
  canvasId,
  nodeId,
}: {
  canvasId: CanvasId;
  nodeId: NodeId;
}) {
  const { t } = useTranslation();
  const known = useVideoPlayheads(
    (state) => state.positions[nodeId] !== undefined,
  );
  const [busy, setBusy] = useState<Ask | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const position = known ? playheadOf(nodeId) : null;

  const ask = async (which: Ask) => {
    if (busy !== null) return;
    setBusy(which);
    setRefused(null);
    try {
      const outcome: FrameOutcome =
        which === "current"
          ? await captureCurrentFrame(canvasId, nodeId)
          : await captureFrame(canvasId, nodeId, which);
      if (!outcome.ok) setRefused(outcome.reason);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {ASKS.map((entry) => {
        const waiting = busy === entry.id;
        const needsPreview = entry.id === "current" && !known;
        const title = needsPreview
          ? t("editor:frames.noPlayhead")
          : entry.id === "current" && position !== null
            ? `${t(entry.label)} · ${formatDuration(position)}`
            : t(entry.label);
        return (
          <button
            data-testid={`frame-capture-${entry.id}`}
            disabled={busy !== null || needsPreview}
            key={entry.id}
            onClick={() => void ask(entry.id)}
            title={title}
            type="button"
          >
            {waiting ? t("editor:frames.working") : t(entry.label)}
          </button>
        );
      })}
      {refused !== null && (
        <p
          className="node-bar-error"
          data-testid="frame-capture-refused"
          role="alert"
        >
          {refused}
        </p>
      )}
    </>
  );
}

/**
 * The way into repainting a window of a video card's own film.
 *
 * Offered only where the model the card would be asked through declares that
 * it edits video at all: a converter that promises nothing of the sort is not
 * offered the entry, and the button says what that model declares instead of
 * leaving a press to fail later. The window itself is marked inside the
 * dialog, over the card's own preview, and nothing is spent until the reader
 * confirms there.
 */
export function SegmentRepaintButton({
  canvasId,
  nodeId,
}: {
  canvasId: CanvasId;
  nodeId: NodeId;
}) {
  const { t } = useTranslation();
  const moka = useProjectStore((state) => state.moka);
  const view = useModelStore((state) => state.view);
  const protocols = useModelStore((state) => state.protocols);
  const loadProtocols = useModelStore((state) => state.loadProtocols);

  // What a protocol declares about repainting a window lives in its own
  // model.json, so the registry is read before the entry is judged.
  useEffect(() => {
    void loadProtocols();
  }, [loadProtocols]);

  const canvas = moka?.canvas.find((entry) => entry.id === canvasId);
  const node = canvas ? findNode(canvas, nodeId) : undefined;
  if (!node) return null;
  const assetId = (node.data as { assetId?: AssetId }).assetId;
  if (assetId === undefined) return null;

  const model = videoNodeModel(node, view);
  const ability = videoNodeSegmentAbility(node, view, protocols);
  const blocked =
    protocols === null
      ? t("editor:segment.readingModels")
      : model === undefined
        ? t("editor:segment.noModel")
        : !ability.supported
          ? t("editor:segment.unsupported", {
              needed: SEGMENT_EDIT_FEATURE,
              declares:
                ability.declares.length === 0
                  ? t("editor:segment.declaresNothing")
                  : ability.declares.join(", "),
            })
          : null;

  return (
    <button
      data-testid="segment-open"
      disabled={blocked !== null}
      onClick={() =>
        useEditorStore.getState().openSegmentRepaint({ nodeId, assetId })
      }
      title={blocked ?? t("editor:segment.openHint")}
      type="button"
    >
      {t("editor:segment.open")}
    </button>
  );
}

/**
 * The way into continuing a shot from a picture taken out of a film.
 *
 * Offered on the card of a captured frame and nowhere else: what it opens is a
 * choice of the video card the picture is to start, and the choice is the
 * reader's.
 */
export function NextFirstFrameButton({
  nodeId,
  assetId,
}: {
  nodeId: NodeId;
  assetId: AssetId;
}) {
  const { t } = useTranslation();
  return (
    <button
      data-testid="frame-continue"
      onClick={() =>
        useEditorStore.getState().openFrameContinuation({ nodeId, assetId })
      }
      title={t("editor:frames.continueHint")}
      type="button"
    >
      {t("editor:frames.continue")}
    </button>
  );
}
