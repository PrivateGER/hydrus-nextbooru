import { describe, expect, it } from "vitest";
import { paginationItems } from "./pagination-items";

describe("paginationItems", () => {
  it("shows two siblings either side by default (desktop)", () => {
    expect(paginationItems(10, 20)).toEqual([1, "...", 8, 9, 10, 11, 12, "...", 20]);
  });

  it("shows one sibling either side for the phone layout", () => {
    expect(paginationItems(10, 20, 1)).toEqual([1, "...", 9, 10, 11, "...", 20]);
  });

  it("never leaves an unmarked gap near the ends", () => {
    expect(paginationItems(4, 20, 1)).toEqual([1, "...", 3, 4, 5, "...", 20]);
    expect(paginationItems(2, 20, 1)).toEqual([1, 2, 3, "...", 20]);
    expect(paginationItems(20, 20, 1)).toEqual([1, "...", 19, 20]);
  });

  it("lists every page when they all fit", () => {
    expect(paginationItems(2, 3)).toEqual([1, 2, 3]);
    expect(paginationItems(1, 1)).toEqual([1]);
  });
});
