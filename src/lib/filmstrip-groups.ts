import { SourceType } from "@/generated/prisma/enums";
import { familyTitle, pickPrimaryGroup, type FamilyTitle } from "@/lib/group-family";

/**
 * Pure helpers shaping the post page's group strips: collapsing duplicate
 * groups, choosing which strips render, and windowing each strip's members.
 * Kept free of React/Next/Prisma-client imports so it is unit testable.
 */

interface FilmstripGroupShape {
  id: number;
  sourceType: SourceType;
  title: string | null;
  translation: { translatedContent: string } | null;
  /**
   * Identity of the group's ORDERED member sequence (e.g. an md5 of its
   * post ids in reading order). Equal keys mean the same posts in the same
   * order.
   */
  sequenceKey: string;
}

export type DedupedFilmstripGroup<G> = G & {
  /**
   * Ids of groups this survivor absorbed. Navigation context (`?in=`) can
   * name a dropped group — e.g. a link from that group's own page — and
   * must resolve to the survivor, which orders the same posts identically.
   */
  duplicateGroupIds: number[];
  /**
   * Title the strip displays, chosen across the survivor and every group it
   * absorbed (a Pixiv work borrows its TITLE sibling's title). Further titled
   * duplicates are only counted in `otherTitleCount`, e.g. a reused promo
   * image carrying 95 title tags shows one title plus "+94 other titles".
   */
  displayTitle: FamilyTitle;
};

/**
 * Collapse groups that contain the same posts in the same order so the post
 * page renders a single filmstrip per distinct reading sequence. A Pixiv
 * work and its synthetic TITLE collection typically share all members and
 * ordering; showing both is pure noise.
 *
 * Identity is the ordered member sequence (`sequenceKey`), NOT the member
 * set: two groups holding the same posts in different reading orders are
 * materially different collections, and both render so `?in=` navigation
 * can target either.
 *
 * Among duplicates the family's primary group survives (lowest-id non-TITLE
 * group, which carries the source link; see pickPrimaryGroup). Every dropped
 * id is recorded in `duplicateGroupIds` and the titles of all of them feed
 * `displayTitle`, so no information is silently lost.
 */
export function dedupeFilmstripGroups<G extends FilmstripGroupShape>(
  groups: G[]
): Array<DedupedFilmstripGroup<G>> {
  const bySequence = new Map<string, G[]>();

  for (const group of groups) {
    const bucket = bySequence.get(group.sequenceKey);
    if (bucket) {
      bucket.push(group);
    } else {
      bySequence.set(group.sequenceKey, [group]);
    }
  }

  const survivors = new Map<number, DedupedFilmstripGroup<G>>();

  for (const bucket of bySequence.values()) {
    const survivor = pickPrimaryGroup(bucket);
    survivors.set(survivor.id, {
      ...survivor,
      duplicateGroupIds: bucket.filter((g) => g.id !== survivor.id).map((g) => g.id),
      displayTitle: familyTitle(
        bucket.map((g) => ({
          id: g.id,
          sourceType: g.sourceType,
          title: g.title,
          translatedTitle: g.translation?.translatedContent ?? null,
        }))
      ),
    });
  }

  // Preserve the original relative order of the surviving groups.
  return groups.flatMap((g) => {
    const survivor = survivors.get(g.id);
    if (!survivor) return [];
    survivors.delete(g.id);
    return [survivor];
  });
}

/**
 * Group strips rendered with thumbnails on the post page; the rest collapse
 * behind a "Show N more groups" disclosure as compact header rows. One post
 * sits in 100+ groups on real libraries, so the page must not render (or
 * load members for) every one of them.
 */
export const MAX_EXPANDED_STRIPS = 3;

export interface StripSelection<G> {
  /** Strips rendered with thumbnails: the navigation group first. */
  expanded: G[];
  /** Remaining multi-post groups, in input order, rendered compactly. */
  collapsed: G[];
}

/**
 * Choose which groups get a full strip. Only multi-post groups render at all
 * (a strip of the current post alone is noise). The navigation group — the
 * one arrows follow — always gets a strip and comes first; the next few in
 * input order fill the remaining slots.
 */
export function selectStrips<G extends { id: number; memberCount: number }>(
  groups: G[],
  navGroupId?: number,
  maxExpanded = MAX_EXPANDED_STRIPS
): StripSelection<G> {
  const multi = groups.filter((g) => g.memberCount > 1);
  const nav = navGroupId === undefined ? undefined : multi.find((g) => g.id === navGroupId);
  const ordered = nav ? [nav, ...multi.filter((g) => g !== nav)] : multi;
  const limit = Math.max(0, maxExpanded);
  return { expanded: ordered.slice(0, limit), collapsed: ordered.slice(limit) };
}

/** Thumbnails rendered on each side of the current post in a filmstrip. */
export const FILMSTRIP_RADIUS = 25;

export interface FilmstripRange {
  /** 0-based index of the first member in the window. */
  offset: number;
  /** Number of members in the window. */
  size: number;
}

/**
 * The bounded window of a group's members a strip shows around the member at
 * 1-based `ordinal`: centered on it and clamped to the group bounds, so it is
 * always `2 * FILMSTRIP_RADIUS + 1` wide when the group is at least that big.
 * It always contains the current member's neighbours, so prev/next can be
 * read from the window. An unknown ordinal windows from the start.
 */
export function filmstripRange(ordinal: number, total: number): FilmstripRange {
  const size = 2 * FILMSTRIP_RADIUS + 1;
  if (total <= size) return { offset: 0, size: Math.max(0, total) };
  const current = Number.isFinite(ordinal) && ordinal >= 1 ? Math.floor(ordinal) - 1 : 0;
  const offset = Math.min(Math.max(0, current - FILMSTRIP_RADIUS), total - size);
  return { offset, size };
}

export interface FilmstripWindow<P> {
  posts: P[];
  /** Absolute index of `posts[0]` within the full group. */
  offset: number;
  total: number;
}

/**
 * Slice a fully loaded group's members to the window `filmstripRange` picks
 * around the current post. A post not in the group windows from the start.
 */
export function windowFilmstrip<P extends { post: { hash: string } }>(
  posts: P[],
  currentHash: string
): FilmstripWindow<P> {
  const ordinal = posts.findIndex((p) => p.post.hash === currentHash) + 1;
  const { offset, size } = filmstripRange(ordinal, posts.length);
  if (offset === 0 && size === posts.length) return { posts, offset: 0, total: posts.length };
  return { posts: posts.slice(offset, offset + size), offset, total: posts.length };
}

export interface HiddenRun {
  /** Members hidden on this side of the window. */
  count: number;
  /**
   * 1-based ordinal of the hidden member adjacent to the window — the first
   * one a reader moving outward from the strip would reach.
   */
  nearestOrdinal: number;
}

/**
 * Members a windowed strip leaves out before and after its window, with the
 * hidden ordinal adjacent to the window on each side so the "+N" links open
 * the paginated group page exactly where the strip leaves off.
 */
export function hiddenRuns(
  offset: number,
  shown: number,
  total: number
): { before?: HiddenRun; after?: HiddenRun } {
  const afterCount = total - offset - shown;
  return {
    ...(offset > 0 && { before: { count: offset, nearestOrdinal: offset } }),
    ...(afterCount > 0 && { after: { count: afterCount, nearestOrdinal: offset + shown + 1 } }),
  };
}

/** Accessible name for a strip thumbnail link ("Page 3 of 15"). */
export function stripItemLabel(ordinal: number, total: number): string {
  return `Page ${ordinal} of ${total}`;
}
