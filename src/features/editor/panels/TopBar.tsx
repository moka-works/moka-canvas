import { useTranslation } from "react-i18next";
import type { BatchMode, BatchScope } from "../../../api/batch";
import { exportCanvasImage } from "../interactions/actions";
import {
  BATCH_MODE_LABEL,
  canvasChapterScope,
} from "../interactions/batchPlan";
import { useBatchPlanStore } from "../stores/batchPlanStore";
import { useActiveCanvas, useProjectStore } from "../stores/projectStore";
import { CanvasTabs } from "./CanvasTabs";
import { DirectorTab } from "./DirectorTab";
import { PageTopBar } from "./PageTopBar";

interface TopBarProps {
  onBack: () => void;
  /** Opens the export question; the dialog itself belongs to the page. */
  onExport: () => void;
}

/** The two shortcuts a board with a story behind it offers: the chapter's gaps. */
const CANVAS_BATCH_MODES: BatchMode[] = ["missing", "stale"];

/**
 * The canvas page's bar: the shared one with the board strip, the two exports
 * this page offers, and — for a board that writes through to a story — what a
 * batch over the chapter on this board would do.
 */
export function TopBar({ onBack, onExport }: TopBarProps) {
  const { t } = useTranslation();
  const canvasDoc = useActiveCanvas();
  const moka = useProjectStore((state) => state.moka);
  // Named only where the board shows one chapter: a board holding several
  // chapters' cards names none of them, and the production bar offers each.
  const chapter = canvasChapterScope(moka, canvasDoc);

  const askBatch = (scope: BatchScope, mode: BatchMode) => {
    if (canvasDoc === null) return;
    useBatchPlanStore.getState().open({ canvasId: canvasDoc.id, scope, mode });
  };

  return (
    <PageTopBar
      current="canvas"
      onHome={onBack}
      actions={
        chapter === null ? null : (
          <div
            aria-label={t("editor:batch.title")}
            className="tool-group"
            role="group"
          >
            {CANVAS_BATCH_MODES.map((mode) => (
              <button
                data-testid={`canvas-batch-${mode}`}
                key={mode}
                onClick={() => askBatch(chapter, mode)}
                type="button"
              >
                {t(BATCH_MODE_LABEL[mode])}
              </button>
            ))}
          </div>
        )
      }
      exportItems={
        <>
          <button
            onClick={onExport}
            role="menuitem"
            title={t("editor:topBar.exportProjectHint")}
            type="button"
          >
            {t("editor:topBar.exportProject")}
          </button>
          <button
            disabled={!canvasDoc || canvasDoc.nodes.length === 0}
            onClick={() => void exportCanvasImage()}
            role="menuitem"
            title={t("editor:topBar.exportImageHint")}
            type="button"
          >
            {t("editor:topBar.exportImage")}
          </button>
        </>
      }
      tabs={
        <>
          <CanvasTabs />
          <DirectorTab />
        </>
      }
    />
  );
}
