import { escapeSqlLike, prisma as defaultPrisma } from "@/lib/db";
import { SourceType, Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  isValidCreatorName,
  NUMERIC_CREATOR_SQL_PATTERN,
  PIXIV_USER_SQL_PATTERN,
} from "@/lib/creator-names";
import { seedToHexCursor } from "@/lib/random-order";
import { orderFamily } from "@/lib/group-family";

export { PIXIV_USER_PATTERN, isValidCreatorName } from "@/lib/creator-names";

export type OrderOption = "random" | "newest" | "oldest" | "largest";
const GROUP_PREVIEW_POST_LIMIT = 10;

export interface GroupsSearchParams {
  typeFilter?: SourceType;
  query?: string;
  creatorFilter?: string;
  order?: OrderOption;
  page?: number;
  pageSize?: number;
  seed?: string;
}

export interface MergedGroupMember {
  id: number;
  sourceType: SourceType;
  sourceId: string;
  title: string | null;
  translatedTitle: string | null;
}

export interface MergedGroup {
  contentHash: string;
  /**
   * The WHOLE family (every group with this member set), in `orderFamily`
   * display order: `groups[0]` is the primary group. Filters only decide which
   * families are listed; they never hide a family's other members.
   */
  groups: MergedGroupMember[];
  postCount: number;
  /** First few valid creators, most prolific first. */
  creators: string[];
  /** Number of valid creators in total (`creators` may be truncated). */
  creatorCount: number;
  /** Preview posts of the primary group in reading order (ordinal = index + 1). */
  posts: Array<{
    postId: number;
    groupId: number;
    position: number;
    post: {
      id: number;
      hash: string;
      width: number | null;
      height: number | null;
    };
  }>;
}

export interface TypeCount {
  sourceType: SourceType;
  /** Merged families (not raw groups) with at least one member of this type. */
  count: number;
}

interface GroupListStats {
  /** Per-type family counts under the active text/creator filters. */
  typeCounts: TypeCount[];
  /** Families matching the active text/creator filters, across all types. */
  allTypesCount: number;
  /** Families ignoring every filter. */
  mergedTotal: number;
  /** Raw (unmerged) eligible groups ignoring every filter. */
  totalGroups: number;
}

export interface GroupsSearchResult {
  groups: MergedGroup[];
  /**
   * Families per source type under the active text/creator filters (the type
   * filter itself excluded), so a type chip's count equals the `filteredCount`
   * the listing shows once that chip is selected.
   */
  typeCounts: TypeCount[];
  /** Families matching the text/creator filters across all types ("All" chip). */
  allTypesCount: number;
  /** Raw (unmerged) groups with 2+ members, ignoring filters. */
  totalGroups: number;
  /** Total merged (content-hash collapsed) groups ignoring filters - denominator for "X of Y" */
  mergedTotal: number;
  filteredCount: number;
  totalPages: number;
  page: number;
}

type RawFamilyRow = {
  contentHash: string;
  groupIds: number[];
  sourceTypes: string[];
  sourceIds: string[];
  titles: (string | null)[];
  translatedTitles: (string | null)[];
  postCount: bigint;
};

/**
 * Listing statistics in one statement: per-type family counts under the
 * text/creator filter (`familyHashes`, undefined = no filter), the filtered
 * all-types family count, and the unfiltered family/group totals.
 *
 * Families are deduplicated per (type, memberHash) by a hash aggregate first,
 * so no COUNT(DISTINCT) sort over char(32) hashes is needed; on prod (~40k
 * eligible groups) this is ~55ms, about what the old raw-group type counts
 * plus the separate merged-total count took together.
 */
async function getGroupListStats(
  prisma: PrismaClient,
  familyHashes: string[] | undefined
): Promise<GroupListStats> {
  const matched = familyHashes === undefined
    ? Prisma.sql`TRUE`
    : Prisma.sql`g."memberHash" = ANY(${familyHashes}::char(32)[])`;

  const rows = await prisma.$queryRaw<Array<{
    sourceType: string | null;
    count: bigint;
    total: bigint | null;
    groupTotal: bigint | null;
  }>>`
    WITH family_types AS (
      SELECT
        g."sourceType",
        g."memberHash",
        bool_or(${matched}) AS matched,
        COUNT(*)::bigint AS group_count
      FROM "Group" g
      WHERE g."memberCount" >= 2
        AND g."memberHash" IS NOT NULL
      GROUP BY g."sourceType", g."memberHash"
    ),
    type_counts AS (
      SELECT "sourceType", COUNT(*) FILTER (WHERE matched)::bigint AS count
      FROM family_types
      GROUP BY "sourceType"
    ),
    families AS (
      SELECT "memberHash", bool_or(matched) AS matched, SUM(group_count)::bigint AS group_count
      FROM family_types
      GROUP BY "memberHash"
    )
    SELECT "sourceType"::text AS "sourceType", count, NULL::bigint AS total, NULL::bigint AS "groupTotal"
    FROM type_counts
    UNION ALL
    SELECT
      NULL::text,
      COUNT(*) FILTER (WHERE matched)::bigint,
      COUNT(*)::bigint,
      COALESCE(SUM(group_count), 0)::bigint
    FROM families
  `;

  const stats: GroupListStats = { typeCounts: [], allTypesCount: 0, mergedTotal: 0, totalGroups: 0 };
  for (const row of rows) {
    if (row.sourceType) {
      stats.typeCounts.push({ sourceType: row.sourceType as SourceType, count: Number(row.count) });
    } else {
      stats.allTypesCount = Number(row.count);
      stats.mergedTotal = Number(row.total ?? 0n);
      stats.totalGroups = Number(row.groupTotal ?? 0n);
    }
  }
  stats.typeCounts.sort((a, b) => b.count - a.count || a.sourceType.localeCompare(b.sourceType));
  return stats;
}

/**
 * Merged-family counts per source type (only groups with 2+ members): a
 * family holding a Pixiv and a TITLE group counts once for each type, and two
 * same-type groups with identical members count once.
 */
export async function getGroupTypeCounts(prisma: PrismaClient = defaultPrisma): Promise<TypeCount[]> {
  const { typeCounts } = await getGroupListStats(prisma, undefined);
  return typeCounts.filter((t) => t.count > 0);
}

async function getRandomContentHashes({
  prisma,
  whereClause,
  seed,
  offset,
  pageSize,
}: {
  prisma: PrismaClient;
  whereClause: Prisma.Sql;
  seed: string;
  offset: number;
  pageSize: number;
}): Promise<string[]> {
  if (pageSize <= 0) {
    return [];
  }

  const cursor = seedToHexCursor(seed, 32);
  const firstRows = await prisma.$queryRaw<Array<{ contentHash: string }>>`
    WITH filtered_hashes AS (
      SELECT DISTINCT g."memberHash" AS content_hash
      FROM "Group" g
      ${whereClause}
    )
    SELECT content_hash AS "contentHash"
    FROM filtered_hashes
    WHERE content_hash >= ${cursor}
    ORDER BY content_hash ASC
    LIMIT ${pageSize} OFFSET ${offset}
  `;

  const pageHashes = firstRows.map((row) => row.contentHash);
  if (pageHashes.length >= pageSize) {
    return pageHashes;
  }

  let wrapOffset = 0;
  if (pageHashes.length === 0 && offset > 0) {
    const [{ count }] = await prisma.$queryRaw<Array<{ count: bigint }>>`
      WITH filtered_hashes AS (
        SELECT DISTINCT g."memberHash" AS content_hash
        FROM "Group" g
        ${whereClause}
      )
      SELECT COUNT(*)::bigint as count
      FROM filtered_hashes
      WHERE content_hash >= ${cursor}
    `;
    wrapOffset = Math.max(0, offset - Number(count));
  }

  const wrappedRows = await prisma.$queryRaw<Array<{ contentHash: string }>>`
    WITH filtered_hashes AS (
      SELECT DISTINCT g."memberHash" AS content_hash
      FROM "Group" g
      ${whereClause}
    )
    SELECT content_hash AS "contentHash"
    FROM filtered_hashes
    WHERE content_hash < ${cursor}
    ORDER BY content_hash ASC
    LIMIT ${pageSize - pageHashes.length} OFFSET ${wrapOffset}
  `;

  return [...pageHashes, ...wrappedRows.map((row) => row.contentHash)];
}

/**
 * Hydrate the WHOLE family of each selected content hash, in input order.
 * Deliberately not filtered: a family selected by a type/text/creator filter
 * still shows its sibling titles and sources.
 */
async function getFamiliesByContentHashes(
  prisma: PrismaClient,
  contentHashes: string[]
): Promise<RawFamilyRow[]> {
  if (contentHashes.length === 0) {
    return [];
  }

  return prisma.$queryRaw<RawFamilyRow[]>`
    WITH selected_hashes AS (
      SELECT hash, ord
      FROM unnest(${contentHashes}::text[]) WITH ORDINALITY AS selected(hash, ord)
    )
    SELECT
      g."memberHash" as "contentHash",
      ARRAY_AGG(g.id ORDER BY g.id) as "groupIds",
      ARRAY_AGG(g."sourceType"::text ORDER BY g.id) as "sourceTypes",
      ARRAY_AGG(g."sourceId" ORDER BY g.id) as "sourceIds",
      ARRAY_AGG(g."title" ORDER BY g.id) as "titles",
      ARRAY_AGG(ct."translatedContent" ORDER BY g.id) as "translatedTitles",
      MAX(g."memberCount")::bigint as "postCount"
    FROM selected_hashes
    JOIN "Group" g ON g."memberHash" = selected_hashes.hash::char(32)
    LEFT JOIN "ContentTranslation" ct ON g."titleHash" = ct."contentHash"
    WHERE g."memberCount" >= 2
    GROUP BY selected_hashes.ord, g."memberHash"
    ORDER BY selected_hashes.ord ASC
  `;
}

function normalizeTextFilter(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function containsPattern(value: string): string {
  return `%${escapeSqlLike(value)}%`;
}

function validCreatorSqlPredicate(nameExpression: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`${nameExpression} !~ ${NUMERIC_CREATOR_SQL_PATTERN} AND ${nameExpression} !~* ${PIXIV_USER_SQL_PATTERN}`;
}

/**
 * Uncorrelated subquery of group ids that have a valid ARTIST tag matching
 * `pattern`. Anchored on `Tag` so the name ILIKE uses the trigram index.
 */
function artistMatchGroupIds(pattern: string): Prisma.Sql {
  return Prisma.sql`
    SELECT artist_pg."groupId"
    FROM "Tag" artist_t
    JOIN "PostTag" artist_pt ON artist_pt."tagId" = artist_t.id
    JOIN "PostGroup" artist_pg ON artist_pg."postId" = artist_pt."postId"
    WHERE artist_t.category = 'ARTIST'::"TagCategory"
      AND artist_t.name ILIKE ${pattern}
      AND ${validCreatorSqlPredicate(Prisma.sql`artist_t.name`)}
  `;
}

/**
 * Pre-resolved text/creator filter matches, as FAMILY member hashes. A
 * filtered request evaluates the where clause in several queries (stats, page
 * hashes, hash wrap); resolving the expensive match sets ONCE per request and
 * passing them as a hash array keeps those queries to cheap
 * `"memberHash" = ANY(...)` probes instead of re-running ILIKE scans and the
 * artist tag fan-out join.
 *
 * Matching is family-level: a family matches the text filter when ANY of its
 * groups does (a Pixiv work matches its sibling collection's title), so a type
 * filter combined with a text filter keeps a Pixiv card whose title lives on
 * the TITLE sibling. `undefined` = no text/creator filter; an empty array
 * matches nothing.
 */
async function resolveFilterFamilyHashes(
  prisma: PrismaClient,
  { query, creatorFilter }: Pick<GroupsSearchParams, "query" | "creatorFilter">
): Promise<string[] | undefined> {
  const normalizedQuery = normalizeTextFilter(query);
  const normalizedCreatorFilter = normalizeTextFilter(creatorFilter);
  const queryPattern = normalizedQuery ? containsPattern(normalizedQuery) : undefined;
  const creatorPattern = normalizedCreatorFilter ? containsPattern(normalizedCreatorFilter) : undefined;

  const familiesOf = (matchedGroupIds: Prisma.Sql) => prisma.$queryRaw<Array<{ hash: string }>>`
    SELECT DISTINCT mg."memberHash" AS hash
    FROM (${matchedGroupIds}) AS matched
    JOIN "Group" mg ON mg.id = matched.id
    WHERE mg."memberCount" >= 2
      AND mg."memberHash" IS NOT NULL
  `;

  const queryHashesPromise = queryPattern
    ? familiesOf(Prisma.sql`
        SELECT tg.id
        FROM "Group" tg
        WHERE tg."sourceId" ILIKE ${queryPattern}
           OR tg.title ILIKE ${queryPattern}
        UNION
        SELECT tg2.id
        FROM "Group" tg2
        JOIN "ContentTranslation" tct ON tg2."titleHash" = tct."contentHash"
        WHERE tct."translatedContent" ILIKE ${queryPattern}
        UNION
        ${artistMatchGroupIds(queryPattern)}
      `)
    : Promise.resolve(undefined);

  const creatorHashesPromise = creatorPattern
    ? familiesOf(Prisma.sql`
        SELECT DISTINCT creator_match."groupId" AS id
        FROM (${artistMatchGroupIds(creatorPattern)}) AS creator_match
      `)
    : Promise.resolve(undefined);

  const [queryRows, creatorRows] = await Promise.all([queryHashesPromise, creatorHashesPromise]);
  const queryHashes = queryRows?.map((row) => row.hash);
  const creatorHashes = creatorRows?.map((row) => row.hash);
  if (queryHashes === undefined) return creatorHashes;
  if (creatorHashes === undefined) return queryHashes;
  const creatorSet = new Set(creatorHashes);
  return queryHashes.filter((hash) => creatorSet.has(hash));
}

function buildGroupsWhereClause(
  typeFilter: SourceType | undefined,
  familyHashes: string[] | undefined
): Prisma.Sql {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`g."memberCount" >= 2`,
    Prisma.sql`g."memberHash" IS NOT NULL`,
  ];

  if (typeFilter) {
    conditions.push(Prisma.sql`g."sourceType" = ${typeFilter}::"SourceType"`);
  }

  if (familyHashes !== undefined) {
    conditions.push(Prisma.sql`g."memberHash" = ANY(${familyHashes}::char(32)[])`);
  }

  return Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`;
}

/**
 * One page of families for the non-random orders, hydrated in the same
 * statement: the filtered rows only pick and order the page's member hashes;
 * the outer join then loads every group of each picked family.
 */
async function getOrderedFamilies({
  prisma,
  whereClause,
  order,
  offset,
  pageSize,
}: {
  prisma: PrismaClient;
  whereClause: Prisma.Sql;
  order: Exclude<OrderOption, "random">;
  offset: number;
  pageSize: number;
}): Promise<RawFamilyRow[]> {
  const orderClause = {
    newest: Prisma.sql`ORDER BY min_group_id DESC`,
    oldest: Prisma.sql`ORDER BY min_group_id ASC`,
    largest: Prisma.sql`ORDER BY max_post_count DESC, min_group_id DESC`,
  }[order];

  return prisma.$queryRaw<RawFamilyRow[]>`
    WITH page_families AS (
      SELECT
        g."memberHash" AS content_hash,
        MIN(g.id) AS min_group_id,
        MAX(g."memberCount") AS max_post_count
      FROM "Group" g
      ${whereClause}
      GROUP BY g."memberHash"
      ${orderClause}
      LIMIT ${pageSize} OFFSET ${offset}
    )
    SELECT
      page_families.content_hash AS "contentHash",
      ARRAY_AGG(g.id ORDER BY g.id) AS "groupIds",
      ARRAY_AGG(g."sourceType"::text ORDER BY g.id) AS "sourceTypes",
      ARRAY_AGG(g."sourceId" ORDER BY g.id) AS "sourceIds",
      ARRAY_AGG(g."title" ORDER BY g.id) AS "titles",
      ARRAY_AGG(ct."translatedContent" ORDER BY g.id) AS "translatedTitles",
      MAX(g."memberCount")::bigint AS "postCount",
      page_families.min_group_id,
      page_families.max_post_count
    FROM page_families
    JOIN "Group" g ON g."memberHash" = page_families.content_hash
    LEFT JOIN "ContentTranslation" ct ON g."titleHash" = ct."contentHash"
    WHERE g."memberCount" >= 2
    GROUP BY page_families.content_hash, page_families.min_group_id, page_families.max_post_count
    ${orderClause}
  `;
}

/** Number of valid creators shown per card; `creatorCount` has the total. */
const GROUP_CREATOR_LIMIT = 3;

/**
 * Search for merged groups (families) with pagination and ordering.
 *
 * Statements per request: the filter resolver (only with a text/creator
 * filter; its two halves run in parallel), one stats statement (counts for
 * the chips, the filtered total and the unfiltered totals), the page (random:
 * 1-3 hash statements + 1 hydration; other orders: 1 combined statement), and
 * the primary groups' previews + artist tags (parallel).
 */
export async function searchGroups(
  params: GroupsSearchParams = {},
  prisma: PrismaClient = defaultPrisma
): Promise<GroupsSearchResult> {
  const {
    typeFilter,
    query,
    creatorFilter,
    order = "random",
    page = 1,
    pageSize = 50,
    seed = "",
  } = params;

  const offset = (page - 1) * pageSize;
  const isFiltered = Boolean(
    typeFilter || normalizeTextFilter(query) || normalizeTextFilter(creatorFilter)
  );

  const familyHashes = await resolveFilterFamilyHashes(prisma, { query, creatorFilter });
  const whereClause = buildGroupsWhereClause(typeFilter, familyHashes);

  const listStatsPromise = getGroupListStats(prisma, familyHashes);
  // Mark as observed: if the page query below throws first, this in-flight
  // promise would otherwise reject unhandled and can kill the process. The
  // real result (and rejection) is still consumed by Promise.all below.
  listStatsPromise.catch(() => {});

  const familiesPromise: Promise<RawFamilyRow[]> = order === "random"
    ? getRandomContentHashes({ prisma, whereClause, seed, offset, pageSize })
        .then((contentHashes) => getFamiliesByContentHashes(prisma, contentHashes))
    : getOrderedFamilies({ prisma, whereClause, order, offset, pageSize });

  const [listStats, familiesRaw] = await Promise.all([listStatsPromise, familiesPromise]);

  const families = familiesRaw.map((row) => ({
    contentHash: row.contentHash,
    postCount: Number(row.postCount),
    groups: orderFamily(row.groupIds.map((id, i): MergedGroupMember => ({
      id,
      sourceType: row.sourceTypes[i] as SourceType,
      sourceId: row.sourceIds[i],
      title: row.titles[i],
      translatedTitle: row.translatedTitles[i],
    }))),
  }));

  // Previews and creators come from each family's primary group: it carries
  // the canonical source ordering, and every member has the same posts.
  const primaryGroupIds = families.map((family) => family.groups[0].id);
  const groupPostsPromise: Promise<Array<{
    postId: number;
    groupId: number;
    position: number;
    id: number;
    hash: string;
    width: number | null;
    height: number | null;
  }>> = primaryGroupIds.length > 0 ? prisma.$queryRaw<{
    postId: number;
    groupId: number;
    position: number;
    id: number;
    hash: string;
    width: number | null;
    height: number | null;
  }[]>`
    WITH ranked_group_posts AS (
      SELECT
        pg."postId",
        pg."groupId",
        pg.position,
        p.id,
        p.hash,
        p.width,
        p.height,
        ROW_NUMBER() OVER (PARTITION BY pg."groupId" ORDER BY pg.position ASC, pg."postId" ASC) AS row_number
      FROM "PostGroup" pg
      JOIN "Post" p ON p.id = pg."postId"
      WHERE pg."groupId" = ANY(${primaryGroupIds}::int[])
    )
    SELECT
      "postId",
      "groupId",
      position,
      id,
      hash,
      width,
      height
    FROM ranked_group_posts
    WHERE row_number <= ${GROUP_PREVIEW_POST_LIMIT}
    ORDER BY "groupId" ASC, position ASC, "postId" ASC
  ` : Promise.resolve([]);

  const artistTagsPromise: Promise<Array<{
    groupId: number;
    name: string;
    postCount: number;
  }>> = primaryGroupIds.length > 0 ? prisma.$queryRaw<{
    groupId: number;
    name: string;
    postCount: number;
  }[]>`
    SELECT pg."groupId", t.name, MAX(t."postCount")::int AS "postCount"
    FROM "PostGroup" pg
    JOIN "PostTag" pt ON pt."postId" = pg."postId"
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pg."groupId" = ANY(${primaryGroupIds}::int[])
      AND t.category = 'ARTIST'::"TagCategory"
    GROUP BY pg."groupId", t.name
    ORDER BY pg."groupId" ASC, "postCount" DESC, t.name ASC
  ` : Promise.resolve([]);

  const [groupPostsRaw, artistTagsRaw] = await Promise.all([
    groupPostsPromise,
    artistTagsPromise,
  ]);

  const postsByGroup = new Map<number, MergedGroup["posts"]>();
  for (const row of groupPostsRaw) {
    const existing = postsByGroup.get(row.groupId) || [];
    existing.push({
      postId: row.postId,
      groupId: row.groupId,
      position: row.position,
      post: {
        id: row.id,
        hash: row.hash,
        width: row.width,
        height: row.height,
      },
    });
    postsByGroup.set(row.groupId, existing);
  }

  const creatorsByGroup = new Map<number, string[]>();
  for (const row of artistTagsRaw) {
    if (!isValidCreatorName(row.name)) continue;
    const existing = creatorsByGroup.get(row.groupId) || [];
    existing.push(row.name);
    creatorsByGroup.set(row.groupId, existing);
  }

  const groups: MergedGroup[] = families.map((family) => {
    const primaryId = family.groups[0].id;
    const creators = creatorsByGroup.get(primaryId) || [];
    return {
      ...family,
      creators: creators.slice(0, GROUP_CREATOR_LIMIT),
      creatorCount: creators.length,
      posts: (postsByGroup.get(primaryId) || []).slice(0, GROUP_PREVIEW_POST_LIMIT),
    };
  });

  // The filtered count is the same number the chips show: the selected
  // type's family count, or the all-types count without a type filter.
  const filteredCount = typeFilter
    ? listStats.typeCounts.find((t) => t.sourceType === typeFilter)?.count ?? 0
    : listStats.allTypesCount;
  const typeCounts = listStats.typeCounts.filter(
    (t) => t.count > 0 || t.sourceType === typeFilter
  );

  // Same statement, so mergedTotal >= filteredCount already; the max is a
  // cheap belt-and-braces guard against ever rendering "47 of 45".
  const mergedTotal = isFiltered
    ? Math.max(listStats.mergedTotal, filteredCount)
    : listStats.mergedTotal;

  return {
    groups,
    typeCounts,
    allTypesCount: listStats.allTypesCount,
    totalGroups: listStats.totalGroups,
    mergedTotal,
    filteredCount,
    totalPages: Math.ceil(filteredCount / pageSize),
    page,
  };
}
