import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  effectiveStoryLink,
  type AssetId,
  type CanvasDocument,
  type WorkflowNode,
} from "../../../shared/domain";
import { LocalCandidates } from "../components/LocalCandidates";
import {
  GRID_CHOICES,
  fileLocalResult,
  localCandidates,
} from "../interactions/localRework";
import { useEditorStore } from "../stores/editorStore";
import { useProjectStore } from "../stores/projectStore";

/**
 * What can be done to a picture card's own picture without spending anything.
 *
 * Three things sit here, and none of them asks a model:
 *
 * - the one entry into changing a picture by hand, which opens the two ways
 *   that already exist — words for the whole picture and a marked region — on
 *   this card's own picture, prompt and model;
 * - splitting a grid picture into its cells, which files one candidate per
 *   cell on this card and leaves the grid itself where it is;
 * - the candidates a deterministic tool made of this card's picture, each with
 *   what it was made from and the one guarded way it may become the story's
 *   current take.
 */
export function ReworkSection({
  canvas,
  node,
}: {
  canvas: CanvasDocument;
  node: WorkflowNode;
}) {
  const { t } = useTranslation();
  const moka = useProjectStore((state) => state.moka);
  const remembered = useEditorStore((state) => state.gridChoices[node.id]);
  const [tuning, setTuning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  if (node.kind !== "image" || moka === null) return null;
  const assetId = (node.data as { assetId?: AssetId }).assetId;
  if (assetId === undefined) return null;
  const link = effectiveStoryLink(moka, node.story);
  const production =
    link?.mode === "production" && link.invalidReason === undefined;
  const candidates = localCandidates(node);

  const openWords = () => {
    setTuning(false);
    useEditorStore.getState().selectOnly(node.id);
    useEditorStore.getState().openPromptPanel(node.id, true);
  };
  const openRegion = () => {
    setTuning(false);
    useEditorStore
      .getState()
      .openPictureTool({ nodeId: node.id, assetId, tool: "repaint" });
  };
  const split = async (grid: { rows: number; cols: number }) => {
    setBusy(true);
    setRefused(null);
    try {
      const outcome = await fileLocalResult(canvas.id, node.id, "split", grid);
      if (!outcome.ok) setRefused(outcome.reason);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="inspector-section" data-testid="rework-section">
      <h3>{t("editor:rework.title")}</h3>
      {production && (
        <>
          <div className="inspector-actions">
            <button
              aria-expanded={tuning}
              data-testid="rework-fine-tune"
              onClick={() => setTuning((held) => !held)}
              type="button"
            >
              {t("editor:rework.fineTune")}
            </button>
          </div>
          {tuning && (
            <div
              className="inspector-actions"
              data-testid="rework-fine-tune-ways"
            >
              <p className="inspector-empty">
                {t("editor:rework.fineTuneNote")}
              </p>
              <button
                data-testid="rework-whole-picture"
                onClick={openWords}
                type="button"
              >
                {t("editor:rework.wholePicture")}
              </button>
              <button
                data-testid="rework-marked-region"
                onClick={openRegion}
                type="button"
              >
                {t("editor:rework.markedRegion")}
              </button>
            </div>
          )}
        </>
      )}
      <div className="inspector-actions">
        {GRID_CHOICES.map((grid) => (
          <button
            aria-pressed={
              remembered?.rows === grid.rows && remembered?.cols === grid.cols
            }
            data-testid={`rework-split-${grid.rows}x${grid.cols}`}
            disabled={busy}
            key={`${grid.rows}x${grid.cols}`}
            onClick={() => void split(grid)}
            type="button"
          >
            {t("editor:rework.splitIntoCells")} · {grid.rows} × {grid.cols}
          </button>
        ))}
      </div>
      <p className="inspector-empty">{t("editor:rework.splitHint")}</p>
      {refused !== null && (
        <p
          className="inspector-error"
          data-testid="rework-refused"
          role="alert"
        >
          {refused}
        </p>
      )}
      <LocalCandidates
        canvasId={canvas.id}
        nodeId={node.id}
        slots={candidates}
      />
    </section>
  );
}
