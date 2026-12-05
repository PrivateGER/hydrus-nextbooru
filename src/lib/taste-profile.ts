/**
 * Taste profile: a background-computed, human-readable explanation of what
 * the "For You" feed has learned.
 *
 * The same weighted taste members the feed ranks from (favorites plus recent
 * views, collapsed by group; see `selectTasteMembers` in @/lib/feed) are
 * clustered in embedding space like the feed does, and every cluster is
 * mapped back to its example posts and its most characteristic tags
 * (@/lib/taste-analysis). Alongside: the tags that characterize the taste as
 * a whole, and the tags that show up in "not interested" dismissals far more
 * than in what is liked.
 *
 * Slow by design and never on a request path: a scheduler started from
 * instrumentation recomputes it when favorites or dismissals change (checked
 * every {@link TASTE_PROFILE_SCHEDULE}.checkIntervalMs) or when the newest
 * snapshot is older than `maxAgeMs`; the page reads the newest stored
 * snapshot. Each fit warm-starts from the previous snapshot's centroids so
 * clusters keep their shape between refreshes.
 *
 * Single-process assumption (see CLAUDE.md): the in-flight guard and the
 * scheduler are per process.
 */

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { findNearestByVector, getEmbeddingVectorsForPosts } from "@/lib/embeddings/store";
import {
  FEED_CONFIG,
  SIGNAL_COLLAPSE_OVERFETCH,
  embeddingConfigKey,
  resolveEmbeddingConfig,
  selectTasteMembers,
  type FeedConfig,
} from "@/lib/feed";
import { getStoredFeedSettings } from "@/lib/feed-settings";
import { createLogger } from "@/lib/logger";
import { fitTasteModel, normalizeRows, type TasteMember, type TasteModel } from "@/lib/taste";
import {
  collectionShare,
  contrastRates,
  contrastSets,
  higherShare,
  isProvenanceTag,
  favoriteRegion,
  liftTags,
  packCentroids,
  summarizeClusterGroups,
  sufficiency,
  tagShares,
  unpackCentroids,
  type RateContrast,
  type RateContrastOptions,
  type SetContrastOptions,
  type Sufficiency,
  type TagInfo,
  type TagLift,
  type TagLiftOptions,
  type TasteProfileCluster,
  type WeightedPost,
} from "@/lib/taste-analysis";

const tasteLog = createLogger("taste");

export const TASTE_PROFILE_VERSION = 2;

export interface TasteProfileData {
  version: typeof TASTE_PROFILE_VERSION;
  /** Taste members modeled (favorites + views after group collapse and caps). */
  memberCount: number;
  favoriteCount: number;
  viewCount: number;
  /** Members with an embedding under the active config (the clustered ones). */
  embeddedCount: number;
  dismissalCount: number;
  /** Heaviest first; empty when embeddings are off or no member is embedded. */
  clusters: TasteProfileCluster[];
  /** Tags characterizing all members against the collection. */
  overall: TagLift[];
  /** Tags characterizing dismissals against what is liked. */
  avoided: TagLift[];
  /**
   * Among post cards seen in grids (see @/lib/engagement), tags opened far
   * more or less often than cards in general. Empty until `seen` and
   * `opened` are both enough.
   */
  opens: RateContrast & { seen: Sufficiency; opened: Sufficiency };
  /**
   * Among posts opened (deliberately, not paged onto) with measured dwell,
   * tags whose posts get a long look (see PROFILE_CONFIG.attention) far more
   * or less often than usual. Empty until `measured` and `longLooks` are
   * both enough.
   */
  attention: RateContrast & { measured: Sufficiency; longLooks: Sufficiency; longLookMs: number };
}

export interface TasteProfileSnapshot {
  computedAt: Date;
  durationMs: number;
  data: TasteProfileData;
}

export const TASTE_PROFILE_SCHEDULE = {
  /** Wait after process start, so the profile never competes with boot and the feed warm-up. */
  initialDelayMs: 2 * 60_000,
  /** How often the scheduler checks whether the signals changed. */
  checkIntervalMs: 15 * 60_000,
  /** Recompute at least this often even when favorites/dismissals did not change (views, new posts, new embeddings). */
  maxAgeMs: 6 * 3_600_000,
} as const;

const PROFILE_CONFIG = {
  /** Newest dismissals analyzed. */
  maxDismissals: 2000,
  /** Fewer dismissals than this say too little to name what is avoided (two of four posts is chance). */
  minDismissals: 10,
  exemplarCount: 8,
  /** Clusters whose top-5 tags overlap with Jaccard >= 0.5 are shown as one theme. */
  mergeOverlap: 0.5,
  mergeTopTags: 5,
  clusterTags: { limit: 12, minCount: 2, minLift: 2, prior: 2 } satisfies TagLiftOptions,
  overallTags: { limit: 120, minCount: 2, minLift: 1.5, prior: 5 } satisfies TagLiftOptions,
  avoidedTags: { limit: 24, minCount: 2, minLift: 2, prior: 3 } satisfies TagLiftOptions,
  /** "What you open": cards seen in grids → opened. */
  opens: {
    minSeen: 300,
    minOpened: 30,
    rates: { minTotal: 15, minAbsZ: 2.5, limit: 10 } satisfies RateContrastOptions,
  },
  /** "What holds your attention": opened posts → a long look. */
  attention: {
    /** Average attentive time per deliberate visit (or video watched) that counts as a long look. */
    longLookMs: 10_000,
    minMeasured: 150,
    minLongLooks: 20,
    rates: { minTotal: 12, minAbsZ: 2.5, limit: 10 } satisfies RateContrastOptions,
  },
  /** Per theme: favorites against similar-looking posts seen and not favorited. */
  lookalikes: {
    /** Nearest posts to a theme's centroid considered as its look-alikes... */
    neighbors: 300,
    /**
     * ...of which only those at least as close to the favorites' mean as
     * this quantile of the favorites themselves: inside the theme's region.
     */
    memberQuantile: 0.1,
    /** Themes with fewer favorites than this get no contrast. */
    minFavorites: 5,
    minSeen: 30,
    contrast: { minSupport: 6, minAbsZ: 2.5, limit: 6 } satisfies SetContrastOptions,
  },
  /** Fixed k-means seed: a refresh with unchanged signals reproduces the same clusters. */
  seed: 0x7a57e,
  /** Snapshots retained (newest first), the rest pruned after each refresh. */
  keepSnapshots: 20,
};

interface RefreshState {
  inFlight: Promise<TasteProfileRefresh> | null;
  scheduled: boolean;
}

const globalForTasteProfile = globalThis as unknown as {
  __tasteProfile?: RefreshState;
};

function refreshState(): RefreshState {
  if (!globalForTasteProfile.__tasteProfile) {
    globalForTasteProfile.__tasteProfile = { inFlight: null, scheduled: false };
  }
  return globalForTasteProfile.__tasteProfile;
}

export interface TasteProfileRefresh {
  /** "fresh": the newest snapshot still matched the signals; nothing was computed. */
  status: "computed" | "fresh";
  computedAt: Date;
}

/**
 * Recompute and store the taste profile unless the newest snapshot is still
 * fresh (same signal fingerprint and younger than `maxAgeMs`); `force`
 * recomputes regardless. Concurrent calls share one computation.
 */
export function refreshTasteProfile(options: { force?: boolean } = {}): Promise<TasteProfileRefresh> {
  const state = refreshState();
  if (state.inFlight) return state.inFlight;
  const started = refreshUnsafe(options.force ?? false).finally(() => {
    if (state.inFlight === started) state.inFlight = null;
  });
  state.inFlight = started;
  return started;
}

/** Whether a profile computation is running in this process. */
export function tasteProfileRefreshInFlight(): boolean {
  return refreshState().inFlight !== null;
}

/**
 * Start the background refresh loop once per process: a first check after
 * `initialDelayMs`, then every `checkIntervalMs`. Timers are unref'd so they
 * never keep the process alive.
 */
export function startTasteProfileScheduler(): void {
  const state = refreshState();
  if (state.scheduled) return;
  state.scheduled = true;
  const tick = () => {
    refreshTasteProfile().catch((error: unknown) => {
      tasteLog.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Taste profile: background refresh failed; keeping the previous snapshot"
      );
    });
  };
  const initial = setTimeout(() => {
    tick();
    setInterval(tick, TASTE_PROFILE_SCHEDULE.checkIntervalMs).unref();
  }, TASTE_PROFILE_SCHEDULE.initialDelayMs);
  initial.unref();
}

/** The newest stored profile, or null when none exists or it has an older payload version. */
export async function getLatestTasteProfile(): Promise<TasteProfileSnapshot | null> {
  const row = await prisma.tasteProfile.findFirst({
    orderBy: { id: "desc" },
    select: { computedAt: true, durationMs: true, data: true },
  });
  if (!row || !isProfileData(row.data)) return null;
  return { computedAt: row.computedAt, durationMs: row.durationMs, data: row.data };
}

function isProfileData(value: unknown): value is TasteProfileData {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { version?: unknown }).version === TASTE_PROFILE_VERSION &&
    Array.isArray((value as { clusters?: unknown }).clusters) &&
    Array.isArray((value as { overall?: unknown }).overall) &&
    Array.isArray((value as { avoided?: unknown }).avoided)
  );
}

async function refreshUnsafe(force: boolean): Promise<TasteProfileRefresh> {
  const [previous, embedding] = await Promise.all([
    prisma.tasteProfile.findFirst({
      orderBy: { id: "desc" },
      select: { computedAt: true, signalKey: true, embeddingKey: true, centroids: true },
    }),
    resolveEmbeddingConfig(),
  ]);
  // A failed settings read would silently drop the clusters; keep the
  // previous snapshot instead of overwriting it with a degraded one.
  if (embedding.failed) throw new Error("Embedding settings unavailable");
  const embeddingKey = embedding.config ? embeddingConfigKey(embedding.config) : null;
  const signalKey = await signalFingerprint(embeddingKey);

  if (
    !force &&
    previous &&
    previous.signalKey === signalKey &&
    Date.now() - previous.computedAt.getTime() < TASTE_PROFILE_SCHEDULE.maxAgeMs
  ) {
    return { status: "fresh", computedAt: previous.computedAt };
  }

  const startedAt = performance.now();
  const warmStart =
    embedding.config && previous?.embeddingKey === embeddingKey
      ? unpackCentroids(previous.centroids, embedding.config.dimensions)
      : null;
  const { data, centroids } = await computeTasteProfile(embedding.config, warmStart);
  const durationMs = Math.round(performance.now() - startedAt);

  const created = await prisma.tasteProfile.create({
    data: {
      durationMs,
      signalKey,
      embeddingKey,
      centroids,
      data: data as unknown as Prisma.InputJsonValue,
    },
    select: { computedAt: true },
  });
  const stale = await prisma.tasteProfile.findMany({
    orderBy: { id: "desc" },
    skip: PROFILE_CONFIG.keepSnapshots,
    select: { id: true },
  });
  if (stale.length > 0) {
    await prisma.tasteProfile.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });
  }
  tasteLog.info(
    {
      durationMs,
      members: data.memberCount,
      embedded: data.embeddedCount,
      clusters: data.clusters.length,
    },
    "Taste profile: computed"
  );
  return { status: "computed", computedAt: created.computedAt };
}

/**
 * Cheap summary of what the profile is computed from. Views are left out on
 * purpose: every post open bumps them, and their weak weight rarely changes
 * the clusters; `maxAgeMs` picks their drift up.
 */
async function signalFingerprint(embeddingKey: string | null): Promise<string> {
  const [row] = await prisma.$queryRaw<
    { favorites: bigint; favoritedAt: Date | null; dismissals: bigint; dismissedAt: Date | null }[]
  >`
    SELECT
      (SELECT count(*) FROM "Favorite") AS favorites,
      (SELECT max("favoritedAt") FROM "Favorite") AS "favoritedAt",
      (SELECT count(*) FROM "FeedDismissal") AS dismissals,
      (SELECT max("dismissedAt") FROM "FeedDismissal") AS "dismissedAt"
  `;
  return [
    `v${TASTE_PROFILE_VERSION}`,
    String(row?.favorites ?? 0),
    row?.favoritedAt?.toISOString() ?? "",
    String(row?.dismissals ?? 0),
    row?.dismissedAt?.toISOString() ?? "",
    embeddingKey ?? "no-embeddings",
  ].join("|");
}

/**
 * Compute a profile from the current signals without storing it. `warmStart`
 * seeds the fit with earlier centroids (null fits from scratch). Exported for
 * diagnostics, e.g. checking a profile against a read-only database.
 */
export async function computeTasteProfile(
  embeddingConfig: Awaited<ReturnType<typeof resolveEmbeddingConfig>>["config"],
  warmStart: Float32Array | null
): Promise<{ data: TasteProfileData; centroids: Uint8Array<ArrayBuffer> | null }> {
  const now = new Date();
  const [storedSettings, totalPosts] = await Promise.all([
    getStoredFeedSettings(),
    prisma.post.count(),
  ]);
  const config: FeedConfig = { ...FEED_CONFIG, ...storedSettings };
  // The same signal reads as the feed build (@/lib/feed buildFeedUnsafe).
  const [favorites, views, dismissals] = await Promise.all([
    prisma.favorite.findMany({
      orderBy: { favoritedAt: "desc" },
      select: { postId: true, favoritedAt: true, post: { select: { hash: true } } },
    }),
    prisma.postView.findMany({
      where: { viewCount: { gt: 0 }, post: { favorite: { is: null }, feedDismissal: { is: null } } },
      orderBy: { lastViewedAt: "desc" },
      take: config.viewSeedCount * SIGNAL_COLLAPSE_OVERFETCH,
      select: {
        postId: true,
        viewCount: true,
        lastViewedAt: true,
        post: { select: { hash: true } },
      },
    }),
    prisma.feedDismissal.findMany({
      orderBy: { dismissedAt: "desc" },
      take: PROFILE_CONFIG.maxDismissals,
      select: { postId: true },
    }),
  ]);

  const signalIds = [...favorites.map((row) => row.postId), ...views.map((row) => row.postId)];
  const groupRows =
    signalIds.length > 0
      ? await prisma.postGroup.findMany({
          where: { postId: { in: signalIds } },
          select: { postId: true, groupId: true },
        })
      : [];
  const groupsByPost = new Map<number, number[]>();
  for (const { postId, groupId } of groupRows) {
    const existing = groupsByPost.get(postId);
    if (existing) existing.push(groupId);
    else groupsByPost.set(postId, [groupId]);
  }
  const { members } = selectTasteMembers(
    favorites.map((row) => ({ postId: row.postId, hash: row.post.hash, favoritedAt: row.favoritedAt })),
    views.map((row) => ({
      postId: row.postId,
      hash: row.post.hash,
      viewCount: row.viewCount,
      lastViewedAt: row.lastViewedAt,
    })),
    groupsByPost,
    now,
    config
  );

  const memberIds = members.map((member) => member.postId);
  const dismissalIds = dismissals.map((row) => row.postId);
  const [tagRows, mimeRows, fitted] = await Promise.all([
    loadPostTags([...new Set([...memberIds, ...dismissalIds])]),
    memberIds.length > 0
      ? prisma.post.findMany({ where: { id: { in: memberIds } }, select: { id: true, mimeType: true } })
      : Promise.resolve([]),
    fitMembers(members, embeddingConfig, config, warmStart),
  ]);

  const tags = new Map<number, TagInfo>();
  const tagIdsByPost = new Map<number, number[]>();
  for (const row of tagRows) {
    if (isProvenanceTag(row.name)) continue;
    if (!tags.has(row.tagId)) {
      tags.set(row.tagId, {
        id: row.tagId,
        name: row.name,
        category: row.category,
        postCount: Number(row.postCount),
      });
    }
    const existing = tagIdsByPost.get(row.postId);
    if (existing) existing.push(row.tagId);
    else tagIdsByPost.set(row.postId, [row.tagId]);
  }
  const isVideoByPost = new Map(mimeRows.map((row) => [row.id, row.mimeType.startsWith("video/")]));
  const collection = collectionShare(totalPosts);
  const weightedMembers: WeightedPost[] = members.map((member) => ({
    postId: member.postId,
    weight: member.weight,
  }));

  const groups = fitted
    ? summarizeClusterGroups(
        fitted.model,
        fitted.members,
        fitted.vectors,
        tagIdsByPost,
        tags,
        isVideoByPost,
        collection,
        {
          exemplarCount: PROFILE_CONFIG.exemplarCount,
          tags: PROFILE_CONFIG.clusterTags,
          mergeOverlap: PROFILE_CONFIG.mergeOverlap,
          mergeTopTags: PROFILE_CONFIG.mergeTopTags,
        }
      )
    : [];
  const [clusters, opens, attention] = await Promise.all([
    embeddingConfig && groups.length > 0
      ? addLookalikeContrast(groups, fitted!, embeddingConfig, new Set(favorites.map((row) => row.postId)), new Set(memberIds), tags, tagIdsByPost)
      : Promise.resolve(groups.map((group) => group.summary)),
    computeOpens(),
    computeAttention(),
  ]);
  const overall = liftTags(weightedMembers, tagIdsByPost, tags, collection, PROFILE_CONFIG.overallTags);
  const avoided =
    dismissalIds.length < PROFILE_CONFIG.minDismissals
      ? []
      : liftTags(
          dismissalIds.map((postId) => ({ postId, weight: 1 })),
          tagIdsByPost,
          tags,
          higherShare(tagShares(weightedMembers, tagIdsByPost), collection),
          PROFILE_CONFIG.avoidedTags
        );

  return {
    data: {
      version: TASTE_PROFILE_VERSION,
      memberCount: members.length,
      favoriteCount: members.filter((member) => member.kind === "favorite").length,
      viewCount: members.filter((member) => member.kind === "view").length,
      embeddedCount: fitted?.members.length ?? 0,
      dismissalCount: dismissalIds.length,
      clusters,
      overall,
      avoided,
      opens,
      attention,
    },
    centroids: fitted ? packCentroids(fitted.model) : null,
  };
}

type TagRateRow = { tagId: number; name: string; category: TagInfo["category"]; postCount: number; total: bigint; hits: bigint };

function toRateRows(rows: TagRateRow[]) {
  return rows.map((row) => ({
    tag: { id: row.tagId, name: row.name, category: row.category, postCount: Number(row.postCount) },
    total: Number(row.total),
    hits: Number(row.hits),
  }));
}

/**
 * "What you open". Population: posts whose card was seen in a grid. Hit:
 * opened deliberately at any time (viewCount > 0). Aggregated in SQL, so
 * the tag rows of thousands of seen cards never load into memory.
 */
async function computeOpens(): Promise<TasteProfileData["opens"]> {
  const config = PROFILE_CONFIG.opens;
  const [totals] = await prisma.$queryRaw<{ total: bigint; hits: bigint }[]>`
    WITH seen AS (SELECT DISTINCT "postId" FROM "PostImpression")
    SELECT count(*) AS total, count(*) FILTER (WHERE v."viewCount" > 0) AS hits
    FROM seen LEFT JOIN "PostView" v ON v."postId" = seen."postId"
  `;
  const seen = sufficiency(Number(totals?.total ?? 0), config.minSeen);
  const opened = sufficiency(Number(totals?.hits ?? 0), config.minOpened);
  if (!seen.enough || !opened.enough) {
    return { seen, opened, baseRate: seen.have > 0 ? opened.have / seen.have : 0, higher: [], lower: [] };
  }
  const rows = await prisma.$queryRaw<TagRateRow[]>`
    WITH seen AS (SELECT DISTINCT "postId" FROM "PostImpression"),
    population AS (
      SELECT seen."postId", COALESCE(v."viewCount", 0) > 0 AS hit
      FROM seen LEFT JOIN "PostView" v ON v."postId" = seen."postId"
    )
    SELECT t.id AS "tagId", t.name, t.category, t."postCount",
           count(*) AS total, count(*) FILTER (WHERE population.hit) AS hits
    FROM population
    JOIN "PostTag" pt ON pt."postId" = population."postId"
    JOIN "Tag" t ON t.id = pt."tagId"
    GROUP BY t.id
    HAVING count(*) >= ${config.rates.minTotal}
  `;
  return {
    seen,
    opened,
    ...contrastRates(toRateRows(rows), { total: seen.have, hits: opened.have }, config.rates),
  };
}

/**
 * "What holds your attention". Population: posts opened deliberately with
 * at least one measured deliberate visit (paged visits are left out: paging
 * past a page is not a choice to leave). Hit: average attentive time per
 * such visit, or video watched, of at least longLookMs.
 */
async function computeAttention(): Promise<TasteProfileData["attention"]> {
  const config = PROFILE_CONFIG.attention;
  const [totals] = await prisma.$queryRaw<{ total: bigint; hits: bigint }[]>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE
             ("dwellMs" - "pagedDwellMs")::float / ("dwellVisits" - "pagedDwellVisits") >= ${config.longLookMs}
             OR "videoWatchedMs" >= ${config.longLookMs}) AS hits
    FROM "PostView"
    WHERE "viewCount" > 0 AND "dwellVisits" > "pagedDwellVisits"
  `;
  const measured = sufficiency(Number(totals?.total ?? 0), config.minMeasured);
  const longLooks = sufficiency(Number(totals?.hits ?? 0), config.minLongLooks);
  const base = { measured, longLooks, longLookMs: config.longLookMs };
  if (!measured.enough || !longLooks.enough) {
    return { ...base, baseRate: measured.have > 0 ? longLooks.have / measured.have : 0, higher: [], lower: [] };
  }
  const rows = await prisma.$queryRaw<TagRateRow[]>`
    WITH population AS (
      SELECT "postId",
             (("dwellMs" - "pagedDwellMs")::float / ("dwellVisits" - "pagedDwellVisits") >= ${config.longLookMs}
               OR "videoWatchedMs" >= ${config.longLookMs}) AS hit
      FROM "PostView"
      WHERE "viewCount" > 0 AND "dwellVisits" > "pagedDwellVisits"
    )
    SELECT t.id AS "tagId", t.name, t.category, t."postCount",
           count(*) AS total, count(*) FILTER (WHERE population.hit) AS hits
    FROM population
    JOIN "PostTag" pt ON pt."postId" = population."postId"
    JOIN "Tag" t ON t.id = pt."tagId"
    GROUP BY t.id
    HAVING count(*) >= ${config.rates.minTotal}
  `;
  return {
    ...base,
    ...contrastRates(toRateRows(rows), { total: measured.have, hits: longLooks.have }, config.rates),
  };
}

/**
 * For each theme with enough favorites: its favorites against the posts
 * nearest its centroid that were seen (card impression, open, or paged
 * onto) and are neither favorites nor taste members. Look-alikes the user
 * never saw say nothing about choice, so they are left out; a theme with
 * too few seen look-alikes gets an empty contrast and its progress.
 */
async function addLookalikeContrast(
  groups: ReturnType<typeof summarizeClusterGroups>,
  fitted: { members: TasteMember[]; vectors: Float32Array },
  embeddingConfig: NonNullable<Awaited<ReturnType<typeof resolveEmbeddingConfig>>["config"]>,
  favoriteIds: ReadonlySet<number>,
  memberIds: ReadonlySet<number>,
  tags: Map<number, TagInfo>,
  tagIdsByPost: Map<number, number[]>
): Promise<TasteProfileCluster[]> {
  const config = PROFILE_CONFIG.lookalikes;
  const eligible = groups.map((group) => group.cluster.favoritePostIds.length >= config.minFavorites);
  const rowByPost = new Map(fitted.members.map((member, row) => [member.postId, row]));
  // The region is where the theme's favorites lie (its weak view members can
  // sit far off, a post opened once): around their mean, no farther out than
  // the favorites themselves (see favoriteRegion for why leave-one-out).
  const regions = groups.map((group, index) =>
    eligible[index]
      ? favoriteRegion(group.cluster.favoritePostIds, rowByPost, fitted.vectors, embeddingConfig.dimensions, config.memberQuantile)
      : null
  );
  const neighborhoods = await Promise.all(
    regions.map(async (region) => {
      if (!region) return [];
      const neighbors = await findNearestByVector({
        vector: region.direction,
        config: embeddingConfig,
        limit: config.neighbors,
      });
      return neighbors.filter((neighbor) => neighbor.score >= region.floor);
    })
  );
  const candidateIds = [
    ...new Set(
      neighborhoods.flatMap((neighbors) =>
        neighbors.map((neighbor) => neighbor.postId).filter((id) => !favoriteIds.has(id) && !memberIds.has(id))
      )
    ),
  ];
  const seenRows =
    candidateIds.length > 0
      ? await prisma.$queryRaw<{ postId: number }[]>`
          SELECT "postId" FROM "PostImpression" WHERE "postId" = ANY(${candidateIds}::int[])
          UNION
          SELECT "postId" FROM "PostView" WHERE "postId" = ANY(${candidateIds}::int[])
        `
      : [];
  const seen = new Set(seenRows.map((row) => Number(row.postId)));
  const lookalikeIds = candidateIds.filter((id) => seen.has(id));
  const missingTags = lookalikeIds.filter((id) => !tagIdsByPost.has(id));
  for (const row of await loadPostTags(missingTags)) {
    if (isProvenanceTag(row.name)) continue;
    if (!tags.has(row.tagId)) {
      tags.set(row.tagId, { id: row.tagId, name: row.name, category: row.category, postCount: Number(row.postCount) });
    }
    const existing = tagIdsByPost.get(row.postId);
    if (existing) existing.push(row.tagId);
    else tagIdsByPost.set(row.postId, [row.tagId]);
  }

  return groups.map((group, index) => {
    if (!eligible[index] || !regions[index]) return group.summary;
    const lookalikes = neighborhoods[index]
      .map((neighbor) => neighbor.postId)
      .filter((id) => seen.has(id) && !favoriteIds.has(id) && !memberIds.has(id));
    const enough = sufficiency(lookalikes.length, config.minSeen);
    return {
      ...group.summary,
      contrast: enough.enough
        ? { seen: enough, ...contrastSets(group.cluster.favoritePostIds, lookalikes, tagIdsByPost, tags, config.contrast) }
        : { seen: enough, more: [], less: [] },
    };
  });
}

async function fitMembers(
  members: TasteMember[],
  embeddingConfig: Awaited<ReturnType<typeof resolveEmbeddingConfig>>["config"],
  config: FeedConfig,
  warmStart: Float32Array | null
): Promise<{ model: TasteModel; members: TasteMember[]; vectors: Float32Array } | null> {
  if (!embeddingConfig || members.length === 0) return null;
  const rows = await getEmbeddingVectorsForPosts({
    postIds: members.map((member) => member.postId),
    config: embeddingConfig,
  });
  const vectorByPost = new Map(rows.map((row) => [row.postId, row.vector]));
  const embedded = members.filter((member) => vectorByPost.has(member.postId));
  if (embedded.length === 0) return null;
  const dimensions = embeddingConfig.dimensions;
  const vectors = new Float32Array(embedded.length * dimensions);
  embedded.forEach((member, row) => vectors.set(vectorByPost.get(member.postId)!, row * dimensions));
  normalizeRows(vectors, dimensions);
  const model = fitTasteModel(
    embedded,
    vectors,
    dimensions,
    {
      clusterCount: config.clusterCount,
      minClusterSize: config.minClusterSize,
      maxIterations: config.clusterIterations,
    },
    PROFILE_CONFIG.seed,
    warmStart
  );
  return model.clusters.length > 0 ? { model, members: embedded, vectors } : null;
}

async function loadPostTags(postIds: number[]) {
  if (postIds.length === 0) return [];
  return prisma.$queryRaw<
    { postId: number; tagId: number; name: string; category: TagInfo["category"]; postCount: number }[]
  >`
    SELECT pt."postId", t.id AS "tagId", t.name, t.category, t."postCount"
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = ANY(${postIds}::int[])
  `;
}
