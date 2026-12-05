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

/**
 * IntersectionObserver thresholds for cards. Fine steps at the low end let a
 * card many viewports tall (a long strip in the masonry grid, whose visible
 * ratio never gets near 0.5) report again as it fills more of the screen, so
 * the "fills half the viewport" rule in {@link isCardSeenEnough} gets a
 * chance to become true. Covers cards up to 100 viewports tall.
 */
export const IMPRESSION_THRESHOLDS = [
  0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.125, 0.15, 0.2, 0.25, 0.3, 0.4,
  IMPRESSION_VISIBLE_RATIO, 0.75, 1,
];

/**
 * Whether enough of a card is on screen to start its one-second count: at
 * least half of the card, or, for a card taller than twice the viewport, a
 * stretch of it filling at least half the viewport.
 */
export function isCardSeenEnough(entry: {
  isIntersecting: boolean;
  intersectionRatio: number;
  visibleHeight: number;
  viewportHeight: number | null;
}): boolean {
  if (!entry.isIntersecting) return false;
  if (entry.intersectionRatio >= IMPRESSION_VISIBLE_RATIO) return true;
  return entry.viewportHeight !== null && entry.visibleHeight >= entry.viewportHeight * IMPRESSION_VISIBLE_RATIO;
}

/** HTMLMediaElement.HAVE_FUTURE_DATA: enough is buffered to keep playing. */
const HAVE_FUTURE_DATA = 3;

/**
 * Whether a video's playback is actually advancing. An unpaused video that
 * is buffering or seeking still reports `paused === false`; counting that
 * as watching would credit a slow connection with watch time.
 */
export function isVideoAdvancing(
  video: { paused: boolean; ended: boolean; seeking: boolean; readyState: number } | null,
): boolean {
  return video !== null && !video.paused && !video.ended && !video.seeking && video.readyState >= HAVE_FUTURE_DATA;
}

/**
 * The first candidate actually rendered on screen. Cached pages (<Activity>)
 * and the group reader can hold another, hidden element for the same post.
 * Browsers without checkVisibility (pre-2023) take the first candidate.
 */
export function pickVisible<T extends { checkVisibility?: () => boolean }>(candidates: Iterable<T>): T | null {
  for (const candidate of candidates) {
    if (typeof candidate.checkVisibility !== "function" || candidate.checkVisibility()) return candidate;
  }
  return null;
}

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

/**
 * Sums attended time. Each tick credits the interval since the previous one
 * by the state that held at its START, then records the state now. So ending
 * a visit with `tick(false)` (the tab was just hidden) still credits the last
 * partial interval, and a visit shorter than one tick is not lost.
 */
export interface AttentionMeter {
  tick(attendingNow: boolean): void;
  totalMs(): number;
}

export function createAttentionMeter(now: () => number, attendingAtStart: boolean): AttentionMeter {
  let last = now();
  let attending = attendingAtStart;
  let total = 0;
  return {
    tick(attendingNow) {
      const current = now();
      if (attending) total += Math.min(MAX_TICK_MS, Math.max(0, current - last));
      last = current;
      attending = attendingNow;
    },
    totalMs() {
      return Math.round(total);
    },
  };
}

/** How long a paging mark waits for the next post page to claim it. */
export const PAGING_MARK_TTL_MS = 5_000;
let pagingMark: { at: number; hash: string | null } | null = null;

/** The post hash a /post/<hash> URL points to, or null. */
export function postHashFromUrl(url: string): string | null {
  const match = /\/post\/([a-fA-F0-9]{64})(?:[/?#]|$)/.exec(url);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Note that the coming navigation to `destination` steps to the next or
 * previous post (arrow keys, swipe, prev/next buttons) rather than choosing
 * one, so the post page it lands on records a paged arrival instead of an
 * open. The mark names its destination, so no other post can claim it.
 */
export function markPagingNavigation(destination: string, now: number = Date.now()): void {
  pagingMark = { at: now, hash: postHashFromUrl(destination) };
}

/**
 * Whether the post `hash` was reached by paging. Clears the mark whoever
 * asks, so a mark left by a page that was restored from cache (and did not
 * need it) cannot be picked up by a later, deliberate open.
 */
export function consumePagingNavigation(hash: string, now: number = Date.now()): boolean {
  const mark = pagingMark;
  pagingMark = null;
  return (
    mark !== null &&
    now - mark.at <= PAGING_MARK_TTL_MS &&
    mark.hash !== null &&
    mark.hash === hash.toLowerCase()
  );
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
