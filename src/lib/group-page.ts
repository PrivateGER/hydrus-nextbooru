/**
 * Links into the paginated group detail page (`/groups/[id]?page=N`).
 *
 * The group page shows GROUP_PAGE_SIZE members per page; each member keeps
 * the `#p<ordinal>` anchor (1-based reading ordinal), so a link to an ordinal
 * must also name the page that ordinal lives on. Pure; unit tested.
 */

export const GROUP_PAGE_SIZE = 60;

/** 1-based group-page number holding a 1-based ordinal. */
export function groupPageForOrdinal(ordinal: number, pageSize = GROUP_PAGE_SIZE): number {
  if (!Number.isFinite(ordinal) || ordinal < 1) return 1;
  return Math.floor((Math.floor(ordinal) - 1) / pageSize) + 1;
}

/**
 * URL of a group page. With `ordinal`, targets the page holding that member
 * and anchors to it (`#p<ordinal>`); without, the first page.
 */
export function groupPageHref(groupId: number, ordinal?: number, pageSize = GROUP_PAGE_SIZE): string {
  if (ordinal === undefined || !Number.isFinite(ordinal) || ordinal < 1) {
    return `/groups/${groupId}`;
  }
  const n = Math.floor(ordinal);
  const page = groupPageForOrdinal(n, pageSize);
  return `/groups/${groupId}${page > 1 ? `?page=${page}` : ""}#p${n}`;
}

/** Parse the group page `?page=` param; anything invalid is page 1. */
export function parseGroupPageParam(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value && /^[1-9]\d*$/.test(value.trim()) ? Number(value.trim()) : 1;
}
