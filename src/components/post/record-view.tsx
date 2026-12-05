"use client";

import { useEffect, useRef } from "react";
import {
  consumePagingNavigation,
  createAttentionMeter,
  isAttending,
  msSinceInput,
  pickVisible,
  sendBeaconJson,
  watchInput,
} from "@/lib/engagement-client";
import type { ViewArrival } from "@/lib/views";

/** Visits with less attention than this (a StrictMode remount, a flicker) are not reported. */
const MIN_REPORTED_MS = 250;
const TICK_MS = 1000;

/** The on-screen video for this post (see pickVisible: cached pages can hold a hidden one). */
function findVisibleVideo(hash: string): HTMLVideoElement | null {
  return pickVisible(document.querySelectorAll<HTMLVideoElement>(`video[data-post-video="${hash}"]`));
}

/**
 * View and dwell beacons for one post on screen (the post page, or the
 * current page of the group reader).
 *
 * View: sent the first time the post is actually visible, so SSR passes,
 * prefetches and tabs opened in the background and never looked at do not
 * count; once per post shown. `arrival` says how the post was reached; on
 * the post page it is "paged" when the navigation came from prev/next, arrow
 * keys or a swipe aimed at this post (see markPagingNavigation), else "open".
 *
 * Dwell: attentive time (see isAttending: visible, and recent input or a
 * playing video), plus time the post's video played while visible, both
 * measured per visit. A visit ends when the post is left (unmount, which also
 * happens when a cached page is hidden in an <Activity>, or when the reader
 * turns the page) or the tab is hidden: mobile browsers often never fire
 * pagehide, so hiding reports instead of waiting, and showing the tab again
 * starts a new visit. Failures are swallowed: a missed signal is not worth
 * surfacing to the user.
 */
export function RecordView({ hash, arrival }: { hash: string; arrival?: ViewArrival }) {
  // Decided once per post shown: a remount of the same post (StrictMode's
  // double effects, an <Activity> page shown again) keeps its arrival and
  // sends no second view.
  const shown = useRef<{ hash: string; via: ViewArrival; viewSent: boolean } | null>(null);

  useEffect(() => {
    watchInput();
    // Always consume: a mark left for this post by a cache restore must not
    // linger for the next, deliberately opened one.
    const pagedHere = consumePagingNavigation(hash);
    if (shown.current?.hash !== hash) {
      shown.current = { hash, via: arrival ?? (pagedHere ? "paged" : "open"), viewSent: false };
    }
    const current = shown.current;
    const via = current.via;
    const now = () => performance.now();
    const visible = () => document.visibilityState === "visible";
    let video: HTMLVideoElement | null = null;

    const videoPlaying = () => video !== null && !video.paused && !video.ended;
    const attending = () =>
      isAttending({
        visible: visible(),
        focused: document.hasFocus(),
        videoPlaying: videoPlaying(),
        msSinceInput: msSinceInput(),
      });
    const watching = () => visible() && videoPlaying();

    let attention = createAttentionMeter(now, false);
    let watched = createAttentionMeter(now, false);
    let visitOpen = false;

    const refreshVideo = () => {
      if (!video || !video.isConnected || (typeof video.checkVisibility === "function" && !video.checkVisibility())) {
        video = findVisibleVideo(hash);
      }
    };

    const startVisit = () => {
      if (visitOpen) return;
      visitOpen = true;
      refreshVideo();
      attention = createAttentionMeter(now, attending());
      watched = createAttentionMeter(now, watching());
      if (!current.viewSent) {
        current.viewSent = true;
        fetch(`/api/posts/${hash}/view`, {
          method: "POST",
          body: JSON.stringify({ via }),
          headers: { "Content-Type": "application/json" },
          keepalive: true,
        }).catch(() => {});
      }
    };

    const endVisit = () => {
      if (!visitOpen) return;
      visitOpen = false;
      // Credits the last partial interval by the state at its start: the
      // page was visible until now, whatever it is at this moment.
      attention.tick(false);
      watched.tick(false);
      const ms = attention.totalMs();
      const videoMs = watched.totalMs();
      if (ms < MIN_REPORTED_MS && videoMs === 0) return;
      sendBeaconJson(`/api/posts/${hash}/dwell`, { ms, videoMs, paged: via === "paged" });
    };

    if (visible()) startVisit();
    const ticker = window.setInterval(() => {
      if (!visitOpen) return;
      refreshVideo();
      attention.tick(attending());
      watched.tick(watching());
    }, TICK_MS);

    const onVisibilityChange = () => {
      if (visible()) startVisit();
      else endVisit();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", endVisit);
    return () => {
      window.clearInterval(ticker);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", endVisit);
      endVisit();
    };
  }, [hash, arrival]);

  return null;
}
