import { SourceType } from "@/generated/prisma/enums";

/**
 * Pure helpers for a group "family": every group holding the same member set
 * (same `Group.memberHash`). The groups listing collapses a family into one
 * card — typically a Pixiv work plus the synthetic TITLE collection derived
 * from its title tags — and every surface that shows a family must agree on
 * which group is primary and which title it displays.
 *
 * Kept free of React/Next/Prisma-client imports so it is unit testable.
 */

export interface FamilyMemberShape {
  id: number;
  sourceType: SourceType | string;
}

export interface FamilyTitleShape extends FamilyMemberShape {
  title: string | null;
  translatedTitle: string | null;
}

const isTitleGroup = (g: FamilyMemberShape) => g.sourceType === SourceType.TITLE;

/**
 * The family's primary group: the lowest-id non-TITLE group (it carries the
 * canonical source ordering and a source link), else the lowest-id group.
 * Listing card links, "Read"/"Continue" buttons and reading progress all use
 * the primary group so a family has one page and one reading position.
 */
export function pickPrimaryGroup<G extends FamilyMemberShape>(groups: readonly G[]): G {
  if (groups.length === 0) {
    throw new Error("pickPrimaryGroup: empty family");
  }
  const byId = [...groups].sort((a, b) => a.id - b.id);
  return byId.find((g) => !isTitleGroup(g)) ?? byId[0];
}

/**
 * Family members in display order: primary first, then other source groups,
 * then TITLE groups, each by ascending id.
 */
export function orderFamily<G extends FamilyMemberShape>(groups: readonly G[]): G[] {
  if (groups.length === 0) return [];
  const primary = pickPrimaryGroup(groups);
  const rest = groups
    .filter((g) => g.id !== primary.id)
    .sort((a, b) => {
      const at = isTitleGroup(a) ? 1 : 0;
      const bt = isTitleGroup(b) ? 1 : 0;
      return at - bt || a.id - b.id;
    });
  return [primary, ...rest];
}

export interface FamilyTitle {
  /** Display title (translation preferred), or null when no member has one. */
  title: string | null;
  /** Untranslated title when `title` is a translation that differs from it. */
  originalTitle: string | null;
  /** Group the title came from. */
  titleGroupId: number | null;
  /** Further titled members not shown (e.g. a reused image in 95 collections). */
  otherTitleCount: number;
}

/**
 * The single title a family displays: the lowest-id titled member's
 * translation, falling back to its raw title. Other titled members are only
 * counted so surfaces can render "+N other titles" instead of all of them.
 */
export function familyTitle<G extends FamilyTitleShape>(groups: readonly G[]): FamilyTitle {
  const titled = groups
    .filter((g) => Boolean(g.translatedTitle || g.title))
    .sort((a, b) => a.id - b.id);
  const first = titled[0];
  if (!first) {
    return { title: null, originalTitle: null, titleGroupId: null, otherTitleCount: 0 };
  }
  const title = first.translatedTitle || first.title;
  const originalTitle =
    first.translatedTitle && first.title && !sameText(first.translatedTitle, first.title)
      ? first.title
      : null;
  return { title, originalTitle, titleGroupId: first.id, otherTitleCount: titled.length - 1 };
}

/** Case- and whitespace-insensitive text equality (for "translation == original"). */
export function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  return norm(a) === norm(b);
}
