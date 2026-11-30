/**
 * Remembers the groups listing URL (filters, sort, seed, page) the user last
 * viewed in this tab, so "back to groups" links return to the same listing
 * instead of a fresh, reshuffled `/groups`.
 *
 * sessionStorage is per tab, which matches browser history semantics. All
 * access is guarded: storage can be unavailable (privacy modes, SSR).
 */

const STORAGE_KEY = "groups-listing-href";

/** Only `/groups` or `/groups?...` — never a detail page or another origin. */
export function isGroupsListingHref(href: string): boolean {
  return href === "/groups" || href.startsWith("/groups?");
}

export function rememberGroupsListing(href: string): void {
  if (!isGroupsListingHref(href)) return;
  try {
    sessionStorage.setItem(STORAGE_KEY, href);
  } catch {
    // Storage unavailable: back links fall back to plain /groups.
  }
}

/** Last remembered listing URL, or `/groups`. */
export function lastGroupsListingHref(): string {
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    if (stored && isGroupsListingHref(stored)) return stored;
  } catch {
    // fall through
  }
  return "/groups";
}
