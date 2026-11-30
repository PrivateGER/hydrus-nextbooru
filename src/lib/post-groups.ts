import { prisma as defaultPrisma } from "@/lib/db";
import type { PrismaClient } from "@/generated/prisma/client";
import type { PostSummary } from "@/types/post";

/**
 * Bounded loaders for the post page's group strips.
 *
 * A post can sit in 100+ groups, some with hundreds of members, so the page
 * must not load every member of every group. It instead reads one summary
 * row per group (size, the post's ordinal, an ordered-member fingerprint for
 * deduplication) and then only a window of members for the few strips it
 * actually renders. Reading order everywhere is (position, postId): position
 * defaults to 0, so postId breaks ties exactly like the group page and reader.
 */

type QueryClient = Pick<PrismaClient, "$queryRaw">;

export interface PostGroupMembership {
  groupId: number;
  /** Number of posts in the group. */
  memberCount: number;
  /** 1-based reading ordinal of the post within the group. */
  ordinal: number;
  /**
   * md5 of the group's post ids in reading order: equal keys mean the same
   * posts in the same order (see dedupeFilmstripGroups).
   */
  sequenceKey: string;
}

/**
 * One summary row per group the post (by hash) belongs to, ordered by group
 * id. Aggregates over PostGroup only (no Post rows), via the groupId index.
 */
export async function getPostGroupMemberships(
  hash: string,
  client: QueryClient = defaultPrisma
): Promise<PostGroupMembership[]> {
  return client.$queryRaw<PostGroupMembership[]>`
    SELECT m."groupId" AS "groupId",
           count(*)::int AS "memberCount",
           (count(*) FILTER (
             WHERE (m.position, m."postId") < (cur.position, cur."postId")
           ) + 1)::int AS "ordinal",
           md5(string_agg(m."postId"::text, ',' ORDER BY m.position, m."postId")) AS "sequenceKey"
    FROM "Post" p
    JOIN "PostGroup" cur ON cur."postId" = p.id
    JOIN "PostGroup" m ON m."groupId" = cur."groupId"
    WHERE p.hash = ${hash}
    GROUP BY m."groupId", cur.position, cur."postId"
    ORDER BY m."groupId"
  `;
}

export interface GroupWindowRequest {
  groupId: number;
  /** 0-based index of the first member to load. */
  offset: number;
  /** Number of members to load. */
  size: number;
}

export interface GroupWindowMember {
  /** 1-based reading ordinal within the group. */
  ordinal: number;
  post: PostSummary & { id: number };
}

/**
 * Load a window of members (in reading order) for each requested group, in
 * one statement. Returns members keyed by group id, ordered by ordinal.
 */
export async function getGroupMemberWindows(
  requests: GroupWindowRequest[],
  client: QueryClient = defaultPrisma
): Promise<Map<number, GroupWindowMember[]>> {
  const windows = new Map<number, GroupWindowMember[]>();
  const valid = requests.filter((r) => r.size > 0);
  if (valid.length === 0) return windows;

  const rows = await client.$queryRaw<
    Array<{
      groupId: number;
      ordinal: number;
      id: number;
      hash: string;
      width: number | null;
      height: number | null;
      blurhash: string | null;
      mimeType: string;
    }>
  >`
    SELECT w.gid AS "groupId", r.ordinal::int AS "ordinal",
           p.id, p.hash, p.width, p.height, p.blurhash, p."mimeType"
    FROM unnest(
      ${valid.map((r) => r.groupId)}::int[],
      ${valid.map((r) => Math.max(0, Math.floor(r.offset)))}::int[],
      ${valid.map((r) => Math.floor(r.size))}::int[]
    ) AS w(gid, skip, take)
    CROSS JOIN LATERAL (
      SELECT pg."postId",
             row_number() OVER (ORDER BY pg.position, pg."postId") AS ordinal
      FROM "PostGroup" pg
      WHERE pg."groupId" = w.gid
      ORDER BY pg.position, pg."postId"
      OFFSET w.skip LIMIT w.take
    ) r
    JOIN "Post" p ON p.id = r."postId"
    ORDER BY w.gid, r.ordinal
  `;

  for (const { groupId, ordinal, ...post } of rows) {
    const members = windows.get(groupId);
    const member = { ordinal, post };
    if (members) {
      members.push(member);
    } else {
      windows.set(groupId, [member]);
    }
  }
  return windows;
}
