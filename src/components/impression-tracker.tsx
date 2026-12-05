"use client";

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode, type RefCallback } from "react";
import {
  IDLE_AFTER_MS,
  IMPRESSION_DWELL_MS,
  IMPRESSION_FLUSH_MS,
  IMPRESSION_VISIBLE_RATIO,
  createImpressionBatcher,
  msSinceInput,
  sendBeaconJson,
  watchInput,
  type ImpressionBatcher,
  type ImpressionSurfaceName,
} from "@/lib/engagement-client";

type Register = (element: Element, hash: string) => () => void;

const ImpressionContext = createContext<Register | null>(null);

let sharedBatcher: ImpressionBatcher | null = null;

/** One batcher per tab, flushed on an interval and whenever the page is hidden or left. */
function batcher(): ImpressionBatcher {
  if (!sharedBatcher) {
    const created = createImpressionBatcher((surface, hashes) =>
      sendBeaconJson("/api/impressions", { surface, hashes })
    );
    sharedBatcher = created;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") created.flush();
    });
    window.addEventListener("pagehide", () => created.flush());
    window.setInterval(() => created.flush(), IMPRESSION_FLUSH_MS);
  }
  return sharedBatcher;
}

interface TrackerState {
  observer: IntersectionObserver | null;
  hashByElement: Map<Element, string>;
  timers: Map<Element, number>;
  /** Hashes already counted by this tracker: a card counts once per listing, however often it is scrolled past. */
  seen: Set<string>;
}

/** Whether enough of the card is on screen; a card taller than twice the viewport counts once it fills half of it. */
function isSeenEnough(entry: IntersectionObserverEntry): boolean {
  if (!entry.isIntersecting) return false;
  if (entry.intersectionRatio >= IMPRESSION_VISIBLE_RATIO) return true;
  const viewport = entry.rootBounds?.height;
  return viewport !== undefined && entry.intersectionRect.height >= viewport * IMPRESSION_VISIBLE_RATIO;
}

/**
 * Counts post cards inside it as seen on `surface` once a card stays at
 * least half on screen for a second while the tab is visible and the page
 * saw input in the last minute (see @/lib/engagement). Cards opt in with {@link useImpressionRef}; outside a
 * tracker the hook does nothing.
 */
export function ImpressionTracker({ surface, children }: { surface: ImpressionSurfaceName; children: ReactNode }) {
  const state = useRef<TrackerState>({
    observer: null,
    hashByElement: new Map(),
    timers: new Map(),
    seen: new Set(),
  });

  const clearTimer = useCallback((element: Element) => {
    const timer = state.current.timers.get(element);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      state.current.timers.delete(element);
    }
  }, []);

  const ensureObserver = useCallback((): IntersectionObserver | null => {
    const current = state.current;
    if (current.observer) return current.observer;
    if (typeof IntersectionObserver === "undefined") return null;
    current.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const element = entry.target;
          if (!isSeenEnough(entry)) {
            clearTimer(element);
            continue;
          }
          if (current.timers.has(element)) continue;
          current.timers.set(
            element,
            window.setTimeout(() => {
              current.timers.delete(element);
              const hash = current.hashByElement.get(element);
              // Nobody is looking: the tab is hidden, or the page has sat
              // untouched (a listing left open stops counting cards).
              if (!hash || current.seen.has(hash) || document.visibilityState !== "visible") return;
              if (msSinceInput() >= IDLE_AFTER_MS) return;
              current.seen.add(hash);
              batcher().add(surface, hash);
            }, IMPRESSION_DWELL_MS)
          );
        }
      },
      { threshold: [0, 0.25, IMPRESSION_VISIBLE_RATIO, 0.75, 1] }
    );
    for (const element of current.hashByElement.keys()) current.observer.observe(element);
    return current.observer;
  }, [clearTimer, surface]);

  // (Re)attach on mount, including when a hidden <Activity> page is shown
  // again; detach and send what is pending when it is hidden or unmounted.
  useEffect(() => {
    const current = state.current;
    watchInput();
    ensureObserver();
    return () => {
      current.observer?.disconnect();
      current.observer = null;
      for (const element of [...current.timers.keys()]) clearTimer(element);
      sharedBatcher?.flush();
    };
  }, [ensureObserver, clearTimer]);

  const register = useCallback<Register>(
    (element, hash) => {
      const current = state.current;
      current.hashByElement.set(element, hash);
      ensureObserver()?.observe(element);
      return () => {
        current.observer?.unobserve(element);
        clearTimer(element);
        current.hashByElement.delete(element);
      };
    },
    [ensureObserver, clearTimer]
  );

  return <ImpressionContext.Provider value={register}>{children}</ImpressionContext.Provider>;
}

/** Ref for a post card's root element; counts its impressions when inside an {@link ImpressionTracker}. */
export function useImpressionRef(hash: string): RefCallback<Element> {
  const register = useContext(ImpressionContext);
  return useCallback(
    (element: Element | null) => {
      if (!element || !register) return;
      return register(element, hash);
    },
    [register, hash]
  );
}
