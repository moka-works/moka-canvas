import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { assetUrl } from "../../../api";

/**
 * The reference recording a voice copies from, heard in place.
 *
 * A cloning model reads in the voice of the recording it is given, so hearing
 * that recording is the closest a reader can come to hearing the character
 * before anything is filmed. Nothing is generated and nothing is filed: the
 * project's own file is played as it stands.
 */
export function VoiceReferencePlay({
  assetId,
  testId,
}: {
  /** The recording the row resolves to: the card's own, or the narrator's. */
  assetId: string | undefined;
  testId: string;
}) {
  const { t } = useTranslation();
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setPlaying(false);
  }, [assetId]);

  const toggle = () => {
    const element = audio.current;
    if (element === null) return;
    if (element.paused) void element.play()?.catch(() => {});
    else element.pause();
  };

  return (
    <span className="story-voice-tryout">
      <button
        className="link"
        data-testid={testId}
        disabled={assetId === undefined}
        onClick={toggle}
        title={
          assetId === undefined ? t("story:elements.voicePlayNone") : undefined
        }
        type="button"
      >
        {playing
          ? t("story:elements.voicePause")
          : t("story:elements.voicePlay")}
      </button>
      {assetId !== undefined && (
        // The recording played as it is, controlled by the press above it.
        <audio
          data-testid={`${testId}-player`}
          key={assetId}
          onEnded={() => setPlaying(false)}
          onPause={() => setPlaying(false)}
          onPlay={() => setPlaying(true)}
          ref={audio}
          src={assetUrl(assetId)}
        />
      )}
    </span>
  );
}
