/**
 * "For You" feed engine.
 *
 * Explicit favorites and weak view signals are collapsed by post group, then
 * embedded and clustered into stable taste regions. Each cluster centroid
 * retrieves its own ANN neighborhood; candidates must clear the calibrated
 * centroid floor and, for favorite-backed clusters, be close to a real
 * favorite. A dismissal-radius filter removes visual near-neighbors of posts
 * marked not interested. Per-cluster rankings receive freshness and viewed
 * penalties before page quotas proportional to cluster mass are interleaved.
 * Group and perceptual duplicate removal happen before the final feed cap.
 * When embeddings are disabled or no signal is embedded, a small tag-only
 * fallback uses the newest collapsed favorites.
 *
 * `FeedConfig.retrieval` selects where candidates come from. "centroid" is
 * the path described above. "favorites" keeps the clusters for page quotas
 * but retrieves each taste member's own nearest neighbors, because the posts
 * nearest an average of many favorites are generic and leave most individual
 * favorites' closest matches unretrieved.
 *
 * Three options apply to either mode after ranking, all off by default.
 * `diversityLambda` < 1 reorders each cluster's candidates so a near-twin of
 * an earlier pick no longer follows it (MMR). `exploreShare` > 0 gives up to
 * that share of every page to exploration: unseen posts that are unlike
 * every taste member and that the retrieval above did not return.
 * `quotaExponent` < 1 flattens page quotas so the heaviest cluster does not
 * crowd out the rest.
 */

import type { RecommendedPost } from "@/lib/recommendations";
import {
  findNearestByVector,
  findRelatedPostsByEmbeddingForPosts,
  getEmbeddingPrefixesForPosts,
  getEmbeddingVectorsForPosts,
  sampleUnseenEmbeddedPostIds,
  getMaxSimilarityToReferences,
} from "@/lib/embeddings/store";
import { prisma } from "@/lib/db";
import { FEED_SETTING_DEFAULTS, getStoredFeedSettings } from "@/lib/feed-settings";
import { feedLog } from "@/lib/logger";
import { postCardSelect } from "@/lib/post-select";
import { getTagNeighborhoodsForSeeds } from "@/lib/recommendations";
import {
  calibrateEmbeddingScore,
  getEmbeddingBaseline,
} from "@/lib/embeddings/calibration";
import {
  getEmbeddingOpenRouterSettings,
  isEmbeddingProviderConfigured,
  toEmbeddingConfig,
  type EmbeddingConfig,
} from "@/lib/embeddings/settings";
import {
  allocateAcrossClusters,
  diversifyRanked,
  fitTasteModel,
  normalizeRows,
  type TasteMember,
  type TasteModel,
} from "@/lib/taste";

export type FeedRetrieval = "centroid" | "favorites";

export interface FeedConfig {
  /**
   * Candidate source. "centroid": fixed-LIMIT ANN around each cluster
   * centroid, then the centroid floor and member gate. "favorites": every
   * taste member's own nearest neighbors, gated by {@link memberGate} and
   * ranked by {@link rankMemberNeighbors}; clusters still set page quotas.
   * Set at runtime in the admin panel (see @/lib/feed-settings).
   */
  retrieval: FeedRetrieval;
  /** Nearest eligible neighbors used per taste member in "favorites" retrieval. */
  neighborsPerMember: number;
  /**
   * Nearest neighbors fetched (and cached) per taste member. The lists are
   * fetched without regard to favorites and dismissals so they survive those
   * writes, which leaves the excess over {@link neighborsPerMember} as
   * headroom for neighbors that turn out to be excluded: in a dense theme a
   * favorite's nearest posts are largely other favorites and their set
   * siblings (measured on prod: a third of the nearest 20 on average, all 20
   * for some). The store caps this at 50.
   */
  neighborWindow: number;
  /** Exponent on a member's recency weight when scoring its neighbors: 0 ignores recency, 1 is linear. */
  memberWeightExponent: number;
  /**
   * Multiplier per step down a member's own neighbor list. Below 1, every
   * member's best match outranks another member's distant ones, so a cluster's
   * page slots spread across its favorites instead of a few recent ones.
   */
  neighborRankDecay: number;
  /** Multiplier on each further member that retrieved the same candidate (0 = best member only). */
  convergenceDecay: number;
  /**
   * Variety pass (MMR) over each cluster's ranked candidates, in either
   * retrieval mode: 1 keeps pure relevance order (off); lower values push a
   * near-twin of an earlier pick further down its cluster's list. Costs one
   * prefix read per 2,000 surviving candidates. Set at runtime in the admin
   * panel (see @/lib/feed-settings).
   */
  diversityLambda: number;
  /** Candidates per cluster ordered by the variety pass; the rest keep relevance order. */
  diversityDepth: number;
  /** Leading embedding dimensions used to compare candidates with each other. */
  diversityDimensions: number;
  /**
   * Largest share of a page given to exploration (see {@link selectExploration};
   * less when the taste model has too few candidates to fill the rest):
   * posts never favorited, dismissed, viewed or swiped whose similarity to
   * every taste member stays below {@link exploreMaxSimilarity}, spread over
   * different areas of the library. They carry `explore: true`. The sample is
   * redrawn every seed bucket. 0 disables it. Set at runtime in the admin
   * panel (see @/lib/feed-settings).
   */
  exploreShare: number;
  /** Unseen posts sampled per build as exploration candidates (one sequential pass over the embedding rows). */
  exploreSampleSize: number;
  /**
   * Calibrated similarity to the nearest taste member an exploration post
   * must stay under. On prod the centroid feed's posts sit at 0.40-0.73
   * (10th-90th percentile) and 73% of unseen posts are below 0.35.
   */
  exploreMaxSimilarity: number;
  /**
   * Exponent on cluster mass when dividing a page: 1 is proportional, 0.5
   * gives a cluster with four times the mass twice the slots instead of
   * four times, 0 is equal shares. Set at runtime in the admin panel (see
   * @/lib/feed-settings).
   */
  quotaExponent: number;
  /** Number of spherical taste clusters fitted to embedded signals. */
  clusterCount: number;
  /** Clusters smaller than this are merged into their nearest survivor. */
  minClusterSize: number;
  /** Maximum spherical k-means assignment/update passes. */
  clusterIterations: number;
  /** Fixed-LIMIT ANN neighbors fetched per cluster centroid. */
  neighborsPerCluster: number;
  /** Minimum share reserved for each non-empty cluster on every page. */
  floorShare: number;
  /** Slots allocated together before moving to the next page. */
  pageSize: number;
  /** Number of pages assembled into the cached feed. */
  pageCount: number;
  /** Minimum calibrated centroid similarity retained after ANN retrieval. */
  minEmbeddingScore: number;
  /** Minimum calibrated similarity (0 = random-pair baseline, 1 = identical) to a real favorite. */
  memberGate: number;
  /** Calibrated similarity (0 = random-pair baseline, 1 = identical) at which dismissals remove candidates. */
  dismissalRadius: number;
  /** Favorite weight halves every this many days. */
  recencyHalfLifeDays: number;
  /** Maximum number of recent views admitted as weak taste members. */
  viewSeedCount: number;
  /**
   * Maximum newest group-collapsed favorites and views modeled. Successful
   * builds prune the vector cache to these members, bounding it to
   * maxTasteMembers × dimensions × 4 bytes (~25 MB at 2000 × 3072).
   */
  maxTasteMembers: number;
  /** View-member weight halves every this many days. */
  viewRecencyHalfLifeDays: number;
  /** Maximum weight of a fresh, repeatedly viewed member. */
  viewWeightCap: number;
  /** View count at which the logarithmic count factor saturates. */
  viewCountSaturation: number;
  /** Residual multiplier for a candidate viewed just now. */
  viewedCandidatePenaltyFloor: number;
  /** Maximum fractional score lift for a just-imported candidate. */
  freshnessBoost: number;
  /** Freshness boost halves every this many days. */
  freshnessHalfLifeDays: number;
  /** Ranked feed length cap. */
  maxFeedSize: number;
}

export const FEED_CONFIG: FeedConfig = {
  retrieval: FEED_SETTING_DEFAULTS.retrieval,
  neighborsPerMember: 20,
  neighborWindow: 50,
  memberWeightExponent: 0.5,
  neighborRankDecay: 0.85,
  convergenceDecay: 0.5,
  diversityLambda: FEED_SETTING_DEFAULTS.diversityLambda,
  diversityDepth: 96,
  diversityDimensions: 256,
  exploreShare: FEED_SETTING_DEFAULTS.exploreShare,
  exploreSampleSize: 400,
  exploreMaxSimilarity: 0.35,
  quotaExponent: FEED_SETTING_DEFAULTS.quotaExponent,
  clusterCount: 16,
  minClusterSize: 3,
  clusterIterations: 30,
  neighborsPerCluster: 200,
  floorShare: 0.02,
  pageSize: 48,
  pageCount: 11,
  minEmbeddingScore: 0.25,
  memberGate: 0.25,
  dismissalRadius: 0.6,
  recencyHalfLifeDays: 90,
  viewSeedCount: 25,
  maxTasteMembers: 2000,
  viewRecencyHalfLifeDays: 30,
  viewWeightCap: 0.35,
  viewCountSaturation: 8,
  viewedCandidatePenaltyFloor: 0.3,
  freshnessBoost: 0.15,
  freshnessHalfLifeDays: 7,
  maxFeedSize: 528,
};

export interface FavoriteSeedInput {
  postId: number;
  hash: string;
  favoritedAt: Date;
}

export interface ViewSeedInput {
  postId: number;
  hash: string;
  viewCount: number;
  lastViewedAt: Date;
}

export interface FeedSeed {
  postId: number;
  hash: string;
  weight: number;
}

export interface FeedPost {
  id: number;
  hash: string;
  width: number | null;
  height: number | null;
  blurhash: string | null;
  mimeType: string;
  score: number;
  /** Present on exploration posts: unseen and unlike every taste member. */
  explore?: true;
}

export interface SeedContribution {
  seed: FeedSeed;
  idf: RecommendedPost[];
}

const DAY_MS = 86_400_000;
/** Views fetched per view seed, so group collapse still leaves enough. */
export const SIGNAL_COLLAPSE_OVERFETCH = 4;
const FALLBACK_FAVORITE_COUNT = 90;
const FALLBACK_NEIGHBOR_COUNT = 20;
const SEED_SAMPLE_BUCKET_MS = 3_600_000;
/**
 * Members whose neighbor lists are fetched per store call in "favorites"
 * retrieval. The store runs every 16-seed chunk of a call in parallel, so 64
 * keeps a cold fill at four concurrent ANN statements instead of one per
 * chunk of the whole member set (measured on prod: 19 ms per member at two
 * concurrent statements, about 21 s for 1,110 members).
 */
const MEMBER_NEIGHBOR_BATCH = 64;
/**
 * The variety pass reorders `diversityDepth` posts per cluster, choosing them
 * from this many times as many of the cluster's most relevant candidates.
 * Bounding the pool bounds the prefix read and the synchronous comparison
 * work by clusters, not by candidates: favorites retrieval can rank over
 * 20,000 candidates, and comparing all of them measured ~0.6 s of blocked
 * event loop for an order that only matters near the top.
 */
const DIVERSITY_POOL_FACTOR = 3;
/**
 * A cluster's ranked candidates are cut to this many times the feed length
 * before any per-candidate statement (dismissal radius, post rows, groups,
 * views). One cluster can fill at most the whole feed; the factor leaves
 * room for candidates later removed as group siblings, perceptual
 * duplicates or dismissal look-alikes.
 */
const CLUSTER_CANDIDATE_FACTOR = 2;
/**
 * Newest dismissals whose look-alikes are removed from the feed. Every
 * dismissed post stays excluded itself; this bounds the candidates x
 * dismissals similarity work, as the taste profile's own cap does.
 */
const MAX_DISMISSAL_REFERENCES = 2000;

/** Deterministic 32-bit PRNG retained for taste-model reproducibility helpers. */
export function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exponential recency decay: 1 at age 0, 0.5 after one half-life. */
export function seedWeight(signalAt: Date, now: Date, halfLifeDays: number): number {
  const ageDays = Math.max(0, (now.getTime() - signalAt.getTime()) / DAY_MS);
  return Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
}

/**
 * Keep the first signal for each group. Callers pass newest-first lists and
 * may share `seenGroups` so favorites claim groups before weaker views.
 */
export function collapseSignalsByGroup<T extends { postId: number }>(
  signals: readonly T[],
  groupIdsByPostId: ReadonlyMap<number, number[]>,
  seenGroups: Set<number> = new Set()
): T[] {
  const kept: T[] = [];
  for (const signal of signals) {
    const groupIds = groupIdsByPostId.get(signal.postId);
    if (!groupIds || groupIds.length === 0) {
      kept.push(signal);
      continue;
    }
    if (groupIds.some((id) => seenGroups.has(id))) continue;
    for (const id of groupIds) seenGroups.add(id);
    kept.push(signal);
  }
  return kept;
}

/** Convert recent views to bounded weak taste members. */
export function selectViewSeeds(
  views: ViewSeedInput[],
  now: Date,
  config: FeedConfig = FEED_CONFIG
): FeedSeed[] {
  if (config.viewSeedCount <= 0 || config.viewWeightCap <= 0) return [];
  const saturationLog = Math.log(1 + Math.max(0, config.viewCountSaturation));
  return views.slice(0, config.viewSeedCount).map((view) => {
    const recency = seedWeight(view.lastViewedAt, now, config.viewRecencyHalfLifeDays);
    const countFactor =
      saturationLog > 0
        ? Math.min(1, Math.log(1 + Math.max(0, view.viewCount)) / saturationLog)
        : 1;
    return {
      postId: view.postId,
      hash: view.hash,
      weight: config.viewWeightCap * recency * countFactor,
    };
  });
}

/**
 * Merge tag candidates for the no-embeddings fallback only. Evidence adds
 * linearly as `seed.weight * cosine`; there is no embedding channel or
 * convergence discount in this deliberately small emergency path.
 */
export function mergeSeedCandidates(
  contributions: readonly SeedContribution[],
  excludedPostIds: ReadonlySet<number>
): FeedPost[] {
  const byId = new Map<number, FeedPost>();
  for (const { seed, idf } of contributions) {
    for (const recommendation of idf) {
      if (excludedPostIds.has(recommendation.id)) continue;
      const contribution = seed.weight * Math.max(0, Math.min(1, recommendation.score));
      if (contribution <= 0) continue;
      const existing = byId.get(recommendation.id);
      if (existing) {
        existing.score += contribution;
      } else {
        byId.set(recommendation.id, {
          id: recommendation.id,
          hash: recommendation.hash,
          width: recommendation.width,
          height: recommendation.height,
          blurhash: recommendation.blurhash,
          mimeType: recommendation.mimeType,
          score: contribution,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || a.id - b.id);
}

export interface MemberNeighborhood {
  /** Recency weight of the taste member these neighbors were retrieved for. */
  weight: number;
  /** Eligible neighbors, nearest first, with calibrated similarity in [0, 1]. */
  neighbors: readonly { id: number; score: number }[];
}

/**
 * Rank one cluster's candidates in "favorites" retrieval.
 *
 * A member contributes `weight^memberWeightExponent * similarity *
 * neighborRankDecay^rank` for the neighbor at `rank` in its own list. A
 * candidate retrieved by several members takes its strongest contribution in
 * full and each further one discounted by another factor of
 * `convergenceDecay`, so agreement lifts a candidate without letting a dense
 * knot of favorites drown everything else.
 */
export function rankMemberNeighbors(
  neighborhoods: readonly MemberNeighborhood[],
  config: Pick<
    FeedConfig,
    "memberWeightExponent" | "neighborRankDecay" | "convergenceDecay"
  > = FEED_CONFIG
): { id: number; score: number }[] {
  const contributionsById = new Map<number, number[]>();
  for (const { weight, neighbors } of neighborhoods) {
    const strength = Math.pow(Math.max(0, weight), config.memberWeightExponent);
    let rankFactor = 1;
    for (const neighbor of neighbors) {
      const contribution =
        strength * Math.max(0, Math.min(1, neighbor.score)) * rankFactor;
      rankFactor *= config.neighborRankDecay;
      if (!(contribution > 0)) continue;
      const existing = contributionsById.get(neighbor.id);
      if (existing) existing.push(contribution);
      else contributionsById.set(neighbor.id, [contribution]);
    }
  }
  const ranked: { id: number; score: number }[] = [];
  for (const [id, contributions] of contributionsById) {
    contributions.sort((a, b) => b - a);
    let score = 0;
    let discount = 1;
    for (const contribution of contributions) {
      score += contribution * discount;
      discount *= config.convergenceDecay;
    }
    ranked.push({ id, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Key of the exploration candidates next to the taste clusters'; real cluster indices are >= 0. */
const EXPLORE_CLUSTER = -1;

/**
 * Choose exploration posts from a sample of unseen posts.
 *
 * A candidate qualifies when it is unlike EVERY taste member: its highest
 * similarity to any of them (mapped by `similarity` onto the scale of
 * `maxSimilarity`) stays below `maxSimilarity`. That is the part of the
 * library the taste model cannot reach by construction, since every other
 * candidate has to sit near a favorite. Qualifying posts are then ordered
 * farthest-first starting from the first one, each as unlike the earlier
 * picks as possible (ties keep sample order), so a handful of exploration
 * slots covers several different areas instead of one.
 *
 * `prefixById` and the rows of `memberPrefixes` are unit vectors over the
 * same leading dimensions. Scores only encode the order (1 for the first
 * pick, falling towards 0). A candidate without a prefix is dropped.
 */
export function selectExploration(
  candidateIds: readonly number[],
  prefixById: ReadonlyMap<number, Float32Array>,
  memberPrefixes: Float32Array,
  prefixDimensions: number,
  options: { maxSimilarity: number; similarity?: (cosine: number) => number }
): { id: number; score: number }[] {
  const similarity = options.similarity ?? ((cosine: number) => cosine);
  const memberCount =
    prefixDimensions > 0 ? Math.floor(memberPrefixes.length / prefixDimensions) : 0;
  const qualifying: { id: number }[] = [];
  for (const id of candidateIds) {
    const prefix = prefixById.get(id);
    if (!prefix || prefix.length !== prefixDimensions) continue;
    let nearest = -Infinity;
    for (let member = 0; member < memberCount; member++) {
      const offset = member * prefixDimensions;
      let cosine = 0;
      for (let dimension = 0; dimension < prefixDimensions; dimension++) {
        cosine += prefix[dimension] * memberPrefixes[offset + dimension];
      }
      if (cosine > nearest) nearest = cosine;
    }
    if (memberCount > 0 && similarity(nearest) >= options.maxSimilarity) continue;
    qualifying.push({ id });
  }
  // Farthest-first traversal on the RAW cosine: each pick is the candidate
  // whose nearest earlier pick is farthest away. The mapped similarity is
  // flat below the model's random-pair baseline, where nearly every pair of
  // exploration candidates sits, so it cannot tell far apart from unrelated.
  const vectors = qualifying.map((candidate) => prefixById.get(candidate.id) as Float32Array);
  const nearestPicked = new Float64Array(qualifying.length).fill(-Infinity);
  const taken = new Uint8Array(qualifying.length);
  const spread: number[] = [];
  for (let step = 0; step < qualifying.length; step++) {
    let best = -1;
    for (let index = 0; index < qualifying.length; index++) {
      if (taken[index] === 0 && (best === -1 || nearestPicked[index] < nearestPicked[best])) {
        best = index;
      }
    }
    taken[best] = 1;
    spread.push(qualifying[best].id);
    const picked = vectors[best];
    for (let index = 0; index < qualifying.length; index++) {
      if (taken[index] !== 0) continue;
      const vector = vectors[index];
      let cosine = 0;
      for (let dimension = 0; dimension < prefixDimensions; dimension++) {
        cosine += vector[dimension] * picked[dimension];
      }
      if (cosine > nearestPicked[index]) nearestPicked[index] = cosine;
    }
  }
  return spread.map((id, rank) => ({ id, score: 1 - rank / spread.length }));
}

/**
 * Place each page's exploration posts at even intervals among its other
 * posts, so a page (or a swipe deck walking the ranking) meets one every
 * `pageSize / count` posts instead of in a block. Which posts are on which
 * page, and the order within each kind, are unchanged.
 */
export function spaceExploration<T extends { explore?: true }>(
  items: readonly T[],
  pageSize: number
): T[] {
  const size = Math.floor(pageSize);
  if (size <= 0) return [...items];
  const result: T[] = [];
  for (let start = 0; start < items.length; start += size) {
    const page = items.slice(start, start + size);
    const explore = page.filter((item) => item.explore);
    const others = page.filter((item) => !item.explore);
    if (explore.length === 0 || others.length === 0) {
      result.push(...page);
      continue;
    }
    const slots = new Set(
      explore.map((_, index) => Math.floor(((index + 0.5) * page.length) / explore.length))
    );
    let nextExplore = 0;
    let nextOther = 0;
    for (let slot = 0; slot < page.length; slot++) {
      const takeExplore =
        nextOther >= others.length || (slots.has(slot) && nextExplore < explore.length);
      result.push(takeExplore ? explore[nextExplore++] : others[nextOther++]);
    }
  }
  return result;
}

/**
 * Build pages from the allocated taste ranking and the exploration list.
 *
 * Every page has `pageSize` slots. It takes up to `explorePerPage`
 * exploration posts and fills ALL remaining slots with the next taste posts,
 * so a slot exploration cannot use (too few exploration posts survive) goes
 * to taste instead of shortening the feed. When the taste posts left cannot
 * fill their part of a page, exploration shrinks with them (to its share of
 * the taste posts on that page), and once taste is exhausted the feed ends:
 * exploration never takes over a page. Exploration posts that share a group
 * or a dedupe key with a taste post in the result, or with an earlier
 * exploration post, are skipped; a taste post past the last page blocks
 * nothing. Within a page they are spaced evenly ({@link spaceExploration}).
 */
export function interleaveExploration<T extends { id: number; explore?: true }>(
  taste: readonly T[],
  explore: readonly T[],
  options: {
    pageSize: number;
    explorePerPage: number;
    exploreShare: number;
    /** Stop after this many pages (default: until taste runs out). */
    pageCount?: number;
    groupIdsByPostId?: ReadonlyMap<number, number[]>;
    dedupeKeyByPostId?: ReadonlyMap<number, string>;
  }
): T[] {
  const pageSize = Math.floor(options.pageSize);
  const explorePerPage = Math.min(pageSize, Math.floor(options.explorePerPage));
  const share = Math.min(0.5, Math.max(0, options.exploreShare));
  if (pageSize <= 0 || explorePerPage <= 0 || share <= 0 || explore.length === 0) {
    return [...taste];
  }
  const pageLimit = options.pageCount === undefined ? Infinity : Math.floor(options.pageCount);

  /** Lay out the pages with the first `tasteClaimed` taste posts claiming their groups and keys. */
  const layOut = (tasteClaimed: number): { result: T[]; tasteUsed: number } => {
    const takenIds = new Set<number>();
    const takenGroups = new Set<number>();
    const takenKeys = new Set<string>();
    const claim = (item: T): boolean => {
      const groupIds = options.groupIdsByPostId?.get(item.id) ?? [];
      const key = options.dedupeKeyByPostId?.get(item.id);
      if (
        takenIds.has(item.id) ||
        groupIds.some((groupId) => takenGroups.has(groupId)) ||
        (key !== undefined && takenKeys.has(key))
      ) {
        return false;
      }
      takenIds.add(item.id);
      for (const groupId of groupIds) takenGroups.add(groupId);
      if (key !== undefined) takenKeys.add(key);
      return true;
    };
    // Taste posts are already deduplicated among themselves; they claim first.
    for (let index = 0; index < tasteClaimed; index++) claim(taste[index]);

    const result: T[] = [];
    let tasteCursor = 0;
    let exploreCursor = 0;
    for (let page = 0; page < pageLimit && tasteCursor < taste.length; page++) {
      const tasteLeft = taste.length - tasteCursor;
      // A full page of taste earns the full exploration allowance; a part-filled
      // one earns its share of the taste posts it has.
      const allowed =
        tasteLeft >= pageSize - explorePerPage
          ? explorePerPage
          : Math.min(explorePerPage, Math.round((tasteLeft * share) / (1 - share)));
      const picked: T[] = [];
      while (picked.length < allowed && exploreCursor < explore.length) {
        const candidate = explore[exploreCursor++];
        if (claim(candidate)) picked.push(candidate);
      }
      const tasteCount = Math.min(tasteLeft, pageSize - picked.length);
      const pageTaste = taste.slice(tasteCursor, tasteCursor + tasteCount);
      tasteCursor += tasteCount;
      result.push(...spaceExploration([...pageTaste, ...picked], pageTaste.length + picked.length));
    }
    return { result, tasteUsed: tasteCursor };
  };

  // Only the taste posts that end up in the result may block an exploration
  // post, and how many that is depends on how much exploration gets in.
  // Start from the most taste the pages could hold and shrink the claiming
  // prefix to what was used, as long as that keeps every used taste post
  // inside the prefix. Usually it does: fewer claims admit more exploration.
  // But an exploration post that a dropped claim lets in can itself block
  // later exploration posts, so a pass may use MORE taste than it claimed,
  // and its result could then hold an unclaimed taste post next to its
  // duplicate. The previous pass, whose taste posts all claimed, is kept.
  let tasteClaimed =
    pageLimit === Infinity ? taste.length : Math.min(taste.length, pageLimit * pageSize);
  let laidOut = layOut(tasteClaimed);
  while (laidOut.tasteUsed < tasteClaimed) {
    tasteClaimed = laidOut.tasteUsed;
    const next = layOut(tasteClaimed);
    if (next.tasteUsed > tasteClaimed) break;
    laidOut = next;
  }
  return laidOut.result;
}

/** Give newly-imported candidates a small, time-decayed first-look window. */
export function applyFreshnessBoost(
  posts: FeedPost[],
  importedAtByPostId: ReadonlyMap<number, Date>,
  now: Date,
  config: FeedConfig = FEED_CONFIG
): FeedPost[] {
  if (config.freshnessBoost <= 0 || importedAtByPostId.size === 0) return posts;
  return posts
    .map((post) => {
      const importedAt = importedAtByPostId.get(post.id);
      if (!importedAt) return post;
      const ageDays = Math.max(0, (now.getTime() - importedAt.getTime()) / DAY_MS);
      const recency = Math.exp(
        (-Math.LN2 * ageDays) / config.freshnessHalfLifeDays
      );
      return { ...post, score: post.score * (1 + config.freshnessBoost * recency) };
    })
    .sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Downweight candidates the user has already opened, then restore rank order. */
export function applyViewedPenalty(
  posts: FeedPost[],
  lastViewedByPostId: ReadonlyMap<number, Date>,
  now: Date,
  config: FeedConfig = FEED_CONFIG
): FeedPost[] {
  const floor = config.viewedCandidatePenaltyFloor;
  if (floor >= 1 || lastViewedByPostId.size === 0) return posts;
  return posts
    .map((post) => {
      const lastViewedAt = lastViewedByPostId.get(post.id);
      if (!lastViewedAt) return post;
      const recency = seedWeight(lastViewedAt, now, config.viewRecencyHalfLifeDays);
      const factor = 1 - (1 - Math.max(0, floor)) * recency;
      return { ...post, score: post.score * factor };
    })
    .sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Collapse group siblings in ranked order, keeping the highest-ranked member. */
export function dedupeRankedByGroup(
  posts: FeedPost[],
  groupIdsByPostId: ReadonlyMap<number, number[]>
): FeedPost[] {
  const seenGroups = new Set<number>();
  const result: FeedPost[] = [];
  for (const post of posts) {
    const groupIds = groupIdsByPostId.get(post.id);
    if (!groupIds || groupIds.length === 0) {
      result.push(post);
      continue;
    }
    if (groupIds.some((id) => seenGroups.has(id))) continue;
    for (const id of groupIds) seenGroups.add(id);
    result.push(post);
  }
  return result;
}

/**
 * Perceptual identity: identical blurhash at identical pixel dimensions
 * renders as the same thumbnail even across re-encodes with different hashes
 * and groups. Null when the post has no blurhash.
 */
export function perceptualKey(post: {
  blurhash: string | null;
  width: number | null;
  height: number | null;
}): string | null {
  return post.blurhash
    ? `${post.blurhash}|${post.width ?? ""}x${post.height ?? ""}`
    : null;
}

export function perceptualKeyByPostId(
  posts: readonly { id: number; blurhash: string | null; width: number | null; height: number | null }[]
): Map<number, string> {
  const keys = new Map<number, string>();
  for (const post of posts) {
    const key = perceptualKey(post);
    if (key) keys.set(post.id, key);
  }
  return keys;
}

/** Collapse perceptual near-duplicates in ranked order. */
export function dedupeRankedByBlurhash(posts: FeedPost[]): FeedPost[] {
  const seenKeys = new Set<string>();
  const result: FeedPost[] = [];
  for (const post of posts) {
    const key = perceptualKey(post);
    if (key) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    result.push(post);
  }
  return result;
}

interface FeedBuildResult {
  feed: FeedPost[];
  degraded: boolean;
}

interface FeedVectorCache {
  key: string;
  vectors: Map<number, Float32Array>;
  /** Tail of the fill queue; see {@link loadMemberVectors}. */
  pending: Promise<void>;
}

interface FeedCentroidCache {
  key: string;
  centroids: Float32Array;
}

/**
 * Per-member nearest-neighbor lists for "favorites" retrieval (raw cosine,
 * nearest first). A member's neighbors only change when embeddings are added
 * or removed, so lists are fetched once per member and reused across feed
 * rebuilds: a favorite/dismissal rebuild issues no ANN statements beyond the
 * members it has not seen. Dropped by {@link clearFeedNeighborCache} when the
 * embedding store changes.
 */
interface FeedNeighborCache {
  key: string;
  neighbors: Map<number, { id: number; score: number }[]>;
  /** Tail of the fill queue: fills run one at a time, so overlapping builds never fetch a member twice. */
  pending: Promise<void>;
}

const globalForTaste = globalThis as unknown as {
  __feedVectors?: FeedVectorCache;
  __feedCentroids?: FeedCentroidCache;
  __feedNeighbors?: FeedNeighborCache;
};

type CandidatesByCluster = Map<number, { id: number; score: number }[]>;

/**
 * "centroid" retrieval: one fixed-LIMIT ANN scan per cluster centroid, the
 * calibrated centroid floor, then (for favorite-backed clusters) the member
 * gate against the cluster's real favorites.
 */
async function retrieveFromCentroids(
  model: TasteModel,
  embeddingConfig: EmbeddingConfig,
  excluded: ReadonlySet<number>,
  config: FeedConfig
): Promise<{ baseline: number; candidatesByCluster: CandidatesByCluster }> {
  const [baseline, neighborhoods] = await Promise.all([
    getEmbeddingBaseline(embeddingConfig),
    Promise.all(
      model.clusters.map((cluster) =>
        findNearestByVector({
          vector: cluster.centroid,
          config: embeddingConfig,
          limit: config.neighborsPerCluster,
        })
      )
    ),
  ]);
  const candidatesByCluster: CandidatesByCluster = new Map();
  for (let index = 0; index < model.clusters.length; index++) {
    const cluster = model.clusters[index];
    const candidates = neighborhoods[index]
      .map((neighbor) => ({
        id: neighbor.postId,
        score: calibrateEmbeddingScore(neighbor.score, baseline),
      }))
      .filter(
        (candidate) =>
          candidate.score >= config.minEmbeddingScore &&
          !excluded.has(candidate.id)
      );
    candidatesByCluster.set(cluster.index, candidates);
  }

  await Promise.all(
    model.clusters.map(async (cluster) => {
      const candidates = candidatesByCluster.get(cluster.index) ?? [];
      if (cluster.favoritePostIds.length === 0 || candidates.length === 0) return;
      const similarities = await getMaxSimilarityToReferences({
        candidateIds: candidates.map((candidate) => candidate.id),
        referenceIds: cluster.favoritePostIds,
        config: embeddingConfig,
      });
      candidatesByCluster.set(
        cluster.index,
        candidates.filter((candidate) => {
          const raw = similarities.get(candidate.id);
          return (
            raw !== undefined &&
            calibrateEmbeddingScore(raw, baseline) >= config.memberGate
          );
        })
      );
    })
  );
  return { baseline, candidatesByCluster };
}

/**
 * Exploration candidates for one build: a seeded sample of unseen posts,
 * reduced by {@link selectExploration} to those unlike every taste member.
 * `vectors` holds one unit row per member; its leading dimensions are
 * compared with the sample's embedding prefixes, which is accurate enough to
 * tell "nowhere near any favorite" from "near one" without moving full
 * vectors for the sample. Two statements: the sample and its prefixes.
 */
async function retrieveExploration(
  vectors: Float32Array,
  dimensions: number,
  baseline: number,
  embeddingConfig: EmbeddingConfig,
  excluded: ReadonlySet<number>,
  config: FeedConfig,
  seed: number
): Promise<{ id: number; score: number }[]> {
  const sampled = await sampleUnseenEmbeddedPostIds({
    config: embeddingConfig,
    limit: config.exploreSampleSize,
    seed,
  });
  const candidateIds = sampled.filter((postId) => !excluded.has(postId));
  if (candidateIds.length === 0) return [];
  const prefixDimensions = Math.min(
    dimensions,
    Math.max(1, Math.floor(config.diversityDimensions))
  );
  const prefixById = await getEmbeddingPrefixesForPosts({
    postIds: candidateIds,
    config: embeddingConfig,
    prefixDimensions,
  });
  const memberCount = vectors.length / dimensions;
  const memberPrefixes = new Float32Array(memberCount * prefixDimensions);
  for (let member = 0; member < memberCount; member++) {
    memberPrefixes.set(
      vectors.subarray(member * dimensions, member * dimensions + prefixDimensions),
      member * prefixDimensions
    );
  }
  normalizeRows(memberPrefixes, prefixDimensions);
  return selectExploration(candidateIds, prefixById, memberPrefixes, prefixDimensions, {
    maxSimilarity: config.exploreMaxSimilarity,
    similarity: (cosine) => calibrateEmbeddingScore(cosine, baseline),
  });
}

/**
 * Variety pass: reorder every cluster's ranked candidates with
 * {@link diversifyRanked}, using the leading embedding dimensions as the
 * similarity between two candidates (rescaled like every other similarity,
 * so it is comparable with a score).
 */
async function diversifyClusters(
  rankedByCluster: Map<number, FeedPost[]>,
  baseline: number,
  embeddingConfig: EmbeddingConfig,
  config: FeedConfig
): Promise<void> {
  const poolSize = Math.max(2, Math.floor(config.diversityDepth)) * DIVERSITY_POOL_FACTOR;
  const postIds = [
    ...new Set(
      [...rankedByCluster.values()]
        .filter((ranked) => ranked.length > 2)
        .flatMap((ranked) => ranked.slice(0, poolSize).map((post) => post.id))
    ),
  ];
  if (postIds.length === 0) return;
  const prefixes = await getEmbeddingPrefixesForPosts({
    postIds,
    config: embeddingConfig,
    prefixDimensions: config.diversityDimensions,
  });
  for (const [cluster, ranked] of rankedByCluster) {
    // Posts past the pool keep their relevance order behind the reordered head.
    const head = diversifyRanked(ranked.slice(0, poolSize), prefixes, {
      lambda: config.diversityLambda,
      depth: config.diversityDepth,
      similarity: (cosine) => calibrateEmbeddingScore(cosine, baseline),
    });
    rankedByCluster.set(cluster, [...head, ...ranked.slice(poolSize)]);
  }
}

/**
 * The stored vector of each listed member that has one, fetching those the
 * cache lacks. Like {@link loadMemberNeighbors}, the fetch, the eviction of
 * vectors that belong to no listed member, and the read all happen in one
 * turn of the cache's queue, and the caller gets a snapshot. Overlapping
 * builds with different member sets therefore cannot evict a vector between
 * another build's check for it and its use: a build that found a member
 * cached, then lost it to an older build's eviction, would fit its model
 * without that member.
 */
async function loadMemberVectors(
  cache: FeedVectorCache,
  memberIds: readonly number[],
  embeddingConfig: EmbeddingConfig
): Promise<Map<number, Float32Array>> {
  const fill = cache.pending.then(async () => {
    const missing = memberIds.filter((postId) => !cache.vectors.has(postId));
    if (missing.length > 0) {
      const rows = await getEmbeddingVectorsForPosts({
        postIds: missing,
        config: embeddingConfig,
      });
      for (const row of rows) cache.vectors.set(row.postId, row.vector);
    }
    const wanted = new Set(memberIds);
    for (const postId of cache.vectors.keys()) {
      if (!wanted.has(postId)) cache.vectors.delete(postId);
    }
    const snapshot = new Map<number, Float32Array>();
    for (const postId of memberIds) {
      const vector = cache.vectors.get(postId);
      if (vector) snapshot.set(postId, vector);
    }
    return snapshot;
  });
  // The queue only orders fills; a failed fill must not fail the next one.
  cache.pending = fill.then(
    () => undefined,
    () => undefined
  );
  return fill;
}

type MemberNeighbors = readonly { id: number; score: number }[];

/**
 * Each listed member's neighbor list, fetching the missing ones in
 * sequential batches. Fills are serialized through `cache.pending`, and each
 * fill recomputes what is still missing once it reaches the front, so a
 * rebuild that overlaps a cold fill waits for it instead of repeating its
 * statements. A member with no neighbors is cached as an empty list.
 *
 * Fetching, evicting and reading all happen in the fill's own turn of the
 * queue, and the caller gets its lists as a snapshot. A build therefore
 * always sees the lists of exactly its own members, whatever other builds do
 * to the cache afterwards. Eviction (lists of posts that are not among this
 * build's members) used to run after the fill, outside the queue: a build
 * that had waited on something slower could then delete the list a newer
 * build had just fetched for a freshly added favorite, and that newer build
 * (the one whose result is cached) ranked without it. An eviction by a build
 * with a stale member set still costs the next build one refetch, never a
 * wrong feed.
 */
async function loadMemberNeighbors(
  cache: FeedNeighborCache,
  memberIds: readonly number[],
  embeddingConfig: EmbeddingConfig,
  limit: number
): Promise<Map<number, MemberNeighbors>> {
  const fill = cache.pending.then(async () => {
    const missing = memberIds.filter((postId) => !cache.neighbors.has(postId));
    for (let offset = 0; offset < missing.length; offset += MEMBER_NEIGHBOR_BATCH) {
      const batch = missing.slice(offset, offset + MEMBER_NEIGHBOR_BATCH);
      const related = await findRelatedPostsByEmbeddingForPosts({
        postIds: batch,
        config: embeddingConfig,
        limit,
      });
      for (const postId of batch) {
        cache.neighbors.set(
          postId,
          (related.get(postId) ?? []).map((post) => ({
            id: post.id,
            score: post.score,
          }))
        );
      }
    }
    const wanted = new Set(memberIds);
    for (const postId of cache.neighbors.keys()) {
      if (!wanted.has(postId)) cache.neighbors.delete(postId);
    }
    const snapshot = new Map<number, MemberNeighbors>();
    for (const postId of memberIds) {
      snapshot.set(postId, cache.neighbors.get(postId) ?? []);
    }
    return snapshot;
  });
  // The queue only orders fills; a failed fill must not fail the next one.
  cache.pending = fill.then(
    () => undefined,
    () => undefined
  );
  return fill;
}

/**
 * The first `cap` of a cluster's ranked candidates that could each be shown.
 * The feed shows one post per group, so a candidate in a group that a
 * better-ranked one already represents is dropped rather than counted: the
 * pages of a few large sets would otherwise use up the cap and leave the
 * cluster short of posts it can show.
 */
export function capCandidates<T extends { id: number }>(
  ranked: readonly T[],
  cap: number,
  groupIdsByPostId: ReadonlyMap<number, number[]>
): T[] {
  const kept: T[] = [];
  const keptGroups = new Set<number>();
  for (const candidate of ranked) {
    if (kept.length >= cap) break;
    const groupIds = groupIdsByPostId.get(candidate.id) ?? [];
    if (groupIds.some((groupId) => keptGroups.has(groupId))) continue;
    for (const groupId of groupIds) keptGroups.add(groupId);
    kept.push(candidate);
  }
  return kept;
}

/**
 * "favorites" retrieval: each cluster's candidates are its members' own
 * nearest neighbors. A neighbor is eligible when it is not excluded and its
 * calibrated similarity to that member clears the member gate; eligible
 * neighbors are then merged per cluster by {@link rankMemberNeighbors}.
 * There is no centroid floor: a candidate is close to a real signal by
 * construction.
 */
async function retrieveFromMembers(
  model: TasteModel,
  members: readonly TasteMember[],
  embeddingConfig: EmbeddingConfig,
  cacheKey: string,
  excluded: ReadonlySet<number>,
  config: FeedConfig
): Promise<{ baseline: number; candidatesByCluster: CandidatesByCluster }> {
  const perMember = Math.max(1, Math.floor(config.neighborsPerMember));
  const limit = Math.max(perMember, Math.floor(config.neighborWindow));
  const candidateCap =
    Math.max(1, Math.floor(config.maxFeedSize)) * CLUSTER_CANDIDATE_FACTOR;
  const neighborKey = `${cacheKey}|${limit}`;
  let cache = globalForTaste.__feedNeighbors;
  if (!cache || cache.key !== neighborKey) {
    cache = { key: neighborKey, neighbors: new Map(), pending: Promise.resolve() };
    globalForTaste.__feedNeighbors = cache;
  }
  const [baseline, neighborsByMember] = await Promise.all([
    getEmbeddingBaseline(embeddingConfig),
    loadMemberNeighbors(
      cache,
      members.map((member) => member.postId),
      embeddingConfig,
      limit
    ),
  ]);

  const weightByPostId = new Map(
    members.map((member) => [member.postId, member.weight])
  );
  const candidatesByCluster: CandidatesByCluster = new Map();
  for (const cluster of model.clusters) {
    const neighborhoods: MemberNeighborhood[] = cluster.memberPostIds.map(
      (postId) => ({
        weight: weightByPostId.get(postId) ?? 0,
        neighbors: (neighborsByMember.get(postId) ?? [])
          .map((neighbor) => ({
            id: neighbor.id,
            score: calibrateEmbeddingScore(neighbor.score, baseline),
          }))
          .filter(
            (neighbor) =>
              neighbor.score >= config.memberGate && !excluded.has(neighbor.id)
          )
          .slice(0, perMember),
      })
    );
    candidatesByCluster.set(cluster.index, rankMemberNeighbors(neighborhoods, config));
  }

  // Only a cluster over the cap needs its candidates' groups, and most
  // builds have none.
  const overCap = [...candidatesByCluster.values()].filter(
    (candidates) => candidates.length > candidateCap
  );
  if (overCap.length > 0) {
    const groupRows = await prisma.postGroup.findMany({
      where: { postId: { in: [...new Set(overCap.flat().map((candidate) => candidate.id))] } },
      select: { postId: true, groupId: true },
    });
    const groupIdsByPostId = new Map<number, number[]>();
    for (const { postId, groupId } of groupRows) {
      const groupIds = groupIdsByPostId.get(postId);
      if (groupIds) groupIds.push(groupId);
      else groupIdsByPostId.set(postId, [groupId]);
    }
    for (const [cluster, candidates] of candidatesByCluster) {
      candidatesByCluster.set(cluster, capCandidates(candidates, candidateCap, groupIdsByPostId));
    }
  }
  return { baseline, candidatesByCluster };
}

/**
 * Turn raw favorite and view signals into the weighted taste members the
 * model is fitted to: both lists collapsed by post group (a favorite claims
 * its group before any view does), the newest `maxTasteMembers` favorites at
 * their recency weight, then the strongest views in whatever capacity is left.
 * `favorites` must be newest first; `views` most recently viewed first.
 *
 * Shared with the taste profile (@/lib/taste-profile) so it explains the
 * same members the feed ranks from.
 */
export function selectTasteMembers(
  favorites: readonly FavoriteSeedInput[],
  views: readonly ViewSeedInput[],
  signalGroupsByPostId: ReadonlyMap<number, number[]>,
  now: Date,
  config: FeedConfig
): { collapsedFavorites: FavoriteSeedInput[]; members: TasteMember[] } {
  const seenPositiveGroups = new Set<number>();
  const collapsedFavorites = collapseSignalsByGroup(
    favorites,
    signalGroupsByPostId,
    seenPositiveGroups
  );
  const collapsedViews = collapseSignalsByGroup(
    views,
    signalGroupsByPostId,
    seenPositiveGroups
  );
  const favoriteMembers: TasteMember[] = collapsedFavorites
    .slice(0, config.maxTasteMembers)
    .map((favorite) => ({
      postId: favorite.postId,
      weight: seedWeight(favorite.favoritedAt, now, config.recencyHalfLifeDays),
      kind: "favorite",
    }));
  const remainingMemberCapacity = Math.max(
    0,
    config.maxTasteMembers - favoriteMembers.length
  );
  const viewMembers: TasteMember[] = selectViewSeeds(collapsedViews, now, config)
    .slice(0, remainingMemberCapacity)
    .map((view) => ({
      postId: view.postId,
      weight: view.weight,
      kind: "view",
    }));
  return { collapsedFavorites, members: [...favoriteMembers, ...viewMembers] };
}

export function embeddingConfigKey(config: EmbeddingConfig): string {
  return [
    config.baseUrl,
    config.model,
    config.dimensions,
    config.imageMaxResolution,
  ].join("|");
}

export async function resolveEmbeddingConfig(): Promise<{
  config: EmbeddingConfig | null;
  failed: boolean;
}> {
  try {
    const settings = await getEmbeddingOpenRouterSettings();
    return {
      config: isEmbeddingProviderConfigured(settings)
        ? toEmbeddingConfig(settings)
        : null,
      failed: false,
    };
  } catch (error) {
    feedLog.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Feed: embedding settings unavailable"
    );
    return { config: null, failed: true };
  }
}

async function rankFallback(
  favorites: readonly FavoriteSeedInput[],
  excluded: ReadonlySet<number>,
  now: Date,
  config: FeedConfig,
  degraded: boolean
): Promise<FeedBuildResult> {
  const seeds = favorites.slice(0, FALLBACK_FAVORITE_COUNT).map((favorite) => ({
    postId: favorite.postId,
    hash: favorite.hash,
    weight: seedWeight(favorite.favoritedAt, now, config.recencyHalfLifeDays),
  }));
  if (seeds.length === 0) return { feed: [], degraded };

  let neighborhoods: Map<number, RecommendedPost[]>;
  try {
    neighborhoods = await getTagNeighborhoodsForSeeds(
      seeds.map((seed) => seed.postId),
      FALLBACK_NEIGHBOR_COUNT
    );
  } catch (error) {
    feedLog.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Feed: tag fallback recommendations failed"
    );
    return { feed: [], degraded: true };
  }

  const merged = mergeSeedCandidates(
    seeds.map((seed) => ({ seed, idf: neighborhoods.get(seed.postId) ?? [] })),
    excluded
  );
  if (merged.length === 0) return { feed: [], degraded };

  const ids = merged.map((post) => post.id);
  const [importedRows, groupRows, candidateViews] = await Promise.all([
    config.freshnessBoost > 0
      ? prisma.post.findMany({
          where: { id: { in: ids } },
          select: { id: true, importedAt: true },
        })
      : Promise.resolve([]),
    prisma.postGroup.findMany({
      where: { postId: { in: ids } },
      select: { postId: true, groupId: true },
    }),
    config.viewedCandidatePenaltyFloor < 1
      ? prisma.postView.findMany({
          // Paged-only rows (viewCount 0) were never opened; see @/lib/views.
          where: { postId: { in: ids }, viewCount: { gt: 0 } },
          select: { postId: true, lastViewedAt: true },
        })
      : Promise.resolve([]),
  ]);
  const importedAtByPostId = new Map<number, Date>(
    importedRows.map((post) => [post.id, post.importedAt])
  );
  const groupIdsByPostId = new Map<number, number[]>();
  for (const { postId, groupId } of groupRows) {
    const existing = groupIdsByPostId.get(postId);
    if (existing) existing.push(groupId);
    else groupIdsByPostId.set(postId, [groupId]);
  }
  const lastViewedByPostId = new Map<number, Date>(
    candidateViews.map((view) => [view.postId, view.lastViewedAt])
  );
  const freshened = applyFreshnessBoost(merged, importedAtByPostId, now, config);
  const penalized = applyViewedPenalty(freshened, lastViewedByPostId, now, config);
  return {
    feed: dedupeRankedByBlurhash(
      dedupeRankedByGroup(penalized, groupIdsByPostId)
    ).slice(0, config.maxFeedSize),
    degraded,
  };
}

/**
 * Build a taste-cluster feed. Store/taste failures return a degraded result;
 * only successfully-read disabled embeddings or zero embedded members use the
 * tag fallback, so transient settings or cluster failures never replace a
 * healthy cached feed with a tag-only ranking.
 */
async function buildFeedDetailed(config?: FeedConfig): Promise<FeedBuildResult> {
  try {
    return await buildFeedUnsafe(config ?? FEED_CONFIG, config === undefined);
  } catch (error) {
    feedLog.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Feed: build failed"
    );
    return { feed: [], degraded: true };
  }
}

/**
 * `useStoredSettings`: overlay the options set in the admin panel (see
 * @/lib/feed-settings) on `baseConfig`. They are read alongside the signals,
 * in the build's first round of statements, so the read adds no wait; a
 * failed read fails the build like any other store failure.
 */
async function buildFeedUnsafe(
  baseConfig: FeedConfig,
  useStoredSettings: boolean
): Promise<FeedBuildResult> {
  const now = new Date();
  // One bucket for the whole build: the model seed and the exploration sample
  // must agree even when the build runs across a bucket boundary.
  const seedBucket = currentSeedBucket();
  const [favorites, dismissedRows, views, storedSettings] = await Promise.all([
    prisma.favorite.findMany({
      orderBy: { favoritedAt: "desc" },
      select: {
        postId: true,
        favoritedAt: true,
        post: { select: { hash: true } },
      },
    }),
    prisma.feedDismissal.findMany({
      orderBy: { dismissedAt: "desc" },
      select: { postId: true },
    }),
    prisma.postView.findMany({
      // viewCount 0: only ever paged onto (see @/lib/views), never chosen.
      where: { viewCount: { gt: 0 }, post: { favorite: { is: null }, feedDismissal: { is: null } } },
      orderBy: { lastViewedAt: "desc" },
      take: baseConfig.viewSeedCount * SIGNAL_COLLAPSE_OVERFETCH,
      select: {
        postId: true,
        viewCount: true,
        lastViewedAt: true,
        post: { select: { hash: true } },
      },
    }),
    useStoredSettings ? getStoredFeedSettings() : Promise.resolve({}),
  ]);
  const config: FeedConfig = { ...baseConfig, ...storedSettings };
  if (favorites.length === 0) return { feed: [], degraded: false };

  const favoriteInputs: FavoriteSeedInput[] = favorites.map((favorite) => ({
    postId: favorite.postId,
    hash: favorite.post.hash,
    favoritedAt: favorite.favoritedAt,
  }));
  const viewInputs: ViewSeedInput[] = views.map((view) => ({
    postId: view.postId,
    hash: view.post.hash,
    viewCount: view.viewCount,
    lastViewedAt: view.lastViewedAt,
  }));
  const dismissedIds = dismissedRows.map((dismissal) => dismissal.postId);
  const signalIds = [
    ...favoriteInputs.map((favorite) => favorite.postId),
    ...viewInputs.map((view) => view.postId),
  ];
  const signalGroupRows = await prisma.postGroup.findMany({
    where: { postId: { in: signalIds } },
    select: { postId: true, groupId: true },
  });
  const signalGroupsByPostId = new Map<number, number[]>();
  for (const { postId, groupId } of signalGroupRows) {
    const existing = signalGroupsByPostId.get(postId);
    if (existing) existing.push(groupId);
    else signalGroupsByPostId.set(postId, [groupId]);
  }
  const { collapsedFavorites, members } = selectTasteMembers(
    favoriteInputs,
    viewInputs,
    signalGroupsByPostId,
    now,
    config
  );

  const excludedGroupSiblingsPromise = prisma.postGroup.findMany({
    where: {
      group: {
        posts: {
          some: {
            OR: [
              { postId: { in: dismissedIds } },
              { post: { favorite: { isNot: null } } },
            ],
          },
        },
      },
    },
    select: { postId: true },
  });
  const [{ config: embeddingConfig, failed: embeddingConfigFailed }, excludedGroupSiblings] =
    await Promise.all([resolveEmbeddingConfig(), excludedGroupSiblingsPromise]);
  const excluded = new Set<number>([
    ...favorites.map((favorite) => favorite.postId),
    ...dismissedIds,
    ...excludedGroupSiblings.map((row) => row.postId),
  ]);

  if (embeddingConfigFailed) {
    return { feed: [], degraded: true };
  }

  if (!embeddingConfig) {
    return rankFallback(collapsedFavorites, excluded, now, config, false);
  }

    const cacheKey = embeddingConfigKey(embeddingConfig);
    let vectorCache = globalForTaste.__feedVectors;
    if (!vectorCache || vectorCache.key !== cacheKey) {
      vectorCache = { key: cacheKey, vectors: new Map(), pending: Promise.resolve() };
      globalForTaste.__feedVectors = vectorCache;
      globalForTaste.__feedCentroids = undefined;
    }
    const memberVectors = await loadMemberVectors(
      vectorCache,
      members.map((member) => member.postId),
      embeddingConfig
    );

    const embeddedMembers = members.filter((member) =>
      memberVectors.has(member.postId)
    );
    if (embeddedMembers.length === 0) {
      return rankFallback(collapsedFavorites, excluded, now, config, false);
    }
    const vectors = new Float32Array(
      embeddedMembers.length * embeddingConfig.dimensions
    );
    for (let row = 0; row < embeddedMembers.length; row++) {
      const vector = memberVectors.get(embeddedMembers[row].postId);
      if (!vector) continue;
      vectors.set(vector, row * embeddingConfig.dimensions);
    }
    normalizeRows(vectors, embeddingConfig.dimensions);
    const centroidCache = globalForTaste.__feedCentroids;
    const warmStart =
      centroidCache?.key === cacheKey ? centroidCache.centroids : null;
    const model = fitTasteModel(
      embeddedMembers,
      vectors,
      embeddingConfig.dimensions,
      {
        clusterCount: config.clusterCount,
        minClusterSize: config.minClusterSize,
        maxIterations: config.clusterIterations,
      },
      seedBucket,
      warmStart
    );
    const centroids = new Float32Array(
      model.clusters.length * embeddingConfig.dimensions
    );
    for (let index = 0; index < model.clusters.length; index++) {
      centroids.set(
        model.clusters[index].centroid,
        index * embeddingConfig.dimensions
      );
    }
    globalForTaste.__feedCentroids = {
      key: cacheKey,
      centroids,
    };
    if (model.clusters.length === 0) {
      return { feed: [], degraded: true };
    }

    const { baseline, candidatesByCluster } =
      config.retrieval === "favorites"
        ? await retrieveFromMembers(
            model,
            embeddedMembers,
            embeddingConfig,
            cacheKey,
            excluded,
            config
          )
        : await retrieveFromCentroids(model, embeddingConfig, excluded, config);
    const exploreShare = Math.min(0.5, Math.max(0, config.exploreShare));
    if (exploreShare > 0) {
      candidatesByCluster.set(
        EXPLORE_CLUSTER,
        await retrieveExploration(
          vectors,
          embeddingConfig.dimensions,
          baseline,
          embeddingConfig,
          excluded,
          config,
          seedBucket
        )
      );
    }

    if (dismissedIds.length > 0) {
      const allCandidateIds = [
        ...new Set(
          [...candidatesByCluster.values()].flatMap((candidates) =>
            candidates.map((candidate) => candidate.id)
          )
        ),
      ];
      if (allCandidateIds.length > 0) {
        const similarities = await getMaxSimilarityToReferences({
          candidateIds: allCandidateIds,
          referenceIds: dismissedIds.slice(0, MAX_DISMISSAL_REFERENCES),
          config: embeddingConfig,
        });
        for (const [cluster, candidates] of candidatesByCluster) {
          candidatesByCluster.set(
            cluster,
            candidates.filter((candidate) => {
              const raw = similarities.get(candidate.id);
              return (
                raw === undefined ||
                calibrateEmbeddingScore(raw, baseline) < config.dismissalRadius
              );
            })
          );
        }
      }
    }

    const survivingIds = [
      ...new Set(
        [...candidatesByCluster.values()].flatMap((candidates) =>
          candidates.map((candidate) => candidate.id)
        )
      ),
    ];
    if (survivingIds.length === 0) return { feed: [], degraded: false };
    const [postRows, groupRows, candidateViews] = await Promise.all([
      prisma.post.findMany({
        where: { id: { in: survivingIds } },
        select: { ...postCardSelect, importedAt: true },
      }),
      prisma.postGroup.findMany({
        where: { postId: { in: survivingIds } },
        select: { postId: true, groupId: true },
      }),
      config.viewedCandidatePenaltyFloor < 1
        ? prisma.postView.findMany({
            // Paged-only rows (viewCount 0) were never opened; see @/lib/views.
            where: { postId: { in: survivingIds }, viewCount: { gt: 0 } },
            select: { postId: true, lastViewedAt: true },
          })
        : Promise.resolve([]),
    ]);
    const postsById = new Map(postRows.map((post) => [post.id, post]));
    const importedAtByPostId = new Map(
      postRows.map((post) => [post.id, post.importedAt])
    );
    const groupIdsByPostId = new Map<number, number[]>();
    for (const { postId, groupId } of groupRows) {
      const existing = groupIdsByPostId.get(postId);
      if (existing) existing.push(groupId);
      else groupIdsByPostId.set(postId, [groupId]);
    }
    const lastViewedByPostId = new Map<number, Date>(
      candidateViews.map((view) => [view.postId, view.lastViewedAt])
    );
    const rankedByCluster = new Map<number, FeedPost[]>();
    const massByCluster = new Map<number, number>();
    for (const cluster of model.clusters) {
      const ranked: FeedPost[] = [];
      for (const candidate of candidatesByCluster.get(cluster.index) ?? []) {
        const post = postsById.get(candidate.id);
        if (!post) continue;
        ranked.push({
          id: post.id,
          hash: post.hash,
          width: post.width,
          height: post.height,
          blurhash: post.blurhash,
          mimeType: post.mimeType,
          score: candidate.score,
        });
      }
      const freshened = applyFreshnessBoost(
        ranked,
        importedAtByPostId,
        now,
        config
      );
      rankedByCluster.set(
        cluster.index,
        applyViewedPenalty(freshened, lastViewedByPostId, now, config)
      );
      const quotaExponent = Math.min(1, Math.max(0, config.quotaExponent));
      massByCluster.set(
        cluster.index,
        cluster.mass > 0 ? Math.pow(cluster.mass, quotaExponent) : 0
      );
    }
    if (config.diversityLambda < 1 && config.diversityDepth > 1) {
      await diversifyClusters(rankedByCluster, baseline, embeddingConfig, config);
    }
    // Exploration keeps the order selectExploration gave it (already spread
    // farthest-first), so it takes no freshness, viewed or variety pass.
    // A post the taste model also retrieved is a taste post (the exploration
    // cutoff sits above the taste floor, so the two can overlap); it must not
    // be shown or counted as exploration.
    const tasteIds = new Set<number>();
    for (const ranked of rankedByCluster.values()) {
      for (const post of ranked) tasteIds.add(post.id);
    }
    const explore: FeedPost[] = [];
    for (const candidate of candidatesByCluster.get(EXPLORE_CLUSTER) ?? []) {
      if (tasteIds.has(candidate.id)) continue;
      const post = postsById.get(candidate.id);
      if (!post) continue;
      explore.push({
        id: post.id,
        hash: post.hash,
        width: post.width,
        height: post.height,
        blurhash: post.blurhash,
        mimeType: post.mimeType,
        score: candidate.score,
        explore: true,
      });
    }
    // Exploration never enters allocation (there it would be backfilled into
    // every slot taste could not fill). Taste is allocated on its own, enough
    // for every page in full; each page then takes its exploration and fills
    // the rest of its slots with taste. Cluster quotas are laid out per
    // allocation page, so each allocation page is the taste part of one feed
    // page: with full-size allocation pages a feed page that holds
    // exploration would cut across them, and a small cluster's one slot
    // would land on some pages twice and on others never. Exploration is
    // handed out from the first page on until it runs out, so later pages
    // can be all taste.
    const pageSize = Math.max(0, Math.floor(config.pageSize));
    const pageCount = Math.max(0, Math.floor(config.pageCount));
    const explorePerPage = Math.round(pageSize * exploreShare);
    const tastePageSizes: number[] = [];
    for (let page = 0, exploreLeft = explore.length; page < pageCount; page++) {
      const exploreOnPage = Math.min(explorePerPage, exploreLeft, pageSize - 1);
      exploreLeft -= exploreOnPage;
      tastePageSizes.push(pageSize - exploreOnPage);
    }
    const dedupeKeyByPostId = perceptualKeyByPostId(postRows);
    const allocated = allocateAcrossClusters(
      rankedByCluster,
      massByCluster,
      groupIdsByPostId,
      {
        pageSize,
        pageCount,
        pageSizes: tastePageSizes,
        floorShare: config.floorShare,
      },
      dedupeKeyByPostId
    );
    const feed = interleaveExploration(
      allocated.map(({ item }) => item),
      explore,
      {
        pageSize,
        pageCount,
        explorePerPage,
        exploreShare,
        groupIdsByPostId,
        dedupeKeyByPostId,
      }
    );
    return { feed: feed.slice(0, config.maxFeedSize), degraded: false };
}

/**
 * Build the full ranked feed. Without `config` it is built the way the app
 * builds it: FEED_CONFIG with the admin panel's stored options on top. An
 * explicit `config` is used as given, without reading stored options.
 */
export async function buildFeed(config?: FeedConfig): Promise<FeedPost[]> {
  return (await buildFeedDetailed(config)).feed;
}

/**
 * Full ranked feed cached per seed-sample bucket, shared across Next.js route
 * bundles via globalThis.
 *
 * getFeedPage previously rebuilt the ranked feed on every request, repeating
 * the same centroid ANN and gate queries for pagination clicks. The model seed
 * and ranked feed are deterministic within {@link SEED_SAMPLE_BUCKET_MS}, so
 * one cached build serves every page in that bucket.
 *
 * A module-level `let` is per-bundle under Next.js (the /recommended page and
 * the /api/feed route are separate module instances), which is why an earlier
 * cache was abandoned. Stashing it on globalThis gives one instance per
 * process, shared across bundles — the same pattern @/lib/db uses for the
 * Prisma client.
 *
 * Reads are STALE-WHILE-REVALIDATE. Favorite/dismissal writes call
 * {@link invalidateFeedCache}, which marks the cached feed stale (generation
 * bump) but keeps it servable: reads return the previous ranking instantly
 * and the first such read kicks off ONE background rebuild that swaps the
 * entry in when it completes. EVERY read during the rebuild window serves
 * the stale ranking — a just-favorited or just-dismissed post keeps
 * appearing until the rebuild lands — and a failed rebuild extends that
 * window until a later read's retry succeeds (failures are logged). A read
 * only waits on a build when NO entry is retained: true cold start, or the
 * first read after {@link clearFeedCache}'s destructive drop. Views
 * deliberately do not invalidate (a weak signal that can wait for the bucket
 * to roll), so the already-seen penalty ({@link applyViewedPenalty}) lags a
 * fresh view by up to one bucket — accepted, since re-penalizing at read
 * time would reshuffle the ranking mid-scroll and break the stable
 * pagination this cache exists to provide. A monotonic generation counter
 * makes an invalidation that races an in-flight build discard that build's
 * result rather than cache pre-write data.
 *
 * Invalidation is per-process: the cache and its generation counter live on
 * this process's globalThis, so a single Node instance is load-bearing for
 * revalidation kicking in on the next read. This app already deploys as one
 * instance (see @/lib/embeddings and sync). Under horizontal scaling, a
 * favorite handled by worker A would not bust worker B's cache — B would
 * serve a feed up to one bucket (SEED_SAMPLE_BUCKET_MS) stale — so
 * cross-worker invalidation would then need a shared signal (pub/sub or a
 * shared store).
 */
interface FeedCacheState {
  entry: { bucket: number; generation: number; feed: FeedPost[] } | null;
  inFlight: Promise<FeedPost[]> | null;
  inFlightBucket: number | null;
  generation: number;
  /**
   * Every build not yet settled, INCLUDING builds detached from `inFlight`
   * by an invalidation. {@link settleFeedRebuild} awaits this whole set so
   * no rebuild can outlive a caller that needs quiescence (test cleanup).
   */
  liveBuilds: Set<Promise<FeedPost[]>>;
}

const globalForFeed = globalThis as unknown as { __feedCache?: FeedCacheState };

function feedCache(): FeedCacheState {
  if (!globalForFeed.__feedCache) {
    globalForFeed.__feedCache = {
      entry: null,
      inFlight: null,
      inFlightBucket: null,
      generation: 0,
      liveBuilds: new Set(),
    };
  }
  return globalForFeed.__feedCache;
}

function currentSeedBucket(): number {
  return Math.floor(Date.now() / SEED_SAMPLE_BUCKET_MS);
}

/**
 * Mark the cached feed stale so the next {@link getFeedPage} revalidates.
 * Called by favorite/dismissal mutations (see @/lib/favorites). The entry is
 * KEPT — stale-while-revalidate serves it while the background rebuild runs.
 * Bumping the generation both marks the entry stale and makes any build
 * already in flight discard its result instead of caching pre-write data;
 * detaching that in-flight build lets the next read start a fresh one.
 */
export function invalidateFeedCache(): void {
  const cache = feedCache();
  cache.generation++;
  cache.inFlight = null;
  cache.inFlightBucket = null;
}

/**
 * Hard-drop the cached feed, INCLUDING the stale entry that
 * {@link invalidateFeedCache} would keep serving.
 *
 * For destructive resets only — a sync that deletes/reshapes posts makes the
 * cached ranking reference rows that no longer exist, so serving it stale is
 * wrong, not merely outdated. Taste mutations (favorites/dismissals) use
 * {@link invalidateFeedCache} instead so reads stay non-blocking.
 */
export function clearFeedCache(): void {
  invalidateFeedCache();
  feedCache().entry = null;
  clearTasteCaches();
}

/**
 * Drop the cached member vectors and centroids. Required whenever stored
 * embeddings under the active config are deleted or replaced; the vector
 * cache otherwise treats a post as embedded for as long as its id is present.
 */
export function clearTasteCaches(): void {
  globalForTaste.__feedVectors = undefined;
  globalForTaste.__feedCentroids = undefined;
  clearFeedNeighborCache();
}

/**
 * Drop the cached per-member neighbor lists used by "favorites" retrieval.
 * Required whenever embeddings are ADDED as well as removed: a cached list
 * is a member's top neighbors at fetch time, so a newly embedded post can
 * only enter the feed once the lists are refetched. Vectors and centroids
 * are unaffected by additions and are left alone.
 */
export function clearFeedNeighborCache(): void {
  globalForTaste.__feedNeighbors = undefined;
}

/**
 * The full ranked feed, stale-while-revalidate per seed-sample bucket.
 *
 * Fresh entry (same bucket, same generation): served directly. Otherwise a
 * rebuild is started — or joined, so concurrent callers in the same bucket
 * share one build — and any previous entry (stale generation OR rolled
 * bucket) is returned immediately while the rebuild completes in the
 * background. A read awaits the build only when no entry is retained (cold
 * start, or first read after {@link clearFeedCache}).
 * On completion the result is cached only if neither engine degraded and no
 * invalidation or bucket roll raced it; degraded cold-start results return to
 * the caller but are retried on the next read.
 */
async function getCachedFeed(): Promise<FeedPost[]> {
  const cache = feedCache();
  const bucket = currentSeedBucket();

  const entry = cache.entry;
  if (entry && entry.bucket === bucket && entry.generation === cache.generation) {
    return entry.feed;
  }

  let build = cache.inFlight && cache.inFlightBucket === bucket ? cache.inFlight : null;
  if (!build) {
    const generation = cache.generation;
    const started = buildFeedDetailed()
      .then(({ feed, degraded }) => {
        // Cache only if both engines were healthy, nothing invalidated or
        // superseded this build, and its sample bucket did not roll.
        if (
          !degraded &&
          cache.generation === generation &&
          currentSeedBucket() === bucket
        ) {
          cache.entry = { bucket, generation, feed };
        } else if (degraded) {
          feedLog.warn(
            "Feed: degraded rebuild was not cached; retaining stale feed when available"
          );
        }
        return feed;
      })
      .finally(() => {
        cache.liveBuilds.delete(started);
        if (cache.inFlight === started) {
          cache.inFlight = null;
          cache.inFlightBucket = null;
        }
      });
    cache.liveBuilds.add(started);
    cache.inFlight = started;
    cache.inFlightBucket = bucket;
    build = started;
  }

  // Stale-while-revalidate: any previous ranking serves instantly while the
  // rebuild runs. The rebuild's rejection is consumed here — the stale entry
  // keeps serving and the next read retries.
  if (entry) {
    build.catch((error: unknown) => {
      feedLog.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Feed: background revalidation failed; continuing to serve stale feed"
      );
    });
    return entry.feed;
  }

  return build;
}

/**
 * Start (or join) a feed build that no request waits on, so the first visit
 * after process start or a sync's hard clear hits the cache instead of paying
 * the multi-second cold build. A read arriving mid-build joins the same build.
 */
export function warmFeedCache(): void {
  getCachedFeed().catch((error: unknown) => {
    feedLog.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Feed: warm-up build failed; the next read will retry"
    );
  });
}

/**
 * Wait until every feed rebuild — in-flight or detached by an invalidation —
 * has settled (resolved or rejected).
 *
 * Test hook: stale-while-revalidate makes reads non-blocking, so tests that
 * assert post-rebuild content call this between the read that triggered
 * revalidation and the read that asserts the fresh ranking. Also prevents a
 * background build from one test outliving it and racing the next test's
 * database cleanup.
 */
export async function settleFeedRebuild(): Promise<void> {
  const cache = feedCache();
  // A settling build can trigger no successors on its own, but loop until
  // quiescent in case reads raced in while awaiting.
  while (cache.liveBuilds.size > 0) {
    await Promise.allSettled([...cache.liveBuilds]);
  }
}

/**
 * Whether any feed rebuild is currently live (in-flight or detached).
 *
 * Lets the swipe deck (@/lib/feed-deck) tell clients that the ranking they
 * just read is stale and worth re-reading shortly. Also a test hook: a read
 * that served the stale entry must resolve WHILE the rebuild it triggered is
 * still live, not after it.
 */
export function feedRebuildInFlight(): boolean {
  return feedCache().liveBuilds.size > 0;
}

/**
 * Paginated slice of the feed, served from the per-bucket cache
 * ({@link getCachedFeed}). The full ranked feed is built at most once per
 * seed-sample bucket (or until a favorite/dismissal invalidates it), so
 * pagination and repeat visits are array slices, not rebuilds.
 *
 * Precondition: page and limit are pre-sanitized positive integers.
 */
export async function getFeedPage(
  page: number,
  limit: number
): Promise<{ posts: FeedPost[]; totalCount: number; totalPages: number }> {
  const posts = await getCachedFeed();
  const start = (page - 1) * limit;
  return {
    posts: posts.slice(start, start + limit),
    totalCount: posts.length,
    totalPages: Math.ceil(posts.length / limit),
  };
}
