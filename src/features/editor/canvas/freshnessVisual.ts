import { i18n } from "../../../shared/i18n";
import type { NodeFreshness } from "../runFreshness";

/** Card-visible freshness, with the three states kept in a fixed order. */
export interface NodeFreshnessVisual {
  signature: string;
  label: string;
  stale: boolean;
}

export function freshnessVisual(
  freshness: NodeFreshness,
): NodeFreshnessVisual | null {
  const labels: string[] = [];
  if (freshness.storyDrift) {
    labels.push(i18n.t("editor:freshness.storyDrift"));
  }
  if (freshness.resultStaleVisible) {
    labels.push(i18n.t("editor:freshness.resultStale"));
  }
  if (freshness.archiveDrift) {
    labels.push(i18n.t("editor:freshness.archiveDrift"));
  }
  if (labels.length === 0) return null;
  return {
    signature: labels.join("|"),
    label: labels.join(" · "),
    stale: freshness.resultStaleVisible,
  };
}

export function sameFreshness(
  one: NodeFreshnessVisual | null,
  other: NodeFreshnessVisual | null,
): boolean {
  return one?.signature === other?.signature;
}
