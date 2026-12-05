import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { MAX_ASSET_NAME_LENGTH } from "../../../shared/domain/constants";
import type { ResourceEntry } from "../../../shared/domain/types";
import { editShelfEntry } from "../../editor/interactions/actions";

/**
 * The file's name, read and written where it stands.
 *
 * A generated picture is filed under the act, shot or element it belongs to,
 * but the name is the reader's: it is how the file is found again on the shelf,
 * so it may be changed from the preview it is read in. The bytes keep their own
 * path — everything points at the file by id — and the write lands as a shelf
 * edit the way every other rename does.
 */
export function AssetName({
  entry,
  fallback,
  testId = "story-lightbox-name",
}: {
  entry: ResourceEntry | undefined;
  fallback: string;
  testId?: string;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(entry?.name ?? fallback);
  const cancelled = useRef(false);

  useEffect(() => {
    if (!editing) setDraft(entry?.name ?? fallback);
  }, [editing, entry?.name, fallback]);

  const start = () => {
    if (entry === undefined) return;
    cancelled.current = false;
    setDraft(entry.name);
    setEditing(true);
  };

  const finish = () => {
    setEditing(false);
    if (entry === undefined) return;
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(entry.name);
      return;
    }
    const name = draft.trim();
    if (name === "" || name === entry.name) {
      setDraft(entry.name);
      return;
    }
    void editShelfEntry(entry, { name });
  };

  if (editing) {
    return (
      <form
        className="story-lightbox-rename"
        onSubmit={(event) => {
          event.preventDefault();
          finish();
        }}
      >
        <input
          aria-label={t("assets:stage.nameAria")}
          autoFocus
          maxLength={MAX_ASSET_NAME_LENGTH}
          onBlur={finish}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              // Escape takes the field back without closing the preview:
              // the window's own Escape closes the lightbox.
              event.preventDefault();
              event.stopPropagation();
              cancelled.current = true;
              event.currentTarget.blur();
            }
          }}
          value={draft}
        />
      </form>
    );
  }

  return (
    <span className="story-lightbox-name" data-testid={testId}>
      <span
        className="story-lightbox-name-text"
        title={entry?.path ?? fallback}
      >
        {entry?.name ?? fallback}
      </span>
      {entry !== undefined && (
        <button
          aria-label={t("assets:stage.renameAria", { name: entry.name })}
          className="link"
          onClick={start}
          title={t("assets:stage.rename")}
          type="button"
        >
          ✎
        </button>
      )}
    </span>
  );
}
