/**
 * The material an image prompt is planned from, as its rewrite reads it.
 *
 * A frame's picture is drawn from a shot and the cast that stands in it; an
 * element's picture is drawn from that element's own description and the
 * picture it is made from, if any. Both are read here so the dialog can hand
 * the text model the facts the automatic prompt carried, without the prompt
 * itself having to explain them.
 */
import {
  actAt,
  elementForm,
  elementOf,
  formAspect,
  formDescription,
  formName,
  keyframeAt,
  pictureReferenceAsset,
  pictureReferenceAssets,
  stripStoryMentions,
} from "../../../shared/domain/story";
import type { ImagePromptContext } from "../../../shared/prompts/image/promptContext";
import { keyframeCastFor } from "./plan";

/** One shot's picture, as the material it is drawn from. */
export function keyframeArtPromptContext(
  story: Parameters<typeof actAt>[0],
  chapterId: string,
  actId: string,
  keyframeId: string,
): ImagePromptContext | null {
  const chapter = story.chapters.find((held) => held.id === chapterId);
  const act = actAt(story, chapterId, actId);
  const keyframe = keyframeAt(story, { chapterId, actId, keyframeId });
  if (chapter === undefined || act === undefined || keyframe === undefined)
    return null;
  const cast = keyframeCastFor(story, act, keyframe).carried;
  return {
    kind: "frame",
    mode: cast.length > 0 ? "reference" : "generate",
    aspect: story.brief.aspect,
    style: story.brief.style,
    references: cast.map(({ name, description }, at) => ({
      position: at + 1,
      name,
      description,
    })),
    frame: {
      chapter: chapter.title,
      act: act.summary,
      content: stripStoryMentions(keyframe.content),
      shotSize: keyframe.shotSize,
      cameraMove: keyframe.cameraMove,
      angle: keyframe.angle,
    },
  };
}

/** One element's picture, as the material it is drawn from. */
export function elementArtPromptContext(
  story: Parameters<typeof elementOf>[0],
  elementId: string,
  view: "main" | "turnaround",
  variantId?: string,
): ImagePromptContext | null {
  const element = elementOf(story, elementId);
  if (element === undefined) return null;
  const form = elementForm(element, variantId);
  if (variantId !== undefined && form === undefined) return null;
  const name = formName(element, form);
  const description = formDescription(element, form);
  // A main picture follows the cards it names as its references; a turnaround
  // is drawn from the same form's own main picture, so the element itself is
  // the picture it is described from. Naming the wrong one would tell the
  // rewrite a different subject than the one the picture actually shows.
  const references =
    view === "turnaround" ? [] : (form?.references ?? element.references ?? []);
  const travelled = pictureReferenceAssets(story, references).map(
    (assetId, at) => {
      const reference = references.find(
        (held) => pictureReferenceAsset(story, held) === assetId,
      );
      if (reference?.kind === "element") {
        const referenced = elementOf(story, reference.elementId);
        const referencedForm =
          referenced === undefined
            ? undefined
            : elementForm(referenced, reference.variantId);
        if (referenced !== undefined) {
          return {
            position: at + 1,
            name: formName(referenced, referencedForm),
            description: formDescription(referenced, referencedForm),
          };
        }
      }
      // A file on the shelf has no name in the telling; its place among the
      // travelled pictures is the one label every reference can be held by.
      return { position: at + 1, name: `reference picture ${at + 1}` };
    },
  );
  return {
    kind: "element",
    mode: travelled.length > 0 ? "reference" : "generate",
    aspect: view === "turnaround" ? "16:9" : formAspect(story, element, form),
    style: story.brief.style,
    references: travelled,
    element: {
      kind: element.kind,
      name,
      description,
      view,
    },
  };
}
