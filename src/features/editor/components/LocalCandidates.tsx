import { useState } from "react";
import { useTranslation } from "react-i18next";
import { assetUrl } from "../../../api";
import type {
  AssetId,
  CanvasId,
  NodeId,
  ResourceEntry,
  ResultSlot,
} from "../../../shared/domain";
import { buildResourceIndex, formatDuration } from "../canvas/mediaCards";
import { guardedAdopt } from "../interactions/storyAdoption";
import { useProjectStore } from "../stores/projectStore";
import { TOOL_LABELS, type BarEntry } from "../stores/toolPrefs";

/**
 * What a tool that is not on the bar calls itself.
 *
 * A segment repaint files its film with the same source a deterministic tool
 * uses, so the candidate list is the one place both are read from; the tool it
 * names is not one of the bar's own entries.
 */
const OTHER_TOOL_LABELS: Record<string, string> = {
  segmentSplice: "editor:segment.toolLabel",
};

/** What a tool was asked, in the few words that say it. */
function askedFor(params: Record<string, unknown>): string {
  const rows = params.rows;
  const cols = params.cols;
  if (typeof rows === "number" && typeof cols === "number") {
    return `${rows} × ${cols}`;
  }
  if (typeof params.ratio === "string") return params.ratio;
  const inMs = params.inMs;
  const outMs = params.outMs;
  if (typeof inMs === "number" && typeof outMs === "number") {
    return `${formatDuration(inMs)} – ${formatDuration(outMs)}`;
  }
  const region = params.region;
  if (region !== null && typeof region === "object") {
    const held = region as { width?: unknown; height?: unknown };
    if (typeof held.width === "number" && typeof held.height === "number") {
      return `${held.width} × ${held.height}`;
    }
  }
  const target = params.target;
  if (typeof target === "string") return target;
  if (target !== null && typeof target === "object") {
    const held = target as { width?: unknown; height?: unknown };
    if (typeof held.width === "number" && typeof held.height === "number") {
      return `${held.width} × ${held.height}`;
    }
  }
  const yaw = typeof params.yaw === "number" ? params.yaw : null;
  const pitch = typeof params.pitch === "number" ? params.pitch : null;
  if (yaw !== null || pitch !== null) return `${yaw ?? 0}° / ${pitch ?? 0}°`;
  return "";
}

/**
 * The candidates a deterministic tool made of a card's own picture, with what
 * each was made from and the one way it may become the story's take.
 *
 * Nothing here adopts anything by itself: a candidate becomes the story's
 * current take only through the guard, which answers for the card's mode, the
 * story place and the picture the candidate was made from. A refusal is shown
 * whole, in the server's own words, and the story's take stays where it was.
 */
export function LocalCandidates({
  canvasId,
  nodeId,
  slots,
}: {
  canvasId: CanvasId;
  nodeId: NodeId;
  slots: ResultSlot[];
}) {
  const { t } = useTranslation();
  const moka = useProjectStore((state) => state.moka);
  const [busy, setBusy] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  if (slots.length === 0) return null;
  const resources: ReadonlyMap<AssetId, ResourceEntry> = moka
    ? buildResourceIndex(moka)
    : new Map();

  const adopt = async (slotId: string) => {
    setBusy(slotId);
    setRefused(null);
    try {
      const outcome = await guardedAdopt(canvasId, nodeId, slotId);
      if (outcome.outcome === "refused") setRefused(outcome.reason ?? "");
    } finally {
      setBusy(null);
    }
  };

  return (
    <ul className="local-candidates" data-testid="local-candidates">
      {slots.map((slot, index) => {
        const source = slot.source;
        const entry = slot.assetId ? resources.get(slot.assetId) : undefined;
        const from = source ? resources.get(source.fromAssetId) : undefined;
        const toolLabel = source
          ? (TOOL_LABELS[source.tool as BarEntry] ??
            OTHER_TOOL_LABELS[source.tool])
          : undefined;
        const asked = source ? askedFor(source.params) : "";
        const isFilm = (entry?.mime ?? entry?.probe?.mime ?? "").startsWith(
          "video/",
        );
        return (
          <li className="local-candidate" key={slot.id}>
            {slot.assetId &&
              (isFilm ? (
                // A film is shown as the film it is, read no further than its
                // header: a picture element handed a video shows nothing at all.
                <video
                  className="local-candidate-thumb"
                  muted
                  preload="metadata"
                  src={assetUrl(slot.assetId)}
                />
              ) : (
                <img
                  alt=""
                  className="local-candidate-thumb"
                  src={assetUrl(slot.assetId)}
                />
              ))}
            <div className="local-candidate-text">
              <span className="local-candidate-name">
                {entry?.name ??
                  t("editor:rework.candidateNumber", { index: index + 1 })}
              </span>
              {source && (
                <span
                  className="local-candidate-source"
                  data-testid="local-candidate-source"
                >
                  {t("editor:rework.madeBy", {
                    tool: toolLabel ? t(toolLabel) : source?.tool,
                  })}
                  {asked !== "" && ` · ${asked}`}
                  {from &&
                    ` · ${t("editor:rework.madeFrom", { name: from.name })}`}
                </span>
              )}
            </div>
            <button
              data-testid="local-candidate-adopt"
              disabled={busy !== null}
              onClick={() => void adopt(slot.id)}
              type="button"
            >
              {t("editor:rework.setCurrent")}
            </button>
          </li>
        );
      })}
      {refused !== null && (
        <li>
          <p
            className="dialog-error"
            data-testid="local-candidate-refused"
            role="alert"
          >
            {refused}
          </p>
        </li>
      )}
    </ul>
  );
}
