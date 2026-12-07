import { useTranslation } from "react-i18next";
import type { FormatDropReport } from "../../../api/projects";

export function FormatDropsDialog({
  report,
  onClose,
  onCancel,
}: {
  report: FormatDropReport;
  onClose: () => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="dialog-backdrop" role="presentation">
      <div
        aria-labelledby="format-drops-title"
        aria-modal="true"
        className="dialog"
        data-testid="format-drops-dialog"
        role="dialog"
      >
        <h2 id="format-drops-title">{t("app:formatDrops.title")}</h2>
        <p>
          {t("app:formatDrops.summary", {
            droppedNodes: report.droppedNodes,
            droppedEdges: report.droppedEdges,
            droppedFields: report.droppedFields,
          })}
        </p>
        <p>{t("app:formatDrops.originalPreserved")}</p>
        <ul className="missing-asset-list">
          {report.issues.map((issue, index) => (
            <li
              key={`${issue.canvasId}:${issue.nodeId ?? issue.edgeId ?? "canvas"}:${issue.field ?? "part"}:${index}`}
            >
              <strong>{issue.nodeId ?? issue.edgeId ?? issue.canvasId}</strong>
              <span>
                {issue.field
                  ? t("app:formatDrops.field", { field: issue.field })
                  : issue.nodeId
                    ? t("app:formatDrops.node")
                    : issue.edgeId
                      ? t("app:formatDrops.edge")
                      : t("app:formatDrops.canvas")}
              </span>
              <code>{issue.reason}</code>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          {onCancel && (
            <button onClick={onCancel} type="button">
              {t("app:formatDrops.back")}
            </button>
          )}
          <button autoFocus className="primary" onClick={onClose} type="button">
            {t("app:formatDrops.continue")}
          </button>
        </div>
      </div>
    </div>
  );
}
