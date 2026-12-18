import type { StoryJobItemDraft } from "../../../api/story";
import {
  currentTake,
  elementForms,
  targetKey,
  type StoryDocument,
  type StoryElement,
  type StoryElementVariant,
} from "../../../shared/domain";
import type { PlaceBusy } from "../../story/jobs/places";
import {
  jobKey,
  planElementArtWaves,
  type ElementArtWave,
} from "../../story/jobs/plan";

const EMPTY_SLOT = { takes: [] };

export type CanvasElementArtScope = "selected" | "main" | "turnaround" | "all";

export interface CanvasElementArtTarget {
  elementId: string;
  view: "main" | "turnaround";
  variantId?: string;
  count?: number;
}

/**
 * The missing places in one batch scope. A turnaround is included only when
 * its main picture exists, matching the planner's reference contract. Places
 * already queued or running are not paid for a second time.
 */
export function canvasElementArtTargets(
  story: StoryDocument,
  scope: CanvasElementArtScope,
  selected: ReadonlySet<string>,
  busy: ReadonlyMap<string, PlaceBusy>,
): CanvasElementArtTarget[] {
  const targets: CanvasElementArtTarget[] = [];
  for (const element of story.elements) {
    if (scope === "selected" && !selected.has(element.id)) continue;
    for (const form of elementForms(element)) {
      const main = form === undefined ? element.main : form.main;
      const turnaround =
        form === undefined ? element.turnaround : form.turnaround;
      const mainMissing = currentTake(main) === undefined;
      const turnaroundMissing =
        element.kind === "character" &&
        !mainMissing &&
        currentTake(turnaround ?? EMPTY_SLOT) === undefined;
      const views =
        scope === "main"
          ? (["main"] as const)
          : scope === "turnaround"
            ? (["turnaround"] as const)
            : (["main", "turnaround"] as const);
      for (const view of views) {
        if (view === "main" ? !mainMissing : !turnaroundMissing) continue;
        const variantId = form?.id;
        const key = targetKey({
          kind: "element",
          elementId: element.id,
          view,
          ...(variantId === undefined ? {} : { variantId }),
        });
        if (busy.has(key)) continue;
        targets.push({
          elementId: element.id,
          view,
          ...(variantId === undefined ? {} : { variantId }),
        });
      }
    }
  }
  return targets;
}

export interface CanvasElementArtPreflightRow {
  item: StoryJobItemDraft;
  element: StoryElement;
  variant?: StoryElementVariant;
  model: string | null;
  pictures: number;
  referenceAssetIds: string[];
}

export interface CanvasElementArtPreflight {
  waves: ElementArtWave[];
  rows: CanvasElementArtPreflightRow[];
  pictures: number;
}

/** Plans exactly what the one confirmation will send, including its models. */
export function planCanvasElementArt(
  story: StoryDocument,
  targets: CanvasElementArtTarget[],
): CanvasElementArtPreflight {
  const waves = planElementArtWaves(story, targets);
  const grouped = new Map<string, CanvasElementArtPreflightRow>();
  for (const wave of waves) {
    for (const item of wave.items) {
      const target = item.target;
      if (target.kind !== "elementArt") continue;
      const element = story.elements.find(
        (held) => held.id === target.elementId,
      );
      if (element === undefined) continue;
      const variant = (element.variants ?? []).find(
        (held) => held.id === target.variantId,
      );
      // A multi-picture ask is expanded into one job item per picture. The
      // preflight is one row per view, with the number of those items shown as
      // its picture count rather than pretending each copy is another view.
      const key = `${wave.model ?? ""}:${jobKey(target)}`;
      const held = grouped.get(key);
      if (held !== undefined) {
        held.pictures += 1;
        continue;
      }
      grouped.set(key, {
        item,
        element,
        ...(variant === undefined ? {} : { variant }),
        model: wave.model,
        pictures: 1,
        referenceAssetIds: item.inputs?.map((input) => input.assetId) ?? [],
      });
    }
  }
  const rows = [...grouped.values()];
  return {
    waves,
    rows,
    pictures: rows.reduce((sum, row) => sum + row.pictures, 0),
  };
}
