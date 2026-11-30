import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { prisma as defaultPrisma } from "@/lib/db";
import { isValidCreatorName } from "@/lib/creator-names";
import { pickPrimaryGroup } from "@/lib/group-family";
import { GROUP_PAGE_SIZE } from "@/lib/group-page";
import { type FamilyMember, groupPageWindow } from "@/lib/group-detail-view";

/**
 * Data loading for the paginated group detail page. Only the requested page
 * slice of members is loaded (a group can hold 800+ posts); the family,
 * member count and creators are resolved in SQL without pulling every
 * member id into JS.
 */

const CREATOR_CANDIDATES = 10;
const CREATOR_LIMIT = 5;

const familyMemberSelect = {
  id: true,
  sourceType: true,
  sourceId: true,
  title: true,
  memberHash: true,
  translation: {
    select: { translatedContent: true, sourceLanguage: true, targetLanguage: true },
  },
} satisfies Prisma.GroupSelect;

type FamilyMemberRow = Prisma.GroupGetPayload<{ select: typeof familyMemberSelect }>;

function toFamilyMember(row: FamilyMemberRow): FamilyMember {
  return {
    id: row.id,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    title: row.title,
    translatedTitle: row.translation?.translatedContent ?? null,
    sourceLanguage: row.translation?.sourceLanguage ?? null,
    targetLanguage: row.translation?.targetLanguage ?? null,
  };
}

/**
 * Every group sharing `group`'s member set (same memberHash), the group
 * itself included. A group without a memberHash (no members) is its own
 * family.
 */
async function loadFamily(
  group: FamilyMemberRow,
  prisma: PrismaClient
): Promise<FamilyMember[]> {
  if (!group.memberHash) return [toFamilyMember(group)];
  const rows = await prisma.group.findMany({
    where: { memberHash: group.memberHash },
    select: familyMemberSelect,
    orderBy: { id: "asc" },
  });
  // Defensive: the viewed group is always part of its own family.
  if (!rows.some((r) => r.id === group.id)) rows.push(group);
  return rows.map(toFamilyMember);
}

/** A group's family for surfaces that only need its identity (the reader). */
export async function getGroupFamily(
  groupId: number,
  prisma: PrismaClient = defaultPrisma
): Promise<FamilyMember[] | null> {
  const group = await prisma.group.findUnique({ where: { id: groupId }, select: familyMemberSelect });
  return group ? loadFamily(group, prisma) : null;
}

/**
 * Whether two groups list their (identical) member sets in the same reading
 * order — (position, postId), the order every surface uses. Compared in SQL
 * so neither member list is loaded into JS.
 */
async function sameMemberOrder(aId: number, bId: number, prisma: PrismaClient): Promise<boolean> {
  const [row] = await prisma.$queryRaw<Array<{ same: boolean }>>`
    WITH a AS (
      SELECT "postId", ROW_NUMBER() OVER (ORDER BY position, "postId") AS rn
      FROM "PostGroup" WHERE "groupId" = ${aId}
    ),
    b AS (
      SELECT "postId", ROW_NUMBER() OVER (ORDER BY position, "postId") AS rn
      FROM "PostGroup" WHERE "groupId" = ${bId}
    )
    SELECT NOT EXISTS (
      SELECT 1 FROM a FULL JOIN b USING ("postId")
      WHERE a.rn IS DISTINCT FROM b.rn
    ) AS same
  `;
  return row?.same ?? false;
}

/** Top artist names across a group's members (valid creator names only). */
async function loadCreators(groupId: number, prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ name: string }>>`
    SELECT t.name, MAX(t."postCount") AS "postCount"
    FROM "PostGroup" pg
    JOIN "PostTag" pt ON pt."postId" = pg."postId"
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pg."groupId" = ${groupId}
      AND t.category = 'ARTIST'::"TagCategory"
    GROUP BY t.name
    ORDER BY "postCount" DESC, t.name ASC
    LIMIT ${CREATOR_CANDIDATES}
  `;
  return rows.map((r) => r.name).filter(isValidCreatorName).slice(0, CREATOR_LIMIT);
}

export interface GroupDetailMember {
  /** Absolute 1-based reading ordinal within the group. */
  ordinal: number;
  post: {
    id: number;
    hash: string;
    width: number | null;
    height: number | null;
    blurhash: string | null;
    mimeType: string;
  };
}

export interface GroupDetail {
  group: FamilyMember;
  family: FamilyMember[];
  /** Group whose reader/progress Read/Continue uses (primary when orders agree). */
  readGroupId: number;
  total: number;
  page: number;
  totalPages: number;
  pageSize: number;
  members: GroupDetailMember[];
  creators: string[];
}

export type GroupDetailResult =
  | { kind: "not-found" }
  /** Requested page is out of range; redirect to the clamped page. */
  | { kind: "redirect"; page: number }
  | { kind: "ok"; detail: GroupDetail };

/**
 * Load one page of a group's detail view: the group, its family, the member
 * count, the requested page's members (absolute ordinals), creators, and
 * which group Read/Continue should target.
 */
export async function getGroupDetail(
  groupId: number,
  requestedPage: number,
  prisma: PrismaClient = defaultPrisma,
  pageSize = GROUP_PAGE_SIZE
): Promise<GroupDetailResult> {
  const groupRow = await prisma.group.findUnique({ where: { id: groupId }, select: familyMemberSelect });
  if (!groupRow) return { kind: "not-found" };

  // The slice for the requested page is fetched speculatively alongside the
  // count; an out-of-range request discards it and redirects.
  const requested = Math.max(1, Math.floor(requestedPage) || 1);
  const [family, total, rows, creators] = await Promise.all([
    loadFamily(groupRow, prisma),
    prisma.postGroup.count({ where: { groupId } }),
    prisma.postGroup.findMany({
      where: { groupId },
      select: {
        post: {
          select: { id: true, hash: true, width: true, height: true, blurhash: true, mimeType: true },
        },
      },
      // postId breaks position ties (position defaults to 0) so reading
      // order is stable and matches the post page and reader.
      orderBy: [{ position: "asc" }, { postId: "asc" }],
      skip: (requested - 1) * pageSize,
      take: pageSize,
    }),
    loadCreators(groupId, prisma),
  ]);

  const window = groupPageWindow(requested, total, pageSize);
  if (window.page !== requested) return { kind: "redirect", page: window.page };

  const primary = pickPrimaryGroup(family);
  const readGroupId =
    primary.id === groupId || (await sameMemberOrder(groupId, primary.id, prisma))
      ? primary.id
      : groupId;

  return {
    kind: "ok",
    detail: {
      group: toFamilyMember(groupRow),
      family,
      readGroupId,
      total,
      page: window.page,
      totalPages: window.totalPages,
      pageSize,
      members: rows.map((row, index) => ({ ordinal: window.offset + index + 1, post: row.post })),
      creators,
    },
  };
}
