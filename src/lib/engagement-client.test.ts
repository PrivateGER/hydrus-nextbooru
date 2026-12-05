import { describe, expect, it, vi } from "vitest";
import {
  IDLE_AFTER_MS,
  MAX_TICK_MS,
  PAGING_MARK_TTL_MS,
  consumePagingNavigation,
  createAttentionMeter,
  createImpressionBatcher,
  isAttending,
  markPagingNavigation,
  playedMs,
} from "./engagement-client";

describe("createImpressionBatcher", () => {
  it("sends each hash once per surface per flush, in batches", () => {
    const send = vi.fn();
    const batcher = createImpressionBatcher(send, 2);
    batcher.add("feed", "a");
    batcher.add("feed", "b");
    batcher.add("feed", "a");
    batcher.add("feed", "c");
    batcher.add("search", "a");
    expect(batcher.pendingCount()).toBe(4);

    batcher.flush();

    expect(send.mock.calls).toEqual([
      ["feed", ["a", "b"]],
      ["feed", ["c"]],
      ["search", ["a"]],
    ]);
    expect(batcher.pendingCount()).toBe(0);
  });

  it("sends nothing when nothing is pending, and counts a hash again after a flush", () => {
    const send = vi.fn();
    const batcher = createImpressionBatcher(send);
    batcher.flush();
    expect(send).not.toHaveBeenCalled();
    batcher.add("gallery", "a");
    batcher.flush();
    batcher.add("gallery", "a");
    batcher.flush();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("isAttending", () => {
  const base = { visible: true, focused: true, videoPlaying: false, msSinceInput: 1000 };

  it("needs a visible page", () => {
    expect(isAttending(base)).toBe(true);
    expect(isAttending({ ...base, visible: false })).toBe(false);
    expect(isAttending({ ...base, visible: false, videoPlaying: true })).toBe(false);
  });

  it("stops counting a page left untouched or unfocused, unless a video plays", () => {
    expect(isAttending({ ...base, msSinceInput: IDLE_AFTER_MS })).toBe(false);
    expect(isAttending({ ...base, focused: false })).toBe(false);
    expect(isAttending({ ...base, focused: false, msSinceInput: IDLE_AFTER_MS * 10, videoPlaying: true })).toBe(true);
  });
});

describe("createAttentionMeter", () => {
  it("adds the time since the last tick only when attended", () => {
    let now = 0;
    const meter = createAttentionMeter(() => now);
    now = 1000;
    meter.tick(true);
    now = 2000;
    meter.tick(false);
    now = 3000;
    meter.tick(true);
    expect(meter.totalMs()).toBe(2000);
  });

  it("credits at most MAX_TICK_MS for a tick that slept (throttled or suspended tab)", () => {
    let now = 0;
    const meter = createAttentionMeter(() => now);
    now = 60_000;
    meter.tick(true);
    expect(meter.totalMs()).toBe(MAX_TICK_MS);
  });
});

describe("paging marks", () => {
  it("is claimed once, by the next page within the TTL", () => {
    markPagingNavigation(1000);
    expect(consumePagingNavigation(1000 + PAGING_MARK_TTL_MS)).toBe(true);
    expect(consumePagingNavigation(1000 + PAGING_MARK_TTL_MS)).toBe(false);
  });

  it("expires, so a later deliberate open is not mistaken for paging", () => {
    markPagingNavigation(1000);
    expect(consumePagingNavigation(1001 + PAGING_MARK_TTL_MS)).toBe(false);
    expect(consumePagingNavigation(2000)).toBe(false);
  });
});

describe("playedMs", () => {
  it("sums played ranges in milliseconds", () => {
    const ranges = [
      [0, 4.5],
      [10, 12.25],
    ];
    expect(
      playedMs({ length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] }),
    ).toBe(6750);
    expect(playedMs({ length: 0, start: () => 0, end: () => 0 })).toBe(0);
  });
});
