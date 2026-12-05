/**
 * Mapping the "For You" taste model back to things a person can read.
 *
 * An embedding's coordinates mean nothing on their own, so a taste cluster's
 * centroid is explained by reference instead: by the members closest to it
 * (example posts) and by the tags its members carry far more often than the
 * collection does (tag lift). Everything here is pure; @/lib/taste-profile
 * loads the inputs and stores the result.
 */

import type { TagCategory } from "@/generated/prisma/enums";
import { normalizeRows, type TasteCluster, type TasteMember, type TasteModel } from "@/lib/taste";

export interface TagInfo {
  id: number;
  name: string;
  category: TagCategory;
  /** Posts in the whole collection carrying the tag. */
  postCount: number;
}

export interface TagLift {
  tagId: number;
  name: string;
  category: TagCategory;
  /**
   * Other tags of the same category on exactly the same posts of the set,
   * folded into this one (an artist's handle and numeric id, a tag and its
   * translation). Absent when there are none.
   */
  aliases?: string[];
  /** Weighted share of the set's posts that carry the tag (0..1). */
  share: number;
  /** How many times more common the tag is in the set than in the reference (smoothed). */
  lift: number;
  /** Posts in the set that carry the tag. */
  count: number;
}

export interface WeightedPost {
  postId: number;
  weight: number;
}

export interface TagLiftOptions {
  /** Most tags returned. */
  limit: number;
  /** Fewest posts in the set that must carry a tag before it is reported. */
  minCount: number;
  /** Smallest (smoothed) lift reported. */
  minLift: number;
  /**
   * Pseudo-posts at the reference rate mixed into the set's share. Damps
   * small sets: without it a tag on 2 of 3 posts would outrank one on 40 of
   * 60 just by having the larger raw share.
   */
  prior: number;
}

const MIN_REFERENCE_SHARE = 1e-6;

/**
 * Namespaces Hydrus import tools and downloaders use for where a file came
 * from rather than what it shows (`hydl-import-time:…`, `tweet id:…`,
 * `site:twitter`, `title:…`). They are unmapped, so they land in GENERAL, and
 * since one import batch or source often supplies a whole theme they would
 * otherwise top the lift ranking.
 */
const PROVENANCE_NAMESPACE =
  /^(?:hydl-[a-z-]+|[a-z]+ id|[a-z]+-(?:illust|member|user)-(?:id|name)|title|filename|page|chapter|pool|thread|site|source|url|https?|pixiv (?:work|profile)|reddit user|language|year|deprecated):/;

/** Whether a tag records a file's provenance (import batch, source site, ids) rather than its content. */
export function isProvenanceTag(name: string): boolean {
  return PROVENANCE_NAMESPACE.test(name);
}

/** Whether a tag name is only digits (e.g. a numeric account id used as an artist tag). */
export function isNumericTagName(name: string): boolean {
  return /^\d+$/.test(name.trim());
}

/** Four significant digits: plenty for display, and keeps the stored JSON small. */
function round(value: number): number {
  return Number(value.toPrecision(4));
}

/**
 * Tags that characterize a weighted set of posts against a reference rate,
 * most characteristic first.
 *
 * Each tag is scored by its contribution to the KL divergence of the set
 * from the reference, `share * ln(lift)`: a tag must be both common in the
 * set and uncommon in the reference to rank high, so a ubiquitous tag (lift
 * ~1) and a one-off (tiny share) both fall away. `referenceShare` gives the
 * tag's rate in whatever the set is contrasted with (the collection, or
 * another set); it is clamped away from zero.
 */
export function liftTags(
  posts: readonly WeightedPost[],
  tagIdsByPost: ReadonlyMap<number, readonly number[]>,
  tags: ReadonlyMap<number, TagInfo>,
  referenceShare: (tag: TagInfo) => number,
  options: TagLiftOptions,
): TagLift[] {
  const { totalWeight, weightByTag, countByTag, postsByTag } = accumulateTags(posts, tagIdsByPost);
  if (totalWeight <= 0) return [];
  const prior = Math.max(0, options.prior);

  const scored: { lift: TagLift; score: number }[] = [];
  for (const [tagId, weight] of weightByTag) {
    const count = countByTag.get(tagId) ?? 0;
    if (count < options.minCount) continue;
    const tag = tags.get(tagId);
    if (!tag) continue;
    const reference = Math.min(1, Math.max(MIN_REFERENCE_SHARE, referenceShare(tag)));
    const smoothed = (weight + prior * reference) / (totalWeight + prior);
    const lift = smoothed / reference;
    if (!(lift >= options.minLift)) continue;
    scored.push({
      lift: {
        tagId,
        name: tag.name,
        category: tag.category,
        share: round(weight / totalWeight),
        lift: round(lift),
        count,
      },
      score: smoothed * Math.log(lift),
    });
  }

  const ranked = (entries: { lift: TagLift; score: number }[]) =>
    entries.sort(
      (left, right) =>
        right.score - left.score ||
        right.lift.count - left.lift.count ||
        left.lift.name.localeCompare(right.lift.name),
    );
  return ranked(collapseAliases(ranked(scored), postsByTag))
    .slice(0, Math.max(0, options.limit))
    .map((entry) => entry.lift);
}

/**
 * Fewest shared posts before identical post sets count as aliases: on two or
 * three posts, unrelated tags coincide all the time.
 */
const MIN_ALIAS_POSTS = 5;

/**
 * Fold tags of one category that sit on exactly the same posts (at least
 * {@link MIN_ALIAS_POSTS}) into a single entry: the highest-ranked
 * non-numeric tag, with ITS OWN lift and score (aliases share the set's
 * counts but not their library counts, so a rare numeric id's lift must not
 * be shown under a common handle). `entries` must be ranked best first.
 */
function collapseAliases(
  entries: readonly { lift: TagLift; score: number }[],
  postsByTag: ReadonlyMap<number, string>,
): { lift: TagLift; score: number }[] {
  const groups = new Map<string, { lift: TagLift; score: number }[]>();
  for (const entry of entries) {
    const { lift } = entry;
    const key =
      lift.count >= MIN_ALIAS_POSTS
        ? `${lift.category}|${postsByTag.get(lift.tagId) ?? lift.tagId}`
        : `tag|${lift.tagId}`;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return [...groups.values()].map((group) => {
    if (group.length === 1) return group[0];
    const preferred = group.find((entry) => !isNumericTagName(entry.lift.name)) ?? group[0];
    return {
      score: preferred.score,
      lift: {
        ...preferred.lift,
        aliases: group.filter((entry) => entry !== preferred).map((entry) => entry.lift.name),
      },
    };
  });
}

/** Weighted share of a set's posts carrying each tag, and the set's total weight. */
export function tagShares(
  posts: readonly WeightedPost[],
  tagIdsByPost: ReadonlyMap<number, readonly number[]>,
): { totalWeight: number; shareByTag: Map<number, number> } {
  const { totalWeight, weightByTag } = accumulateTags(posts, tagIdsByPost);
  const shareByTag = new Map<number, number>();
  if (totalWeight > 0) {
    for (const [tagId, weight] of weightByTag) shareByTag.set(tagId, weight / totalWeight);
  }
  return { totalWeight, shareByTag };
}

function accumulateTags(
  posts: readonly WeightedPost[],
  tagIdsByPost: ReadonlyMap<number, readonly number[]>,
): {
  totalWeight: number;
  weightByTag: Map<number, number>;
  countByTag: Map<number, number>;
  /** Ids of the posts carrying each tag, joined in set order: equal strings mean equal post sets. */
  postsByTag: Map<number, string>;
} {
  let totalWeight = 0;
  const weightByTag = new Map<number, number>();
  const countByTag = new Map<number, number>();
  const postsByTag = new Map<number, string>();
  const seenPosts = new Set<number>();
  for (const post of posts) {
    if (!(post.weight > 0) || seenPosts.has(post.postId)) continue;
    seenPosts.add(post.postId);
    totalWeight += post.weight;
    const tagIds = new Set(tagIdsByPost.get(post.postId) ?? []);
    for (const tagId of tagIds) {
      weightByTag.set(tagId, (weightByTag.get(tagId) ?? 0) + post.weight);
      countByTag.set(tagId, (countByTag.get(tagId) ?? 0) + 1);
      const carriers = postsByTag.get(tagId);
      postsByTag.set(tagId, carriers === undefined ? String(post.postId) : `${carriers},${post.postId}`);
    }
  }
  return { totalWeight, weightByTag, countByTag, postsByTag };
}

/** A tag's rate in the whole collection, from the precomputed `Tag.postCount`. */
export function collectionShare(totalPosts: number): (tag: TagInfo) => number {
  return (tag) => (totalPosts > 0 ? tag.postCount / totalPosts : 0);
}

/**
 * The higher of a tag's rate in a reference set and in the collection.
 *
 * For contrasting dismissals with likes: a tag must be more common in the
 * dismissals than in BOTH what is liked and the library to stand out, so a
 * liked tag that also rides along on dismissed posts is not reported, and a
 * tag absent from a small liked set falls back to its library rate instead of
 * getting an unbounded lift.
 */
export function higherShare(
  reference: { shareByTag: ReadonlyMap<number, number> },
  collection: (tag: TagInfo) => number,
): (tag: TagInfo) => number {
  return (tag) => Math.max(reference.shareByTag.get(tag.id) ?? 0, collection(tag));
}

export interface TasteProfileCluster {
  /** Share of the taste model's total weight (0..1). */
  share: number;
  memberCount: number;
  favoriteCount: number;
  /** Share of members that are videos (0..1); videos cluster with videos. */
  videoShare: number;
  /** Members nearest the centroid, favorites before views. */
  exemplarPostIds: number[];
  tags: TagLift[];
}

export interface ClusterSummaryOptions {
  exemplarCount: number;
  tags: TagLiftOptions;
  /**
   * Clusters whose top tags overlap at least this much (Jaccard of their
   * `mergeTopTags` most characteristic tags) are shown as one. The feed fits
   * many clusters, so one visual theme is often split across several that
   * read identically; above 1 nothing merges. Untagged clusters never merge.
   */
  mergeOverlap: number;
  mergeTopTags: number;
}

/**
 * Describe each cluster of a fitted taste model: its share of the model's
 * weight, example members and characteristic tags. Clusters that describe
 * the same thing (see {@link ClusterSummaryOptions.mergeOverlap}) are merged
 * first. Ordered heaviest first.
 *
 * `vectors` holds one unit row per entry of `members`, in the same order the
 * model was fitted with.
 */
export function summarizeClusters(
  model: TasteModel,
  members: readonly TasteMember[],
  vectors: Float32Array,
  tagIdsByPost: ReadonlyMap<number, readonly number[]>,
  tags: ReadonlyMap<number, TagInfo>,
  isVideoByPost: ReadonlyMap<number, boolean>,
  referenceShare: (tag: TagInfo) => number,
  options: ClusterSummaryOptions,
): TasteProfileCluster[] {
  const rowByPost = new Map<number, number>();
  members.forEach((member, row) => rowByPost.set(member.postId, row));
  let totalMass = 0;
  for (const cluster of model.clusters) totalMass += Math.max(0, cluster.mass);

  const describe = (cluster: TasteCluster): TasteProfileCluster =>
    describeCluster(cluster, model.dimensions, totalMass, members, rowByPost, vectors, tagIdsByPost, tags, isVideoByPost, referenceShare, options);

  const first = model.clusters.map(describe);
  const groups = groupLookalikes(
    first.map((summary) => new Set(summary.tags.slice(0, options.mergeTopTags).map((tag) => tag.tagId))),
    options.mergeOverlap,
  );
  const summaries = groups.map((group) =>
    group.length === 1 ? first[group[0]] : describe(mergeClusters(group.map((index) => model.clusters[index]), model.dimensions)),
  );

  return summaries
    .map((summary, index) => ({ summary, index }))
    .sort((left, right) => right.summary.share - left.summary.share || left.index - right.index)
    .map(({ summary }) => summary);
}

function describeCluster(
  cluster: TasteCluster,
  dimensions: number,
  totalMass: number,
  members: readonly TasteMember[],
  rowByPost: ReadonlyMap<number, number>,
  vectors: Float32Array,
  tagIdsByPost: ReadonlyMap<number, readonly number[]>,
  tags: ReadonlyMap<number, TagInfo>,
  isVideoByPost: ReadonlyMap<number, boolean>,
  referenceShare: (tag: TagInfo) => number,
  options: ClusterSummaryOptions,
): TasteProfileCluster {
  const favorites = new Set(cluster.favoritePostIds);
  const ranked: { postId: number; favorite: boolean; similarity: number }[] = [];
  const weighted: WeightedPost[] = [];
  let videos = 0;
  for (const postId of cluster.memberPostIds) {
    const row = rowByPost.get(postId);
    if (row === undefined) continue;
    weighted.push({ postId, weight: members[row].weight });
    if (isVideoByPost.get(postId)) videos += 1;
    const offset = row * dimensions;
    let similarity = 0;
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      similarity += vectors[offset + dimension] * cluster.centroid[dimension];
    }
    ranked.push({ postId, favorite: favorites.has(postId), similarity });
  }
  ranked.sort(
    (left, right) =>
      Number(right.favorite) - Number(left.favorite) ||
      right.similarity - left.similarity ||
      left.postId - right.postId,
  );
  const memberCount = cluster.memberPostIds.length;
  return {
    share: totalMass > 0 ? round(Math.max(0, cluster.mass) / totalMass) : 0,
    memberCount,
    favoriteCount: cluster.favoritePostIds.length,
    videoShare: memberCount > 0 ? round(videos / memberCount) : 0,
    exemplarPostIds: ranked.slice(0, Math.max(0, options.exemplarCount)).map((entry) => entry.postId),
    tags: liftTags(weighted, tagIdsByPost, tags, referenceShare, options.tags),
  };
}

/**
 * Indices grouped so that any two clusters whose signatures overlap at least
 * `threshold` (Jaccard) end up together, transitively. Groups keep the order
 * of their first member.
 */
export function groupLookalikes(signatures: readonly ReadonlySet<number>[], threshold: number): number[][] {
  const parent = signatures.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  for (let left = 0; left < signatures.length; left += 1) {
    for (let right = left + 1; right < signatures.length; right += 1) {
      if (jaccard(signatures[left], signatures[right]) >= threshold) {
        const leftRoot = find(left);
        const rightRoot = find(right);
        if (leftRoot !== rightRoot) parent[Math.max(leftRoot, rightRoot)] = Math.min(leftRoot, rightRoot);
      }
    }
  }
  const groups = new Map<number, number[]>();
  signatures.forEach((_, index) => {
    const root = find(index);
    const group = groups.get(root);
    if (group) group.push(index);
    else groups.set(root, [index]);
  });
  return [...groups.values()];
}

function jaccard(left: ReadonlySet<number>, right: ReadonlySet<number>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/** One cluster holding all of `clusters`' members; its centroid is their mass-weighted mean. */
function mergeClusters(clusters: readonly TasteCluster[], dimensions: number): TasteCluster {
  const centroid = new Float32Array(dimensions);
  let mass = 0;
  for (const cluster of clusters) {
    mass += cluster.mass;
    const weight = Math.max(0, cluster.mass);
    for (let dimension = 0; dimension < dimensions; dimension += 1) {
      centroid[dimension] += weight * cluster.centroid[dimension];
    }
  }
  normalizeRows(centroid, dimensions);
  return {
    index: clusters[0].index,
    centroid,
    memberPostIds: clusters.flatMap((cluster) => cluster.memberPostIds),
    favoritePostIds: clusters.flatMap((cluster) => cluster.favoritePostIds),
    mass,
  };
}

/** Pack unit centroids as float32 bytes (platform byte order, little-endian in practice). */
export function packCentroids(model: TasteModel): Uint8Array<ArrayBuffer> {
  const packed = new Float32Array(model.clusters.length * model.dimensions);
  model.clusters.forEach((cluster, index) => packed.set(cluster.centroid, index * model.dimensions));
  return new Uint8Array(packed.buffer);
}

/**
 * Inverse of {@link packCentroids}; null when the bytes do not hold whole
 * rows of `dimensions` floats (a different embedding config, or corruption).
 */
export function unpackCentroids(
  bytes: Uint8Array | null | undefined,
  dimensions: number,
): Float32Array | null {
  if (!bytes || dimensions <= 0) return null;
  const rowBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
  if (bytes.byteLength === 0 || bytes.byteLength % rowBytes !== 0) return null;
  // Copy: the source may be a view at an offset that is not 4-byte aligned.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const centroids = new Float32Array(copy.buffer);
  for (let index = 0; index < centroids.length; index += 1) {
    if (!Number.isFinite(centroids[index])) return null;
  }
  return centroids;
}
