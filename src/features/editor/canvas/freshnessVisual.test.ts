import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { i18n } from "../../../shared/i18n";
import type { NodeFreshness } from "../runFreshness";
import { freshnessVisual, sameFreshness } from "./freshnessVisual";

function freshness(held: Partial<NodeFreshness> = {}): NodeFreshness {
  return {
    storyDrift: false,
    resultStale: false,
    resultStaleVisible: false,
    archiveDrift: false,
    digestReady: true,
    currentDigest: null,
    primaryResult: null,
    runMatchesPrimary: true,
    ...held,
  };
}

const STORY = i18n.t("editor:freshness.storyDrift");
const RESULT = i18n.t("editor:freshness.resultStale");
const ARCHIVE = i18n.t("editor:freshness.archiveDrift");

describe("card freshness", () => {
  it("says nothing while all three questions are answered with no", () => {
    expect(freshnessVisual(freshness())).toBeNull();
  });

  it("names each state on its own", () => {
    expect(freshnessVisual(freshness({ storyDrift: true }))?.label).toBe(STORY);
    expect(
      freshnessVisual(
        freshness({ resultStale: true, resultStaleVisible: true }),
      )?.label,
    ).toBe(RESULT);
    expect(freshnessVisual(freshness({ archiveDrift: true }))?.label).toBe(
      ARCHIVE,
    );
  });

  it("keeps all three on one card, in one order, however they combine", () => {
    const all = freshness({
      storyDrift: true,
      resultStale: true,
      resultStaleVisible: true,
      archiveDrift: true,
    });
    expect(freshnessVisual(all)?.label).toBe(
      [STORY, RESULT, ARCHIVE].join(" · "),
    );

    const two = freshness({ storyDrift: true, archiveDrift: true });
    expect(freshnessVisual(two)?.label).toBe([STORY, ARCHIVE].join(" · "));
  });

  it("hides only the dismissed result line and still reads as stale", () => {
    const dismissed = freshness({
      resultStale: true,
      resultStaleVisible: false,
    });
    expect(freshnessVisual(dismissed)).toBeNull();
    // The planner's fact is untouched, and a card that is stale for another
    // reason still says so.
    const alsoArchived = freshness({
      resultStale: true,
      resultStaleVisible: false,
      archiveDrift: true,
    });
    expect(freshnessVisual(alsoArchived)?.label).toBe(ARCHIVE);
  });

  it("marks a card stale only when its result line is the one showing", () => {
    expect(
      freshnessVisual(
        freshness({ resultStale: true, resultStaleVisible: true }),
      )?.stale,
    ).toBe(true);
    expect(freshnessVisual(freshness({ storyDrift: true }))?.stale).toBe(false);
  });

  it("redraws a card only when what it says changed", () => {
    const one = freshnessVisual(freshness({ archiveDrift: true }));
    expect(
      sameFreshness(one, freshnessVisual(freshness({ archiveDrift: true }))),
    ).toBe(true);
    expect(
      sameFreshness(one, freshnessVisual(freshness({ storyDrift: true }))),
    ).toBe(false);
    expect(sameFreshness(one, null)).toBe(false);
    expect(sameFreshness(null, null)).toBe(true);
  });
});

describe("freshness words", () => {
  function catalogue(locale: "en" | "zh"): Record<string, unknown> {
    return JSON.parse(
      readFileSync(`src/shared/i18n/locales/${locale}/editor.json`, "utf8"),
    ) as Record<string, unknown>;
  }

  it("carries the same freshness keys in both languages", () => {
    const en = catalogue("en").freshness as Record<string, string>;
    const zh = catalogue("zh").freshness as Record<string, string>;
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const [key, words] of Object.entries(en)) {
      expect(words.length, `en freshness.${key}`).toBeGreaterThan(0);
      expect(zh[key].length, `zh freshness.${key}`).toBeGreaterThan(0);
    }
  });

  it("names the dismissal in the undo history in both languages", () => {
    const en = catalogue("en").history as Record<string, string>;
    const zh = catalogue("zh").history as Record<string, string>;
    expect(en.dismissStale.length).toBeGreaterThan(0);
    expect(zh.dismissStale.length).toBeGreaterThan(0);
  });
});
