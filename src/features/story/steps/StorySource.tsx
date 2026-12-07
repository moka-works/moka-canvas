import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const SUGGESTED_TEXT = ".txt,.md,.markdown,text/plain,text/markdown";

export function Dropzone({
  busy,
  onFile,
}: {
  busy: boolean;
  onFile: (file: File) => void;
}) {
  const { t } = useTranslation();
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement | null>(null);
  return (
    <div
      className={`story-drop${over ? " is-over" : ""}`}
      data-testid="story-drop"
      onDragLeave={() => setOver(false)}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const file = event.dataTransfer.files[0];
        if (file) onFile(file);
      }}
    >
      <p>{busy ? t("story:idea.uploading") : t("story:idea.dropHere")}</p>
      <button
        className="link"
        data-testid="story-choose-file"
        onClick={() => picker.current?.click()}
        type="button"
      >
        {t("story:idea.chooseFile")}
      </button>
      <input
        accept={SUGGESTED_TEXT}
        className="story-file"
        data-testid="story-file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onFile(file);
          event.target.value = "";
        }}
        ref={picker}
        type="file"
      />
      <p className="story-hint">{t("story:idea.accepted")}</p>
    </div>
  );
}
