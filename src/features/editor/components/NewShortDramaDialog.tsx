import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  STORY_IDEA_MAX,
  STORY_NAME_MAX,
  type FolderId,
} from "../../../shared/domain";
import { createShortDrama, nextShortDramaName } from "../interactions/script";
import { useProjectStore } from "../stores/projectStore";

/** Names and describes a production canvas before creating it without a model. */
export function NewShortDramaDialog({
  folderId,
  onClose,
}: {
  folderId: FolderId | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(() => {
    const moka = useProjectStore.getState().moka;
    return moka ? nextShortDramaName(moka) : "";
  });
  const [idea, setIdea] = useState("");

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);

  const submit = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (createShortDrama(folderId, trimmed, idea)) onClose();
  };

  return (
    <div className="dialog-backdrop" onClick={onClose} role="presentation">
      <form
        aria-labelledby="new-short-drama-title"
        aria-modal="true"
        className="dialog"
        data-testid="new-short-drama-dialog"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        role="dialog"
      >
        <header className="dialog-head">
          <h2 id="new-short-drama-title">{t("editor:shortDrama.title")}</h2>
          <button
            aria-label={t("editor:action.close")}
            className="dialog-close"
            onClick={onClose}
            type="button"
          >
            ✕
          </button>
        </header>
        <label className="dialog-field">
          <span>{t("editor:shortDrama.name")}</span>
          <input
            autoFocus
            maxLength={STORY_NAME_MAX}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.target.select()}
            value={name}
          />
        </label>
        <label className="dialog-field">
          <span>{t("editor:shortDrama.idea")}</span>
          <textarea
            maxLength={STORY_IDEA_MAX}
            onChange={(event) => setIdea(event.target.value)}
            placeholder={t("editor:shortDrama.ideaPlaceholder")}
            rows={6}
            value={idea}
          />
        </label>
        <p className="settings-hint">{t("editor:shortDrama.defaultsHint")}</p>
        <div className="dialog-actions">
          <button onClick={onClose} type="button">
            {t("editor:action.cancel")}
          </button>
          <button
            className="primary"
            disabled={name.trim() === ""}
            type="submit"
          >
            {t("editor:shortDrama.create")}
          </button>
        </div>
      </form>
    </div>
  );
}
