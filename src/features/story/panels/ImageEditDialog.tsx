import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { assetUrl } from "../../../api/assets";
import { errorText } from "../../../api/client";
import type { StoryJobItemDraft, StoryTarget } from "../../../api/story";
import { MAX_PROMPT_LENGTH } from "../../../shared/domain/constants";
import type {
  StoryDocument,
  StoryKeyframe,
} from "../../../shared/domain/types";
import { ModelPicker } from "../../settings/ModelPicker";
import { imageSizeForAspect, jobKey, keyframeArtModel } from "../jobs/plan";
import { useStoryWavesAsk } from "../stores/storyJobStore";

/**
 * One drawn frame, changed by the picture model rather than drawn again.
 *
 * The frame on show travels with the words as its reference, so what the
 * reader describes is a change to this picture and not a new one from nothing.
 * The answer lands in the place as its newest take, beside the picture it was
 * made from.
 */
export function ImageEditDialog({
  story,
  chapterId,
  actId,
  keyframe,
  index,
  referenceAssetId,
  onClose,
}: {
  story: StoryDocument;
  chapterId: string;
  actId: string;
  keyframe: StoryKeyframe;
  /** The frame's place in the act, counted from one, as the title names it. */
  index: number;
  referenceAssetId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const runArt = useStoryWavesAsk();
  const target: StoryTarget = {
    kind: "keyframeArt",
    chapterId,
    actId,
    keyframeId: keyframe.id,
  };
  const [instruction, setInstruction] = useState("");
  const [model, setModel] = useState<string | null>(() =>
    keyframeArtModel(story, target),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trouble, setTrouble] = useState<{
    message: string;
    detail?: string;
  } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const send = async () => {
    if (busy) return;
    const words = instruction.trim();
    if (words === "") {
      setError(t("story:storyboard.imageEditEmpty"));
      return;
    }
    setBusy(true);
    setError(null);
    setTrouble(null);
    const item: StoryJobItemDraft = {
      id: jobKey(target),
      target,
      capability: "image",
      prompt: words,
      name: t("story:storyboard.imageEditAssetName", { index }),
      inputs: [{ role: "reference", assetId: referenceAssetId }],
      params: { size: imageSizeForAspect(story.brief.aspect) },
    };
    try {
      const started = await runArt(story.id, "keyframeArt", [
        { model, items: [item] },
      ]);
      // Nothing started: the room has already said why where the ask was made.
      if (started.length === 0) {
        setBusy(false);
        return;
      }
      onClose();
    } catch (problem) {
      const said = errorText(problem);
      setTrouble({
        message: said.message,
        ...(said.detail === undefined ? {} : { detail: said.detail }),
      });
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="presentation"
    >
      <div
        aria-labelledby="story-image-edit-title"
        aria-modal="true"
        className="dialog story-image-edit"
        data-testid="story-image-edit-dialog"
        role="dialog"
      >
        <header className="dialog-head">
          <h2 id="story-image-edit-title">
            {t("story:storyboard.imageEdit")} ·{" "}
            {t("story:storyboard.imagePromptFrame", { index })}
          </h2>
          <button
            aria-label={t("story:panels.close")}
            className="dialog-close"
            data-testid="story-image-edit-close"
            onClick={onClose}
            type="button"
          >
            ✕
          </button>
        </header>
        <p className="dialog-note">{t("story:storyboard.imageEditHint")}</p>

        <figure className="story-image-edit-reference">
          <img
            alt={t("story:storyboard.imageEditReference")}
            data-testid="story-image-edit-reference"
            decoding="async"
            src={assetUrl(referenceAssetId)}
          />
          <figcaption>{t("story:storyboard.imageEditReference")}</figcaption>
        </figure>

        <label className="dialog-field">
          <span>{t("story:storyboard.imageEditInstruction")}</span>
          <textarea
            aria-label={t("story:storyboard.imageEditInstruction")}
            autoFocus
            className="story-video-prompt-text story-image-edit-text"
            data-testid="story-image-edit-instruction"
            maxLength={MAX_PROMPT_LENGTH}
            onChange={(event) => {
              setInstruction(event.target.value);
              setError(null);
            }}
            placeholder={t("story:storyboard.imageEditPlaceholder")}
            rows={5}
            value={instruction}
          />
        </label>

        <ModelPicker
          capability="image"
          disabled={busy}
          label={t("story:storyboard.imageEditModel")}
          noneLabel={t("story:storyboard.imageEditModelDefault")}
          onChange={setModel}
          testId="story-image-edit-model"
          value={model}
        />

        {error !== null && (
          <p className="story-video-prompt-error" role="alert">
            {error}
          </p>
        )}
        {trouble !== null && (
          <div className="story-video-prompt-error" role="alert">
            <p>{trouble.message}</p>
            {trouble.detail !== undefined && (
              <details>
                <summary>{t("common:promptIssues.detail")}</summary>
                <pre>{trouble.detail}</pre>
              </details>
            )}
          </div>
        )}

        <div className="dialog-actions">
          <button onClick={onClose} type="button">
            {t("story:panels.cancel")}
          </button>
          <button
            className="primary"
            data-testid="story-image-edit-send"
            disabled={busy}
            onClick={() => void send()}
            type="button"
          >
            {busy
              ? t("story:storyboard.imageEditSending")
              : t("story:storyboard.imageEditSend")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
