import { describe, expect, it } from "vitest";
import { MAX_DWELL_MS, MAX_IMPRESSION_BATCH, parseDwellReport, parseImpressionReport } from "./engagement";
import { parseViewArrival } from "./views";

const HASH = "a".repeat(64);

describe("parseImpressionReport", () => {
  it("normalizes surface and hashes and drops duplicates", () => {
    expect(parseImpressionReport({ surface: "feed", hashes: [HASH, HASH.toUpperCase()] })).toEqual({
      surface: "FEED",
      hashes: [HASH],
    });
  });

  it.each([
    [null],
    [{ surface: "elsewhere", hashes: [HASH] }],
    [{ surface: "feed", hashes: [] }],
    [{ surface: "feed", hashes: "nope" }],
    [{ surface: "feed", hashes: [HASH, "zz"] }],
    [{ surface: "feed", hashes: [42] }],
    [{ surface: "feed", hashes: Array.from({ length: MAX_IMPRESSION_BATCH + 1 }, () => HASH) }],
  ])("rejects %j", (body) => {
    expect(parseImpressionReport(body)).toHaveProperty("error");
  });
});

describe("parseDwellReport", () => {
  it("rounds and clamps to the per-visit cap", () => {
    expect(parseDwellReport({ ms: 1234.6 })).toEqual({ ms: 1235, videoMs: 0, paged: false });
    expect(parseDwellReport({ ms: MAX_DWELL_MS * 5, videoMs: 9_999_999, paged: true })).toEqual({
      ms: MAX_DWELL_MS,
      videoMs: MAX_DWELL_MS,
      paged: true,
    });
    expect(parseDwellReport({ ms: 5, paged: "yes" })).toMatchObject({ paged: false });
  });

  it.each([[null], [{}], [{ ms: -1 }], [{ ms: "5" }], [{ ms: Number.NaN }], [{ ms: 5, videoMs: -2 }]])(
    "rejects %j",
    (body) => {
      expect(parseDwellReport(body)).toHaveProperty("error");
    },
  );
});

describe("parseViewArrival", () => {
  it("is paged only when the body says so; anything else (older clients send none) is an open", () => {
    expect(parseViewArrival({ via: "paged" })).toBe("paged");
    expect(parseViewArrival({ via: "open" })).toBe("open");
    expect(parseViewArrival(null)).toBe("open");
    expect(parseViewArrival({ via: "sideways" })).toBe("open");
  });
});
