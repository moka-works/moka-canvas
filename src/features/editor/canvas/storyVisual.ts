import {
  effectiveStoryLink,
  type MokaFile,
  type StoryNodeLink,
} from "../../../shared/domain";
import { i18n } from "../../../shared/i18n";

/** Card-visible story state, kept free of the Leafer runtime for pure tests. */
export interface NodeStoryVisual {
  /** Effective mode and live-target health; compared across project pushes. */
  signature: string;
  /** Short, already-localized card label. */
  label: string;
  invalid: boolean;
}

/** The card-visible reading of a link against the live story. */
export function storyLinkVisual(
  moka: Pick<MokaFile, "stories">,
  link: StoryNodeLink | undefined,
): NodeStoryVisual | null {
  const effective = effectiveStoryLink(moka, link);
  if (
    effective === undefined ||
    (effective.mode === "production" && effective.invalidReason === undefined)
  ) {
    return null;
  }
  const reason = effective.invalidReason;
  return {
    signature: `${effective.mode}:${reason ?? "ok"}`,
    label:
      reason === undefined
        ? i18n.t("editor:storyLink.draft")
        : i18n.t("editor:storyLink.cardInvalid", {
            reason: i18n.t(`editor:storyLink.${reason}`),
          }),
    invalid: reason !== undefined,
  };
}

export function sameStory(
  one: NodeStoryVisual | null,
  other: NodeStoryVisual | null,
): boolean {
  return one?.signature === other?.signature;
}
