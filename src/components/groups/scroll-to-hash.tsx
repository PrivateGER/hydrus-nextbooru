"use client";

import { useEffect } from "react";

/**
 * Scroll to the element named by the URL hash once it exists. The group
 * page streams its grid behind Suspense, so on a client-side navigation
 * (e.g. leaving the reader for `/groups/7?page=2#p70`) the router's own
 * hash scroll runs before the anchor is rendered and lands at the top.
 * Rendered after the anchors, so they exist when this effect runs.
 */
export function ScrollToHash() {
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!id) return;
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);
  return null;
}
