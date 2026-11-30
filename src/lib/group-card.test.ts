import { describe, expect, it } from "vitest";
import {
  groupCardHeader,
  imageCountLabel,
  moreMembersLabel,
  summarizeCreators,
  thumbnailLabel,
} from "./group-card";

const label = (type: string) => (type === "TITLE" ? "Collection" : type.charAt(0) + type.slice(1).toLowerCase());

const member = (
  id: number,
  sourceType: string,
  extra: Partial<{ sourceId: string; title: string | null; translatedTitle: string | null }> = {}
) => ({
  id,
  sourceType,
  sourceId: extra.sourceId ?? String(id),
  title: extra.title ?? null,
  translatedTitle: extra.translatedTitle ?? null,
});

describe("groupCardHeader", () => {
  it("headlines a Pixiv work with its sibling collection's title and links the Pixiv group", () => {
    const header = groupCardHeader(
      [member(48262, "TITLE", { title: "小テスト", translatedTitle: "In-class quiz" }), member(48261, "PIXIV")],
      label
    );

    expect(header.primary.id).toBe(48261);
    expect(header.headline).toBe("In-class quiz");
    expect(header.isTitled).toBe(true);
    expect(header.originalTitle).toBe("小テスト");
    expect(header.extraSources).toEqual([]);
    expect(header.hiddenTitleCount).toBe(0);
  });

  it("falls back to '<source label> <source id>' for an untitled family", () => {
    const header = groupCardHeader([member(7, "TWITTER", { sourceId: "1790000000" })], label);

    expect(header.headline).toBe("Twitter 1790000000");
    expect(header.isTitled).toBe(false);
  });

  it("bounds a 95-title family to one headline plus a hidden count", () => {
    const titles = Array.from({ length: 95 }, (_, i) => member(100 + i, "TITLE", { title: `promo ${i}` }));
    const header = groupCardHeader(titles, label);

    expect(header.primary.id).toBe(100);
    expect(header.headline).toBe("promo 0");
    expect(header.extraSources).toEqual([]);
    expect(header.hiddenTitleCount).toBe(94);
    expect(moreMembersLabel(header.hiddenTitleCount, header.hiddenSourceCount)).toBe("+94 more titles");
  });

  it("shows at most the configured number of other sources and counts the rest", () => {
    const header = groupCardHeader(
      [member(1, "PIXIV"), member(2, "TWITTER"), member(3, "DANBOORU"), member(4, "GELBOORU"), member(5, "TITLE", { title: "t" })],
      label,
      2
    );

    expect(header.primary.id).toBe(1);
    expect(header.extraSources.map((g) => g.id)).toEqual([2, 3]);
    expect(header.hiddenSourceCount).toBe(1);
    expect(header.hiddenTitleCount).toBe(0);
  });

  it("throws on an empty family", () => {
    expect(() => groupCardHeader([], label)).toThrow();
  });
});

describe("moreMembersLabel", () => {
  it("returns null when nothing is hidden", () => {
    expect(moreMembersLabel(0, 0)).toBeNull();
  });

  it("pluralises titles and sources and combines both", () => {
    expect(moreMembersLabel(1, 0)).toBe("+1 more title");
    expect(moreMembersLabel(0, 1)).toBe("+1 more source");
    expect(moreMembersLabel(0, 3)).toBe("+3 more sources");
    expect(moreMembersLabel(3, 2)).toBe("+3 more titles and 2 sources");
  });
});

describe("summarizeCreators", () => {
  it("names the first two and counts the rest, including ones truncated upstream", () => {
    expect(summarizeCreators(["a", "b", "c"], 5)).toEqual({ shown: ["a", "b"], hiddenCount: 3 });
  });

  it("does not report hidden creators when all fit", () => {
    expect(summarizeCreators(["a"])).toEqual({ shown: ["a"], hiddenCount: 0 });
    expect(summarizeCreators([])).toEqual({ shown: [], hiddenCount: 0 });
  });
});

describe("thumbnail and count labels", () => {
  it("names thumbnails by 1-based page, with the title when known", () => {
    expect(thumbnailLabel(3, 15)).toBe("Page 3 of 15");
    expect(thumbnailLabel(1, 2, "In-class quiz")).toBe("In-class quiz, page 1 of 2");
  });

  it("labels the image count", () => {
    expect(imageCountLabel(1)).toBe("1 image");
    expect(imageCountLabel(15)).toBe("15 images");
  });
});
