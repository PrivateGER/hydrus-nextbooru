import { describe, expect, it } from "vitest";
import { SourceType } from "@/generated/prisma/enums";
import { familyTitle, orderFamily, pickPrimaryGroup, sameText } from "./group-family";

const g = (id: number, sourceType: SourceType, title: string | null = null, translatedTitle: string | null = null) => ({
  id,
  sourceType,
  title,
  translatedTitle,
});

describe("pickPrimaryGroup", () => {
  it("prefers the lowest-id non-TITLE group even when a TITLE group has a lower id", () => {
    expect(pickPrimaryGroup([g(5, SourceType.TITLE), g(9, SourceType.PIXIV), g(7, SourceType.TWITTER)]).id).toBe(7);
  });

  it("falls back to the lowest-id group for an all-TITLE family", () => {
    expect(pickPrimaryGroup([g(12, SourceType.TITLE), g(3, SourceType.TITLE)]).id).toBe(3);
  });

  it("rejects an empty family", () => {
    expect(() => pickPrimaryGroup([])).toThrow();
  });
});

describe("orderFamily", () => {
  it("puts the primary first, then sources, then titles", () => {
    const ordered = orderFamily([
      g(4, SourceType.TITLE),
      g(10, SourceType.TWITTER),
      g(2, SourceType.TITLE),
      g(8, SourceType.PIXIV),
    ]);
    expect(ordered.map((x) => x.id)).toEqual([8, 10, 2, 4]);
  });
});

describe("familyTitle", () => {
  it("uses the lowest-id titled member and prefers its translation", () => {
    const t = familyTitle([
      g(1, SourceType.PIXIV),
      g(3, SourceType.TITLE, "随堂测验", "In-class quiz"),
      g(2, SourceType.TITLE, "other", null),
    ]);
    expect(t).toEqual({ title: "other", originalTitle: null, titleGroupId: 2, otherTitleCount: 1 });
  });

  it("exposes the original title only when the translation differs", () => {
    expect(familyTitle([g(3, SourceType.TITLE, "随堂测验", "In-class quiz")]).originalTitle).toBe("随堂测验");
    expect(familyTitle([g(3, SourceType.TITLE, "untitled", "Untitled ")]).originalTitle).toBeNull();
  });

  it("returns no title for an untitled family", () => {
    expect(familyTitle([g(1, SourceType.TWITTER)])).toEqual({
      title: null,
      originalTitle: null,
      titleGroupId: null,
      otherTitleCount: 0,
    });
  });

  it("counts every hidden title for a reused image in many collections", () => {
    const many = Array.from({ length: 95 }, (_, i) => g(100 + i, SourceType.TITLE, `t${i}`));
    expect(familyTitle(many).otherTitleCount).toBe(94);
  });
});

describe("sameText", () => {
  it("ignores case and whitespace runs", () => {
    expect(sameText(" The  Loop", "the loop")).toBe(true);
    expect(sameText("the loop", "the loop 2")).toBe(false);
  });
});
