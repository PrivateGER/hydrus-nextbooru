import { describe, expect, it } from "vitest";
import {
  type FamilyMember,
  INLINE_SOURCE_LINK_LIMIT,
  familyDisplayName,
  familyHeader,
  groupPagePath,
  groupPageWindow,
  isRedundantTranslation,
  memberLabel,
  memberLinkLabel,
  otherMembersSummary,
} from "./group-detail-view";

function member(overrides: Partial<FamilyMember> & Pick<FamilyMember, "id" | "sourceType">): FamilyMember {
  return {
    sourceId: String(overrides.id),
    title: null,
    translatedTitle: null,
    sourceLanguage: null,
    targetLanguage: null,
    ...overrides,
  };
}

const pixiv = member({ id: 48261, sourceType: "PIXIV", sourceId: "107817094" });
const quiz = member({
  id: 48262,
  sourceType: "TITLE",
  sourceId: "abc",
  title: "随堂测验",
  translatedTitle: "In-class quiz",
  sourceLanguage: "zh",
  targetLanguage: "en",
});

describe("groupPageWindow", () => {
  it("pages members and computes the offset", () => {
    expect(groupPageWindow(1, 856, 60)).toEqual({ page: 1, totalPages: 15, offset: 0 });
    expect(groupPageWindow(2, 856, 60)).toEqual({ page: 2, totalPages: 15, offset: 60 });
    expect(groupPageWindow(15, 856, 60)).toEqual({ page: 15, totalPages: 15, offset: 840 });
  });

  it("clamps out-of-range pages", () => {
    expect(groupPageWindow(99, 856, 60).page).toBe(15);
    expect(groupPageWindow(0, 856, 60).page).toBe(1);
    expect(groupPageWindow(Number.NaN, 10, 60).page).toBe(1);
  });

  it("keeps one page for an empty group", () => {
    expect(groupPageWindow(3, 0, 60)).toEqual({ page: 1, totalPages: 1, offset: 0 });
  });
});

describe("groupPagePath", () => {
  it("omits the query string on page 1", () => {
    expect(groupPagePath(7, 1)).toBe("/groups/7");
    expect(groupPagePath(7, 3)).toBe("/groups/7?page=3");
  });
});

describe("familyHeader", () => {
  it("gives a Pixiv group and its title sibling the same identity", () => {
    for (const current of [pixiv.id, quiz.id]) {
      const header = familyHeader([quiz, pixiv], current);
      expect(header.name).toBe("In-class quiz");
      expect(header.originalTitle).toBe("随堂测验");
      expect(header.titleMember?.id).toBe(quiz.id);
      expect(header.primary.id).toBe(pixiv.id);
      expect(header.sourceTypes).toEqual(["PIXIV", "TITLE"]);
      expect(header.sourceMembers.map((g) => g.id)).toEqual([pixiv.id]);
    }
  });

  it("lists every other member except the viewed one", () => {
    expect(familyHeader([quiz, pixiv], pixiv.id).otherMembers.map((g) => g.id)).toEqual([quiz.id]);
    expect(familyHeader([quiz, pixiv], quiz.id).otherMembers.map((g) => g.id)).toEqual([pixiv.id]);
  });

  it("falls back to the primary's source name when nobody has a title", () => {
    expect(familyHeader([pixiv], pixiv.id).name).toBe("Pixiv 107817094");
    expect(familyDisplayName([pixiv])).toBe("Pixiv 107817094");
  });

  it("collapses a 95-collection family into one badge per source type", () => {
    const titles = Array.from({ length: 95 }, (_, i) =>
      member({ id: 100 + i, sourceType: "TITLE", title: `promo ${i}` })
    );
    const header = familyHeader(titles, 150);
    expect(header.name).toBe("promo 0");
    expect(header.otherTitleCount).toBe(94);
    expect(header.sourceTypes).toEqual(["TITLE"]);
    expect(header.otherMembers).toHaveLength(94);
  });

  it("caps inline source links", () => {
    const sources = Array.from({ length: INLINE_SOURCE_LINK_LIMIT + 2 }, (_, i) =>
      member({ id: 10 + i, sourceType: i % 2 ? "TWITTER" : "PIXIV" })
    );
    const header = familyHeader(sources, 10);
    expect(header.sourceMembers).toHaveLength(INLINE_SOURCE_LINK_LIMIT + 2);
    expect(header.inlineSourceMembers).toHaveLength(INLINE_SOURCE_LINK_LIMIT);
  });
});

describe("otherMembersSummary", () => {
  it("names the kind of the other members", () => {
    expect(otherMembersSummary([quiz])).toBe("Also listed under 1 other collection");
    expect(otherMembersSummary([quiz, quiz])).toBe("Also listed under 2 other collections");
    expect(otherMembersSummary([pixiv])).toBe("Also listed under 1 other source");
    expect(otherMembersSummary([pixiv, quiz])).toBe("Also listed under 2 other collections/sources");
  });
});

describe("memberLabel", () => {
  it("prefers the translated title, then the title, then the source name", () => {
    expect(memberLabel(quiz)).toBe("In-class quiz");
    expect(memberLabel({ ...quiz, translatedTitle: null })).toBe("随堂测验");
    expect(memberLabel(pixiv)).toBe("Pixiv 107817094");
  });
});

describe("memberLinkLabel", () => {
  it("names the absolute ordinal", () => {
    expect(memberLinkLabel(3, 856)).toBe("Page 3 of 856");
  });
});

describe("isRedundantTranslation", () => {
  const t = (translatedTitle: string | null, sourceLanguage: string | null, targetLanguage: string | null) => ({
    translatedTitle,
    sourceLanguage,
    targetLanguage,
  });

  it("flags a translation identical to the original", () => {
    expect(isRedundantTranslation("untitled", t("Untitled ", "ja", "en"))).toBe(true);
  });

  it("flags a translation into the title's own language", () => {
    expect(isRedundantTranslation("the loop -", t("The Loop", "EN", "en"))).toBe(true);
  });

  it("keeps real foreign-language translations", () => {
    expect(isRedundantTranslation("随堂测验", t("In-class quiz", "zh", "en"))).toBe(false);
    expect(isRedundantTranslation("随堂测验", t("In-class quiz", null, null))).toBe(false);
  });

  it("is false without a translation", () => {
    expect(isRedundantTranslation("随堂测验", null)).toBe(false);
    expect(isRedundantTranslation("随堂测验", t(null, null, null))).toBe(false);
  });
});
