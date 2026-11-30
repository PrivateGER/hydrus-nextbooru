import { SourceType } from "@/generated/prisma/enums";
import { familyTitle, orderFamily, pickPrimaryGroup, sameText } from "@/lib/group-family";
import { GROUP_PAGE_SIZE } from "@/lib/group-page";
import { sourceTypeLabel } from "@/components/source-badge";

/**
 * Pure view logic for the group detail page (`/groups/[id]`) and the reader:
 * page clamping, the family header shared by every member of a family, and
 * accessible labels. Free of Prisma/React state so it is unit testable; the
 * data loader lives in group-detail.ts.
 */

export interface FamilyMember {
  id: number;
  sourceType: SourceType | string;
  sourceId: string;
  title: string | null;
  translatedTitle: string | null;
  sourceLanguage: string | null;
  targetLanguage: string | null;
}

export interface GroupPageWindow {
  /** Clamped 1-based page. */
  page: number;
  totalPages: number;
  /** Rows to skip for this page. */
  offset: number;
}

/**
 * Clamp a requested group page into [1, totalPages]. An empty group still
 * has one (empty) page so the page renders its empty state.
 */
export function groupPageWindow(
  requestedPage: number,
  total: number,
  pageSize = GROUP_PAGE_SIZE
): GroupPageWindow {
  const totalPages = Math.max(1, Math.ceil(Math.max(0, total) / pageSize));
  const requested = Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1;
  const page = Math.min(Math.max(requested, 1), totalPages);
  return { page, totalPages, offset: (page - 1) * pageSize };
}

/** URL of a group page without an anchor (page 1 has no query string). */
export function groupPagePath(groupId: number, page: number): string {
  return page > 1 ? `/groups/${groupId}?page=${page}` : `/groups/${groupId}`;
}

/** Fallback name for an untitled group: "Pixiv 107817094". */
export function groupFallbackName(group: { sourceType: SourceType | string; sourceId: string }): string {
  return `${sourceTypeLabel(group.sourceType)} ${group.sourceId}`;
}

/**
 * The name a family displays everywhere (group page h1, reader title):
 * the family title, else the primary group's "<Source> <id>".
 */
export function familyDisplayName<G extends FamilyMember>(family: readonly G[]): string {
  const { title } = familyTitle(family);
  return title ?? groupFallbackName(pickPrimaryGroup(family));
}

/** Source links rendered inline in the header; the rest sit in the disclosure. */
export const INLINE_SOURCE_LINK_LIMIT = 3;

export interface FamilyHeader<G extends FamilyMember> {
  /** h1 text. */
  name: string;
  /** Untranslated title when the h1 shows a differing translation. */
  originalTitle: string | null;
  /** Member whose title the header shows (owns the translate control). */
  titleMember: G | null;
  /** Further titled members not named in the header. */
  otherTitleCount: number;
  /** Primary group: Read/Continue target when member orders agree. */
  primary: G;
  /** Distinct source types in family order (badge row; never one per member). */
  sourceTypes: string[];
  /** Non-TITLE members, primary first: the header's source links. */
  sourceMembers: G[];
  /** sourceMembers shown inline (capped). */
  inlineSourceMembers: G[];
  /** Every family member except the group being viewed, in family order. */
  otherMembers: G[];
}

/**
 * Header data for any member of a family. Every member gets the same
 * identity (title, badges, source links) so a family reads as one work no
 * matter which of its groups the user opened; only `otherMembers` excludes
 * the viewed group.
 */
export function familyHeader<G extends FamilyMember>(
  family: readonly G[],
  currentGroupId: number
): FamilyHeader<G> {
  const ordered = orderFamily(family);
  const primary = ordered[0];
  const { originalTitle, titleGroupId, otherTitleCount } = familyTitle(family);
  const titleMember = titleGroupId === null ? null : ordered.find((g) => g.id === titleGroupId) ?? null;
  const sourceMembers = ordered.filter((g) => g.sourceType !== SourceType.TITLE);
  const sourceTypes = [...new Set(ordered.map((g) => String(g.sourceType)))];
  return {
    name: familyDisplayName(family),
    originalTitle,
    titleMember,
    otherTitleCount,
    primary,
    sourceTypes,
    sourceMembers,
    inlineSourceMembers: sourceMembers.slice(0, INLINE_SOURCE_LINK_LIMIT),
    otherMembers: ordered.filter((g) => g.id !== currentGroupId),
  };
}

/**
 * Summary line for the "other members" disclosure:
 * "Also listed under 94 other collections", "... 1 other source",
 * "... 3 other collections/sources".
 */
export function otherMembersSummary(others: readonly { sourceType: SourceType | string }[]): string {
  const n = others.length;
  const titles = others.filter((g) => g.sourceType === SourceType.TITLE).length;
  const noun =
    titles === n
      ? n === 1 ? "collection" : "collections"
      : titles === 0
        ? n === 1 ? "source" : "sources"
        : "collections/sources";
  return `Also listed under ${n} other ${noun}`;
}

/** Label for one member in a disclosure list: its title, else "<Source> <id>". */
export function memberLabel(member: FamilyMember): string {
  return member.translatedTitle || member.title || groupFallbackName(member);
}

/** Accessible name of a grid thumbnail link: "Page 3 of 856". */
export function memberLinkLabel(ordinal: number, total: number): string {
  return `Page ${ordinal} of ${total}`;
}

/**
 * Whether a stored title translation adds nothing: it equals the original
 * (e.g. "untitled" -> "untitled") or was translated into its own language.
 * Such translations get no "original (EN) Re-translate" line.
 */
export function isRedundantTranslation(
  title: string,
  translation: {
    translatedTitle: string | null;
    sourceLanguage: string | null;
    targetLanguage: string | null;
  } | null | undefined
): boolean {
  if (!translation?.translatedTitle) return false;
  if (sameText(translation.translatedTitle, title)) return true;
  const source = translation.sourceLanguage?.trim().toLowerCase();
  const target = translation.targetLanguage?.trim().toLowerCase();
  return Boolean(source && target && source === target);
}
