import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import type { StoryElementKind } from "../../../shared/domain/types";

/** One picture a bulk press would draw, as the dialog lists it. */
export type BulkDrawItem = {
  /** The element whose card the press asks about. */
  elementId: string;
  name: string;
  kind: StoryElementKind;
  /** The form the picture belongs to, where it is not the element's own. */
  form?: string;
  /** The picture the row shows: a drawing the element has, or its placeholder. */
  thumbnail: string;
};

/**
 * What a bulk press is about to draw, one row per picture.
 *
 * A press over the whole cast is the most expensive thing the step does, and
 * the reader should be able to read the list before paying for it. Every row
 * is a way to the card it names — picking one closes the dialog and brings the
 * card into view — while the drawing itself waits for the confirm beneath the
 * list. Cancelling, Esc, or the backdrop all leave the press unmade.
 */
export function BulkDrawDialog({
  title,
  lead,
  items,
  confirm,
  testId,
  onPick,
  onCancel,
  onConfirm,
}: {
  title: string;
  lead: string;
  items: BulkDrawItem[];
  confirm: string;
  testId: string;
  /** A row asked for: leave the dialog and bring that element's card in view. */
  onPick: (elementId: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return createPortal(
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
      role="presentation"
    >
      <div
        aria-labelledby={`${testId}-title`}
        aria-modal="true"
        className="dialog bulk-draw"
        data-testid={testId}
        role="dialog"
      >
        <h2 id={`${testId}-title`}>{title}</h2>
        <p className="bulk-draw-lead">{lead}</p>
        <ul aria-label={title} className="bulk-draw-list">
          {items.map((item, at) => (
            <li key={`${item.elementId}:${item.form ?? ""}`}>
              <button
                className="bulk-draw-row"
                data-element-id={item.elementId}
                data-testid={`${testId}-item-${at}`}
                onClick={() => onPick(item.elementId)}
                type="button"
              >
                <img
                  alt=""
                  className="bulk-draw-thumb"
                  decoding="async"
                  loading="lazy"
                  src={item.thumbnail}
                />
                <span className="bulk-draw-kind">
                  {t(`story:element.${item.kind}`)}
                </span>
                <span className="bulk-draw-name">{item.name}</span>
                {item.form !== undefined && (
                  <span className="bulk-draw-form">{item.form}</span>
                )}
                <span className="bulk-draw-go" aria-hidden="true">
                  ›
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="dialog-actions">
          <button
            data-testid={`${testId}-cancel`}
            onClick={onCancel}
            type="button"
          >
            {t("story:panels.cancel")}
          </button>
          <button
            autoFocus
            className="primary"
            data-testid={`${testId}-confirm`}
            disabled={items.length === 0}
            onClick={onConfirm}
            type="button"
          >
            {confirm}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
