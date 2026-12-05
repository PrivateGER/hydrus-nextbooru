/**
 * Browser-side pieces of engagement tracking (@/lib/engagement), kept free of
 * DOM globals so they can be tested with a fake clock.
 */

export type ImpressionSurfaceName = "gallery" | "search" | "feed" | "tree";

/** A card counts as seen once at least this share of it is on screen... */
export const IMPRESSION_VISIBLE_RATIO = 0.5;
/** ...continuously for this long. Fast scrolling past it does not count. */
export const IMPRESSION_DWELL_MS = 1000;
/** Pending impressions are sent at least this often. */
export const IMPRESSION_FLUSH_MS = 10_000;
/** Mirrors MAX_IMPRESSION_BATCH on the server. */
export const IMPRESSION_BATCH = 200;

export interface ImpressionBatcher {
  add(surface: ImpressionSurfaceName, hash: string): void;
  /** Send everything pending, in batches of at most IMPRESSION_BATCH per surface. */
  flush(): void;
  pendingCount(): number;
}

/** Collects seen cards per surface (each hash once per flush) and hands them to `send`. */
export function createImpressionBatcher(
  send: (surface: ImpressionSurfaceName, hashes: string[]) => void,
  batchSize = IMPRESSION_BATCH,
): ImpressionBatcher {
  const pending = new Map<ImpressionSurfaceName, Set<string>>();
  return {
    add(surface, hash) {
      let hashes = pending.get(surface);
      if (!hashes) {
        hashes = new Set();
        pending.set(surface, hashes);
      }
      hashes.add(hash);
    },
    flush() {
      for (const [surface, hashes] of pending) {
        const all = [...hashes];
        for (let index = 0; index < all.length; index += batchSize) {
          send(surface, all.slice(index, index + batchSize));
        }
      }
      pending.clear();
    },
    pendingCount() {
      let count = 0;
      for (const hashes of pending.values()) count += hashes.size;
      return count;
    },
  };
}

/** No input for this long means nobody is looking, unless a video is playing. */
export const IDLE_AFTER_MS = 60_000;
/** Longest gap one tick may add: a throttled or suspended timer must not credit the time it slept. */
export const MAX_TICK_MS = 2_000;

export interface AttentionSignals {
  visible: boolean;
  focused: boolean;
  videoPlaying: boolean;
  msSinceInput: number;
}

/**
 * Whether someone is plausibly looking at the page: it is visible, and either
 * a video is playing (watching needs no input, nor focus: a video on a second
 * screen is watched) or the window has focus and saw input recently. A tab
 * left open on a post therefore stops counting after IDLE_AFTER_MS, and a
 * hidden tab never counts.
 */
export function isAttending(signals: AttentionSignals): boolean {
  if (!signals.visible) return false;
  if (signals.videoPlaying) return true;
  return signals.focused && signals.msSinceInput < IDLE_AFTER_MS;
}

/** Sums the time between ticks during which the page was attended. */
export interface AttentionMeter {
  tick(attending: boolean): void;
  totalMs(): number;
}

export function createAttentionMeter(now: () => number): AttentionMeter {
  let last = now();
  let total = 0;
  return {
    tick(attending) {
      const current = now();
      if (attending) total += Math.min(MAX_TICK_MS, Math.max(0, current - last));
      last = current;
    },
    totalMs() {
      return Math.round(total);
    },
  };
}

/** How long a paging mark waits for the next post page to claim it. */
export const PAGING_MARK_TTL_MS = 5_000;
let pagingMarkedAt: number | null = null;

/**
 * Note that the coming navigation steps to the next/previous post (arrow
 * keys, swipe, prev/next buttons) rather than choosing one, so the post page
 * it lands on records a paged arrival instead of an open.
 */
export function markPagingNavigation(now: number = Date.now()): void {
  pagingMarkedAt = now;
}

/** Whether this page was reached by paging; clears the mark either way. */
export function consumePagingNavigation(now: number = Date.now()): boolean {
  const marked = pagingMarkedAt !== null && now - pagingMarkedAt <= PAGING_MARK_TTL_MS;
  pagingMarkedAt = null;
  return marked;
}

let lastInputAt: number | null = null;

/** Start tracking user input (once per tab). The time of the call counts as input: a page just shown is being looked at. */
export function watchInput(): void {
  if (typeof window === "undefined") return;
  const mark = () => {
    lastInputAt = performance.now();
  };
  if (lastInputAt === null) {
    for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"]) {
      window.addEventListener(type, mark, { capture: true, passive: true });
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") mark();
    });
    window.addEventListener("focus", mark);
  }
  mark();
}

/** Milliseconds since the last input seen by {@link watchInput} (Infinity before it started). */
export function msSinceInput(): number {
  return lastInputAt === null ? Number.POSITIVE_INFINITY : performance.now() - lastInputAt;
}

/** Unique time covered by a media element's `played` ranges, ms. */
export function playedMs(ranges: { length: number; start(index: number): number; end(index: number): number }): number {
  let seconds = 0;
  for (let index = 0; index < ranges.length; index += 1) {
    seconds += Math.max(0, ranges.end(index) - ranges.start(index));
  }
  return Math.round(seconds * 1000);
}

/** POST a JSON body that survives the page being closed: sendBeacon when available, else keepalive fetch. */
export function sendBeaconJson(url: string, body: unknown): void {
  const payload = JSON.stringify(body);
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      if (navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }))) return;
    }
  } catch {
    // Fall through to fetch.
  }
  fetch(url, {
    method: "POST",
    body: payload,
    headers: { "Content-Type": "application/json" },
    keepalive: true,
  }).catch(() => {});
}
