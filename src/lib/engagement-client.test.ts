import { describe, expect, it, vi } from "vitest";
import {
  IDLE_AFTER_MS,
  IMPRESSION_THRESHOLDS,
  isCardSeenEnough,
  isVideoAdvancing,
  pickVisible,
  MAX_TICK_MS,
  PAGING_MARK_TTL_MS,
  consumePagingNavigation,
  createAttentionMeter,
  createImpressionBatcher,
  isAttending,
  markPagingNavigation,
  postHashFromUrl,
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
  it("credits each interval by the state at its start", () => {
    let now = 0;
    const meter = createAttentionMeter(() => now, true);
    now = 1000;
    meter.tick(false); // 0..1000 attended
    now = 2000;
    meter.tick(true); // 1000..2000 not attended
    now = 3000;
    meter.tick(true); // 2000..3000 attended
    expect(meter.totalMs()).toBe(2000);
  });

  it("keeps the last partial interval when a visit ends hidden, so short visits count", () => {
    let now = 0;
    const meter = createAttentionMeter(() => now, true);
    now = 600; // tab hidden after 0.6 s, before any tick
    meter.tick(false);
    expect(meter.totalMs()).toBe(600);
  });

  it("credits at most MAX_TICK_MS for a tick that slept (throttled or suspended tab)", () => {
    let now = 0;
    const meter = createAttentionMeter(() => now, true);
    now = 60_000;
    meter.tick(true);
    expect(meter.totalMs()).toBe(MAX_TICK_MS);
  });
});

describe("paging marks", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);

  it("is claimed by the post it points to, once", () => {
    markPagingNavigation(`/post/${A}?ctx=search&tags=x`, 1000);
    expect(consumePagingNavigation(A, 1000 + PAGING_MARK_TTL_MS)).toBe(true);
    expect(consumePagingNavigation(A, 1000 + PAGING_MARK_TTL_MS)).toBe(false);
  });

  it("is cleared by any page that asks, so a deliberate open after a cache restore is not mistaken for paging", () => {
    markPagingNavigation(`/post/${A}`, 1000);
    // A cached page for A restores and consumes (ignoring the answer)...
    consumePagingNavigation(A, 1100);
    // ...then a related post B is opened deliberately.
    expect(consumePagingNavigation(B, 1200)).toBe(false);
  });

  it("does not match another post or an expired mark", () => {
    markPagingNavigation(`/post/${A}`, 1000);
    expect(consumePagingNavigation(B, 1000)).toBe(false);
    markPagingNavigation(`/post/${A}`, 1000);
    expect(consumePagingNavigation(A, 1001 + PAGING_MARK_TTL_MS)).toBe(false);
  });

  it("reads the post hash from a destination URL", () => {
    expect(postHashFromUrl(`/post/${A.toUpperCase()}?in=3`)).toBe(A);
    expect(postHashFromUrl(`/post/${A}`)).toBe(A);
    expect(postHashFromUrl("/groups/3/read/2")).toBeNull();
    expect(postHashFromUrl(`/post/${A}x`)).toBeNull();
  });
});

describe("isCardSeenEnough", () => {
  const viewport = 900;
  it("counts half a card, or half the viewport filled by a tall card", () => {
    expect(isCardSeenEnough({ isIntersecting: true, intersectionRatio: 0.5, visibleHeight: 100, viewportHeight: viewport })).toBe(true);
    expect(isCardSeenEnough({ isIntersecting: true, intersectionRatio: 0.1, visibleHeight: 450, viewportHeight: viewport })).toBe(true);
    expect(isCardSeenEnough({ isIntersecting: true, intersectionRatio: 0.4, visibleHeight: 300, viewportHeight: viewport })).toBe(false);
    expect(isCardSeenEnough({ isIntersecting: false, intersectionRatio: 1, visibleHeight: 900, viewportHeight: viewport })).toBe(false);
    expect(isCardSeenEnough({ isIntersecting: true, intersectionRatio: 0.1, visibleHeight: 900, viewportHeight: null })).toBe(false);
  });

  // The observer only reports when the visible ratio crosses a threshold. A
  // card scrolling into view must hit a crossing at which the rule is true
  // before it fills the viewport, however tall it is (up to 100 viewports).
  it.each([0.2, 1, 2, 4, 5, 10, 25, 50, 100])("a card %s viewports tall gets a qualifying report", (viewportsTall) => {
    const height = viewportsTall * viewport;
    const maxVisible = Math.min(height, viewport);
    const qualifying = IMPRESSION_THRESHOLDS.filter((threshold) => threshold * height <= maxVisible).some(
      (threshold) =>
        isCardSeenEnough({
          isIntersecting: true,
          intersectionRatio: threshold,
          visibleHeight: threshold * height,
          viewportHeight: viewport,
        }),
    );
    expect(qualifying).toBe(true);
  });
});

describe("pickVisible", () => {
  it("skips hidden candidates (a cached page's video) and falls back without checkVisibility", () => {
    const hidden = { id: "cached", checkVisibility: () => false };
    const shown = { id: "reader", checkVisibility: () => true };
    expect(pickVisible([hidden, shown])).toBe(shown);
    expect(pickVisible([hidden])).toBeNull();
    const legacy: { id: string; checkVisibility?: () => boolean } = { id: "old browser" };
    expect(pickVisible([legacy])).toBe(legacy);
  });
});

describe("isVideoAdvancing", () => {
  const playing = { paused: false, ended: false, seeking: false, readyState: 4 };
  it("counts playback that is moving", () => {
    expect(isVideoAdvancing(playing)).toBe(true);
    expect(isVideoAdvancing({ ...playing, readyState: 3 })).toBe(true);
  });
  it("does not count buffering, seeking, pause, end or no video", () => {
    expect(isVideoAdvancing({ ...playing, readyState: 2 })).toBe(false); // waiting for data
    expect(isVideoAdvancing({ ...playing, seeking: true })).toBe(false);
    expect(isVideoAdvancing({ ...playing, paused: true })).toBe(false);
    expect(isVideoAdvancing({ ...playing, ended: true })).toBe(false);
    expect(isVideoAdvancing(null)).toBe(false);
  });
});
