// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { isGroupsListingHref, lastGroupsListingHref, rememberGroupsListing } from "./groups-listing-memory";

describe("groups listing memory", () => {
  beforeEach(() => sessionStorage.clear());

  it("round-trips a listing URL with its filters", () => {
    rememberGroupsListing("/groups?type=PIXIV&order=random&seed=abcd1234&page=3");
    expect(lastGroupsListingHref()).toBe("/groups?type=PIXIV&order=random&seed=abcd1234&page=3");
  });

  it("defaults to /groups", () => {
    expect(lastGroupsListingHref()).toBe("/groups");
  });

  it("refuses detail pages and foreign URLs", () => {
    rememberGroupsListing("/groups/12");
    rememberGroupsListing("https://evil.example/groups");
    rememberGroupsListing("/groupsfoo");
    expect(lastGroupsListingHref()).toBe("/groups");
    expect(isGroupsListingHref("/groups")).toBe(true);
  });

  it("ignores a tampered stored value", () => {
    sessionStorage.setItem("groups-listing-href", "//evil.example");
    expect(lastGroupsListingHref()).toBe("/groups");
  });
});
