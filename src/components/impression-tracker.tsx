"use client";

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode, type RefCallback } from "react";
import {
  IDLE_AFTER_MS,
  IMPRESSION_DWELL_MS,
  IMPRESSION_FLUSH_MS,
  IMPRESSION_THRESHOLDS,
  isCardSeenEnough,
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

/** Least time between re-arming passes triggered by input. */
const REARM_THROTTLE_MS = 500;

interface TrackerState {
  observer: IntersectionObserver | null;
  hashByElement: Map<Element, string>;
  /** Cards currently on screen enough to count once someone is looking. */
  eligible: Set<Element>;
  timers: Map<Element, number>;
  /** Hashes already counted by this tracker: a card counts once per listing, however often it is scrolled past. */
  seen: Set<string>;
}

/** Someone is plausibly looking: the tab is visible and saw input within IDLE_AFTER_MS. */
function attentive(): boolean {
  return document.visibilityState === "visible" && msSinceInput() < IDLE_AFTER_MS;
}

function isSeenEnough(entry: IntersectionObserverEntry): boolean {
  return isCardSeenEnough({
    isIntersecting: entry.isIntersecting,
    intersectionRatio: entry.intersectionRatio,
    visibleHeight: entry.intersectionRect.height,
    viewportHeight: entry.rootBounds?.height ?? null,
  });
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
    eligible: new Set(),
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

  /**
   * Start the one-second timer for every eligible card not yet counted, if
   * someone is looking. Called when a card becomes eligible and when
   * attention returns (tab shown again, input after idling), so cards that sat
   * on screen while nobody looked are counted once somebody does.
   */
  const arm = useCallback(
    (element: Element) => {
      const current = state.current;
      const hash = current.hashByElement.get(element);
      if (!hash || current.seen.has(hash) || current.timers.has(element) || !attentive()) return;
      current.timers.set(
        element,
        window.setTimeout(() => {
          current.timers.delete(element);
          if (!current.eligible.has(element) || current.seen.has(hash)) return;
          // Attention lapsed during the second: wait for it to return.
          if (!attentive()) return;
          current.seen.add(hash);
          batcher().add(surface, hash);
        }, IMPRESSION_DWELL_MS)
      );
    },
    [surface]
  );

  const ensureObserver = useCallback((): IntersectionObserver | null => {
    const current = state.current;
    if (current.observer) return current.observer;
    if (typeof IntersectionObserver === "undefined") return null;
    current.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const element = entry.target;
          if (isSeenEnough(entry)) {
            current.eligible.add(element);
            arm(element);
          } else {
            current.eligible.delete(element);
            clearTimer(element);
          }
        }
      },
      { threshold: IMPRESSION_THRESHOLDS }
    );
    for (const element of current.hashByElement.keys()) current.observer.observe(element);
    return current.observer;
  }, [arm, clearTimer]);

  // Attention changes: hiding cancels running timers (the second must be
  // continuous); showing the tab or input after idling re-arms eligible cards.
  useEffect(() => {
    const current = state.current;
    let lastRearm = 0;
    const rearm = () => {
      for (const element of current.eligible) arm(element);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        rearm();
      } else {
        for (const element of [...current.timers.keys()]) clearTimer(element);
      }
    };
    const onInput = () => {
      const now = performance.now();
      if (now - lastRearm < REARM_THROTTLE_MS) return;
      lastRearm = now;
      rearm();
    };
    const inputs = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;
    document.addEventListener("visibilitychange", onVisibilityChange);
    for (const type of inputs) window.addEventListener(type, onInput, { capture: true, passive: true });
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      for (const type of inputs) window.removeEventListener(type, onInput, { capture: true });
    };
  }, [arm, clearTimer]);

  // (Re)attach on mount, including when a hidden <Activity> page is shown
  // again; detach and send what is pending when it is hidden or unmounted.
  useEffect(() => {
    const current = state.current;
    watchInput();
    ensureObserver();
    return () => {
      current.observer?.disconnect();
      current.observer = null;
      current.eligible.clear();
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
        current.eligible.delete(element);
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
