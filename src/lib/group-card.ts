import { SourceType } from "@/generated/prisma/enums";
import { familyTitle, orderFamily, type FamilyTitleShape } from "@/lib/group-family";

/**
 * Pure presentation helpers for a groups-listing card. A family can hold
 * dozens of groups (one reused promo image sits in 95 title collections), so
 * the card header is built from a bounded summary rather than one badge per
 * member. Kept free of React/Next imports so it is unit testable.
 */

/** Other source links shown in a card header besides the primary's. */
export const CARD_EXTRA_SOURCE_LIMIT = 2;
/** Creators named in a card header before collapsing into "+N". */
export const CARD_CREATOR_LIMIT = 2;

export interface CardFamilyMember extends FamilyTitleShape {
  sourceId: string;
}

export interface GroupCardHeader<G extends CardFamilyMember> {
  /** Family's primary group: every card link and the reader target it. */
  primary: G;
  /** Family title, else "<source label> <source id>" of the primary. */
  headline: string;
  /** True when `headline` is a real title (not the id fallback). */
  isTitled: boolean;
  /** Untranslated title when the headline is a differing translation. */
  originalTitle: string | null;
  /** Non-TITLE, non-primary members to show as source links (bounded). */
  extraSources: G[];
  /** Further titled members not shown. */
  hiddenTitleCount: number;
  /** Further source members not shown. */
  hiddenSourceCount: number;
}

/**
 * Summarise a family for its card header. `labelFor` maps a source type to
 * its display label (the SourceBadge's, e.g. TITLE -> "Collection").
 */
export function groupCardHeader<G extends CardFamilyMember>(
  groups: readonly G[],
  labelFor: (sourceType: string) => string,
  extraSourceLimit = CARD_EXTRA_SOURCE_LIMIT
): GroupCardHeader<G> {
  const ordered = orderFamily(groups);
  const primary = ordered[0];
  if (!primary) {
    throw new Error("groupCardHeader: empty family");
  }
  const { title, originalTitle, otherTitleCount } = familyTitle(ordered);
  const otherSources = ordered.filter(
    (g) => g.id !== primary.id && g.sourceType !== SourceType.TITLE
  );
  const extraSources = otherSources.slice(0, Math.max(0, extraSourceLimit));

  return {
    primary,
    headline: title ?? `${labelFor(String(primary.sourceType))} ${primary.sourceId}`,
    isTitled: title !== null,
    originalTitle,
    extraSources,
    hiddenTitleCount: otherTitleCount,
    hiddenSourceCount: otherSources.length - extraSources.length,
  };
}

const noun = (count: number, word: string) => (count === 1 ? word : `${word}s`);
const plural = (count: number, word: string) => `${count} ${noun(count, word)}`;

/**
 * "+94 more titles", "+1 more source", "+3 more titles and 2 sources"; null
 * when nothing is hidden.
 */
export function moreMembersLabel(hiddenTitleCount: number, hiddenSourceCount: number): string | null {
  const titles = Math.max(0, hiddenTitleCount);
  const sources = Math.max(0, hiddenSourceCount);
  if (titles > 0 && sources > 0) {
    return `+${titles} more ${noun(titles, "title")} and ${plural(sources, "source")}`;
  }
  if (titles > 0) return `+${titles} more ${noun(titles, "title")}`;
  if (sources > 0) return `+${sources} more ${noun(sources, "source")}`;
  return null;
}

/**
 * Creators to name on one line: the first `limit`, plus how many more exist
 * (`total` may exceed `creators.length` when the list was truncated upstream).
 */
export function summarizeCreators(
  creators: readonly string[],
  total = creators.length,
  limit = CARD_CREATOR_LIMIT
): { shown: string[]; hiddenCount: number } {
  const shown = creators.slice(0, Math.max(0, limit));
  return { shown, hiddenCount: Math.max(0, Math.max(total, creators.length) - shown.length) };
}

/** Accessible name of a card thumbnail: "In-class quiz, page 3 of 15". */
export function thumbnailLabel(ordinal: number, total: number, title?: string | null): string {
  return title ? `${title}, page ${ordinal} of ${total}` : `Page ${ordinal} of ${total}`;
}

/** Accessible name of the image-count pill. */
export function imageCountLabel(count: number): string {
  return plural(count, "image");
}
