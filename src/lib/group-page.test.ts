import { describe, expect, it } from "vitest";
import { GROUP_PAGE_SIZE, groupPageForOrdinal, groupPageHref, parseGroupPageParam } from "./group-page";

describe("groupPageForOrdinal", () => {
  it("maps page boundaries", () => {
    expect(groupPageForOrdinal(1)).toBe(1);
    expect(groupPageForOrdinal(GROUP_PAGE_SIZE)).toBe(1);
    expect(groupPageForOrdinal(GROUP_PAGE_SIZE + 1)).toBe(2);
    expect(groupPageForOrdinal(856)).toBe(Math.ceil(856 / GROUP_PAGE_SIZE));
  });

  it("treats invalid ordinals as page 1", () => {
    expect(groupPageForOrdinal(0)).toBe(1);
    expect(groupPageForOrdinal(-4)).toBe(1);
    expect(groupPageForOrdinal(Number.NaN)).toBe(1);
  });
});

describe("groupPageHref", () => {
  it("links the first page without an ordinal", () => {
    expect(groupPageHref(7)).toBe("/groups/7");
  });

  it("anchors ordinals and names the page past the first", () => {
    expect(groupPageHref(7, 3)).toBe("/groups/7#p3");
    expect(groupPageHref(7, GROUP_PAGE_SIZE + 2)).toBe(`/groups/7?page=2#p${GROUP_PAGE_SIZE + 2}`);
  });

  it("ignores invalid ordinals", () => {
    expect(groupPageHref(7, 0)).toBe("/groups/7");
  });
});

describe("parseGroupPageParam", () => {
  it("accepts positive integers only", () => {
    expect(parseGroupPageParam("3")).toBe(3);
    expect(parseGroupPageParam(["2", "9"])).toBe(2);
    expect(parseGroupPageParam("0")).toBe(1);
    expect(parseGroupPageParam("-1")).toBe(1);
    expect(parseGroupPageParam("2abc")).toBe(1);
    expect(parseGroupPageParam(undefined)).toBe(1);
  });
});
