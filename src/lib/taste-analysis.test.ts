import { describe, expect, it } from "vitest";
import { TagCategory } from "@/generated/prisma/enums";
import { fitTasteModel, normalizeRows, type TasteMember } from "./taste";
import {
  collectionShare,
  contrastRates,
  contrastSets,
  favoriteRegion,
  sufficiency,
  summarizeClusterGroups,
  groupLookalikes,
  higherShare,
  isNumericTagName,
  isProvenanceTag,
  isTagSimilarityNoise,
  liftTags,
  packCentroids,
  summarizeClusters,
  tagShares,
  unpackCentroids,
  type TagInfo,
  type TagLiftOptions,
} from "./taste-analysis";

const TOTAL_POSTS = 10_000;
const OPTIONS: TagLiftOptions = { limit: 10, minCount: 2, minLift: 1.5, prior: 0 };

function tagMap(entries: [number, string, number, TagCategory?][]): Map<number, TagInfo> {
  return new Map(
    entries.map(([id, name, postCount, category]) => [
      id,
      { id, name, postCount, category: category ?? TagCategory.GENERAL },
    ]),
  );
}

function posts(count: number, startId = 1, weight = 1) {
  return Array.from({ length: count }, (_, index) => ({ postId: startId + index, weight }));
}

describe("liftTags", () => {
  // 10 liked posts. "artist x" is on 6 of them and rare in the library;
  // "1girl" is on all 10 but also on 70% of the library; "one off" is on one.
  const tags = tagMap([
    [1, "artist x", 20, TagCategory.ARTIST],
    [2, "1girl", 7000],
    [3, "one off", 5],
    [4, "glasses", 400],
  ]);
  const tagIdsByPost = new Map<number, number[]>(
    posts(10).map(({ postId }) => [
      postId,
      [2, ...(postId <= 6 ? [1] : []), ...(postId === 1 ? [3] : []), ...(postId >= 8 ? [4] : [])],
    ]),
  );

  it("ranks a tag that is both common in the set and rare in the library first", () => {
    const lifted = liftTags(posts(10), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS);

    expect(lifted.map((tag) => tag.name)).toEqual(["artist x", "glasses"]);
    expect(lifted[0]).toMatchObject({ tagId: 1, category: TagCategory.ARTIST, count: 6, share: 0.6 });
    expect(lifted[0].lift).toBeCloseTo(0.6 / 0.002);
  });

  it("drops a ubiquitous tag (lift ~1) and a tag on fewer than minCount posts", () => {
    const names = liftTags(posts(10), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS).map(
      (tag) => tag.name,
    );
    expect(names).not.toContain("1girl");
    expect(names).not.toContain("one off");
    const withOneOffs = liftTags(posts(10), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), {
      ...OPTIONS,
      minCount: 1,
    }).map((tag) => tag.name);
    expect(withOneOffs).toContain("one off");
  });

  it("weights posts: a tag carried only by near-zero-weight posts does not register", () => {
    const full = liftTags(posts(10), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS);
    expect(full.find((tag) => tag.name === "glasses")).toMatchObject({ count: 3, share: 0.3 });

    const weighted = posts(10).map((post) => ({ ...post, weight: post.postId >= 8 ? 0.01 : 1 }));
    const lifted = liftTags(weighted, tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS);
    expect(lifted.map((tag) => tag.name)).toEqual(["artist x"]);
  });

  it("damps small sets with the prior so 3 of 3 does not outrank 50 of 60", () => {
    // Both tags have the same library rate (1%).
    const sameRate = tagMap([[1, "tag", 100]]);
    const byPost = new Map<number, number[]>();
    posts(3).forEach(({ postId }) => byPost.set(postId, [1]));
    posts(60, 100).forEach(({ postId }) => byPost.set(postId, postId < 150 ? [1] : []));
    const lift = (set: { postId: number; weight: number }[], prior: number) =>
      liftTags(set, byPost, sameRate, collectionShare(TOTAL_POSTS), { ...OPTIONS, prior })[0].lift;

    expect(lift(posts(3), 0)).toBeGreaterThan(lift(posts(60, 100), 0));
    expect(lift(posts(60, 100), 10)).toBeGreaterThan(lift(posts(3), 10));
  });

  it("counts a tag once per post and a post once per set", () => {
    const byPost = new Map<number, number[]>([
      [1, [1, 1, 1]],
      [2, [1]],
    ]);
    const lifted = liftTags(
      [...posts(2), { postId: 1, weight: 1 }],
      byPost,
      tagMap([[1, "repeated", 10]]),
      collectionShare(TOTAL_POSTS),
      OPTIONS,
    );
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toMatchObject({ count: 2, share: 1 });
  });

  it("returns nothing for an empty or weightless set and skips tags without info", () => {
    expect(liftTags([], tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS)).toEqual([]);
    expect(liftTags(posts(10, 1, 0), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), OPTIONS)).toEqual([]);
    const unknown = new Map<number, number[]>(posts(3).map(({ postId }) => [postId, [99]]));
    expect(liftTags(posts(3), unknown, tags, collectionShare(TOTAL_POSTS), OPTIONS)).toEqual([]);
  });

  it("survives a zero reference rate (stale tag counts) without an infinite lift", () => {
    const lifted = liftTags(
      posts(3),
      new Map(posts(3).map(({ postId }) => [postId, [1]])),
      tagMap([[1, "fresh tag", 0]]),
      collectionShare(TOTAL_POSTS),
      OPTIONS,
    );
    expect(Number.isFinite(lifted[0].lift)).toBe(true);
  });

  it("respects limit", () => {
    expect(
      liftTags(posts(10), tagIdsByPost, tags, collectionShare(TOTAL_POSTS), { ...OPTIONS, limit: 1 }),
    ).toHaveLength(1);
  });
});

describe("alias collapsing", () => {
  const tags = tagMap([
    [1, "1226496843208486912", 18, TagCategory.ARTIST],
    [2, "abscord_orvus", 18, TagCategory.ARTIST],
    [3, "abscord 🔞", 18, TagCategory.ARTIST],
    [4, "mind control", 18],
    [5, "rare a", 3],
    [6, "rare b", 3],
  ]);
  const byPost = new Map<number, number[]>();
  posts(6).forEach(({ postId }) => byPost.set(postId, [1, 2, 3, 4]));
  posts(3, 50).forEach(({ postId }) => byPost.set(postId, [5, 6]));
  const set = [...posts(6), ...posts(3, 50), ...posts(20, 100)];

  it("folds same-category tags on the same posts into one entry named by a non-numeric alias", () => {
    const lifted = liftTags(set, byPost, tags, collectionShare(TOTAL_POSTS), OPTIONS);
    const artist = lifted.filter((tag) => tag.category === TagCategory.ARTIST);
    expect(artist).toHaveLength(1);
    expect(isNumericTagName(artist[0].name)).toBe(false);
    expect([artist[0].name, ...(artist[0].aliases ?? [])].sort()).toEqual(
      ["1226496843208486912", "abscord 🔞", "abscord_orvus"].sort(),
    );
    // Same posts, different category: kept apart.
    expect(lifted.find((tag) => tag.name === "mind control")?.aliases).toBeUndefined();
  });

  it("shows the kept tag's own lift, not a rarer alias's, and ranks it by that", () => {
    const skewed = tagMap([
      [1, "1226496843208486912", 6, TagCategory.ARTIST], // rare in the library: huge lift
      [2, "abscord", 300, TagCategory.ARTIST], // common handle: modest lift
      [7, "other artist", 30, TagCategory.ARTIST],
    ]);
    const byPost2 = new Map<number, number[]>();
    posts(6).forEach(({ postId }) => byPost2.set(postId, [1, 2]));
    posts(8, 200).forEach(({ postId }) => byPost2.set(postId, [7]));
    const set2 = [...posts(6), ...posts(8, 200), ...posts(20, 100)];
    const lifted = liftTags(set2, byPost2, skewed, collectionShare(TOTAL_POSTS), { ...OPTIONS, minLift: 1 });
    const kept = lifted.find((tag) => tag.name === "abscord")!;
    expect(kept.aliases).toEqual(["1226496843208486912"]);
    expect(kept.tagId).toBe(2);
    // Its lift is abscord's (share 6/34 against 3% of the library), not the id's (~294x).
    expect(kept.lift).toBeCloseTo((6 / 34) / 0.03, 1);
    // Ranked by its own score: the more distinctive "other artist" now comes first.
    expect(lifted.map((tag) => tag.name)).toEqual(["other artist", "abscord"]);
  });

  it("leaves tags that only coincide on a few posts apart", () => {
    const names = liftTags(set, byPost, tags, collectionShare(TOTAL_POSTS), OPTIONS).map((tag) => tag.name);
    expect(names).toEqual(expect.arrayContaining(["rare a", "rare b"]));
  });
});

describe("isProvenanceTag", () => {
  it("flags import and source metadata but not content tags", () => {
    for (const name of [
      "hydl-import-time:2025-11-20 00:14:50.124485",
      "hydl-src-site:deviantart",
      "site:twitter",
      "tweet id:1234",
      "gelbooru id:99",
      "pixiv work:123",
      "pixiv-member-name:foo",
      "title:some title",
      "page:3",
      "filename:img.png",
    ]) {
      expect(isProvenanceTag(name), name).toBe(true);
    }
    for (const name of ["tweet hashtag:latex", "species:fox", "gimp mask", "nurse hood:no", "6+ females"]) {
      expect(isProvenanceTag(name), name).toBe(false);
    }
  });
});

describe("isTagSimilarityNoise", () => {
  it("drops provenance from tag similarity but keeps creator ids and content", () => {
    for (const name of [
      "hydl-import-time:2025-11-20 00:14:50.124485",
      "hydl-src-site:deviantart",
      "site:twitter",
      "tweet id:1234",
      "furaffinity id:99",
      "pixiv work:123",
      "pixiv-illust-id:55",
      "title:some title",
      "page:3",
      "filename:img.png",
      "url:https://example.com/a",
    ]) {
      expect(isTagSimilarityNoise(name), name).toBe(true);
    }
    for (const name of [
      // Who made it.
      "pixiv id:4455",
      "pixiv profile:someone",
      "pixiv-member-name:foo",
      "twitter-user-id:77",
      "reddit user:someone",
      // What it shows.
      "species:fox",
      "tweet hashtag:latex",
      "blue hair",
      "pixiv",
      "my pixiv id:1 lookalike",
    ]) {
      expect(isTagSimilarityNoise(name), name).toBe(false);
    }
  });
});

describe("higherShare", () => {
  it("contrasts dismissals with what is liked, so a liked tag is not reported as avoided", () => {
    const tags = tagMap([
      [1, "liked artist", 50, TagCategory.ARTIST],
      [2, "gore", 50],
    ]);
    const liked = posts(20);
    const dismissed = posts(5, 100);
    const byPost = new Map<number, number[]>();
    liked.forEach(({ postId }) => byPost.set(postId, [1]));
    dismissed.forEach(({ postId }) => byPost.set(postId, [1, 2]));

    const againstLibrary = liftTags(dismissed, byPost, tags, collectionShare(TOTAL_POSTS), OPTIONS);
    expect(againstLibrary.map((tag) => tag.name).sort()).toEqual(["gore", "liked artist"]);

    const reference = higherShare(tagShares(liked, byPost), collectionShare(TOTAL_POSTS));
    const againstLikes = liftTags(dismissed, byPost, tags, reference, OPTIONS);
    expect(againstLikes.map((tag) => tag.name)).toEqual(["gore"]);
  });

  it("falls back to the collection rate for a tag the reference lacks", () => {
    const collection = collectionShare(TOTAL_POSTS);
    const reference = higherShare({ shareByTag: new Map([[2, 0.5]]) }, collection);
    const tag = { id: 1, name: "x", category: TagCategory.GENERAL, postCount: 100 };
    expect(reference(tag)).toBe(collection(tag));
    expect(reference({ ...tag, id: 2 })).toBe(0.5);
  });
});

describe("summarizeClusters", () => {
  const dimensions = 4;
  // Cluster A (axis 0): two favorites and a heavy view; cluster B (axis 1): one favorite, videos.
  const members: TasteMember[] = [
    { postId: 1, weight: 1, kind: "favorite" },
    { postId: 2, weight: 1, kind: "favorite" },
    { postId: 3, weight: 0.35, kind: "view" },
    { postId: 4, weight: 0.5, kind: "favorite" },
    { postId: 5, weight: 0.2, kind: "view" },
  ];
  const vectors = normalizeRows(
    new Float32Array([
      1, 0.3, 0, 0,
      1, 0.05, 0, 0,
      1, 0, 0, 0,
      0, 1, 0, 0,
      0.1, 1, 0, 0,
    ]),
    dimensions,
  );
  const model = fitTasteModel(
    members,
    vectors,
    dimensions,
    { clusterCount: 2, minClusterSize: 1, maxIterations: 10 },
    1,
    normalizeRows(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]), dimensions),
  );
  const tags = tagMap([
    [10, "maid", 10],
    [20, "cosplay", 10],
  ]);
  const tagIdsByPost = new Map<number, number[]>([
    [1, [10]],
    [2, [10]],
    [3, [10]],
    [4, [20]],
    [5, [20]],
  ]);
  const isVideo = new Map([
    [4, true],
    [5, true],
  ]);

  const summaries = summarizeClusters(
    model,
    members,
    vectors,
    tagIdsByPost,
    tags,
    isVideo,
    collectionShare(TOTAL_POSTS),
    { exemplarCount: 2, tags: OPTIONS, mergeOverlap: 0.5, mergeTopTags: 5 },
  );

  it("orders clusters heaviest first with shares of the total weight", () => {
    expect(summaries).toHaveLength(2);
    expect(summaries[0].share).toBeCloseTo(2.35 / 3.05);
    expect(summaries[1].share).toBeCloseTo(0.7 / 3.05);
    expect(summaries[0]).toMatchObject({ memberCount: 3, favoriteCount: 2, videoShare: 0 });
    expect(summaries[1]).toMatchObject({ memberCount: 2, favoriteCount: 1, videoShare: 1 });
  });

  it("picks favorites nearest the centroid as exemplars before any view", () => {
    // Post 3 (a view) sits exactly on cluster A's axis but favorites come first.
    expect(summaries[0].exemplarPostIds).toEqual([2, 1]);
    expect(summaries[1].exemplarPostIds).toEqual([4, 5]);
  });

  it("maps each cluster back to its own tags", () => {
    expect(summaries[0].tags.map((tag) => tag.name)).toEqual(["maid"]);
    expect(summaries[1].tags.map((tag) => tag.name)).toEqual(["cosplay"]);
  });
});

describe("merging look-alike clusters", () => {
  const dimensions = 3;
  // Three directions; the first two carry the same tags (one theme split in two).
  const members: TasteMember[] = [1, 2, 3, 4, 5, 6].map((postId) => ({
    postId,
    weight: 1,
    kind: "favorite",
  }));
  const vectors = normalizeRows(
    new Float32Array([1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1]),
    dimensions,
  );
  const model = fitTasteModel(
    members,
    vectors,
    dimensions,
    { clusterCount: 3, minClusterSize: 1, maxIterations: 5 },
    1,
    new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
  );
  const tags = tagMap([
    [10, "maid", 10],
    [11, "apron", 10],
    [20, "mecha", 10],
  ]);
  const tagIdsByPost = new Map<number, number[]>([
    [1, [10, 11]],
    [2, [10, 11]],
    [3, [10, 11]],
    [4, [10, 11]],
    [5, [20]],
    [6, [20]],
  ]);
  const summarize = (mergeOverlap: number) =>
    summarizeClusters(model, members, vectors, tagIdsByPost, tags, new Map(), collectionShare(TOTAL_POSTS), {
      exemplarCount: 8,
      tags: OPTIONS,
      mergeOverlap,
      mergeTopTags: 5,
    });

  it("shows clusters that read the same as one theme with the combined share and members", () => {
    const merged = summarize(0.5);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ memberCount: 4, favoriteCount: 4 });
    expect(merged[0].share).toBeCloseTo(4 / 6, 3);
    expect(merged[0].exemplarPostIds.sort()).toEqual([1, 2, 3, 4]);
    expect(merged[0].tags.map((tag) => tag.name).sort()).toEqual(["apron", "maid"]);
    expect(merged[1].tags.map((tag) => tag.name)).toEqual(["mecha"]);
  });

  it("keeps every cluster when merging is off", () => {
    expect(summarize(2)).toHaveLength(3);
  });
});

describe("groupLookalikes", () => {
  it("groups transitively by Jaccard overlap and never groups empty signatures", () => {
    const groups = groupLookalikes(
      [new Set([1, 2, 3]), new Set([7]), new Set([2, 3, 4]), new Set([3, 4, 5]), new Set(), new Set()],
      0.5,
    );
    expect(groups).toEqual([[0, 2, 3], [1], [4], [5]]);
  });
});

describe("packCentroids / unpackCentroids", () => {
  it("round-trips centroids", () => {
    const model = {
      dimensions: 3,
      clusters: [
        { index: 0, centroid: new Float32Array([1, 0, 0]), memberPostIds: [], favoritePostIds: [], mass: 1 },
        { index: 1, centroid: new Float32Array([0, 0.6, 0.8]), memberPostIds: [], favoritePostIds: [], mass: 1 },
      ],
    };
    const unpacked = unpackCentroids(packCentroids(model), 3);
    expect(Array.from(unpacked ?? [])).toEqual(Array.from(new Float32Array([1, 0, 0, 0, 0.6, 0.8])));
  });

  it("reads bytes at an unaligned offset", () => {
    const source = new Float32Array([0.25, 0.5]);
    const padded = new Uint8Array(9);
    padded.set(new Uint8Array(source.buffer), 1);
    expect(Array.from(unpackCentroids(padded.subarray(1), 2) ?? [])).toEqual([0.25, 0.5]);
  });

  it("rejects bytes that are not whole rows, empty, or non-finite", () => {
    expect(unpackCentroids(new Uint8Array(12), 4)).toBeNull();
    expect(unpackCentroids(new Uint8Array(0), 4)).toBeNull();
    expect(unpackCentroids(null, 4)).toBeNull();
    expect(unpackCentroids(new Uint8Array(new Float32Array([Number.NaN]).buffer), 1)).toBeNull();
  });
});

describe("contrastRates", () => {
  const tag = (id: number, name: string) => ({ id, name, category: TagCategory.GENERAL, postCount: 100 });
  const options = { minTotal: 20, minAbsZ: 2, limit: 5 };

  it("finds tags opened far more or less often than cards in general", () => {
    // 1000 cards seen, 200 opened (20%).
    const result = contrastRates(
      [
        { tag: tag(1, "megumin"), total: 50, hits: 30 }, // 60%
        { tag: tag(2, "chastity"), total: 100, hits: 5 }, // 5%
        { tag: tag(3, "smile"), total: 300, hits: 62 }, // ~20%: no difference
        { tag: tag(4, "rare"), total: 10, hits: 10 }, // too few to say
        { tag: tag(5, "site:twitter"), total: 400, hits: 200 }, // provenance
        { tag: tag(6, "123456789"), total: 60, hits: 50 }, // numeric id
      ],
      { total: 1000, hits: 200 },
      options,
    );
    expect(result.baseRate).toBe(0.2);
    expect(result.higher.map((rate) => rate.name)).toEqual(["megumin"]);
    expect(result.higher[0]).toMatchObject({ total: 50, hits: 30, rate: 0.6 });
    expect(result.lower.map((rate) => rate.name)).toEqual(["chastity"]);
  });

  it("says nothing when the outcome never or always happens", () => {
    expect(contrastRates([{ tag: tag(1, "x"), total: 50, hits: 0 }], { total: 100, hits: 0 }, options)).toEqual({
      baseRate: 0,
      higher: [],
      lower: [],
    });
    expect(contrastRates([], { total: 0, hits: 0 }, options).higher).toEqual([]);
  });
});

describe("contrastSets", () => {
  const tags = tagMap([
    [1, "3d rendering", 50],
    [2, "sex toy", 50],
    [3, "bound", 50],
    [4, "title:batch", 50],
  ]);
  const options = { minSupport: 6, minAbsZ: 2, limit: 5 };

  it("finds what separates favorites from similar posts seen and passed over", () => {
    const favorites = posts(30).map((post) => post.postId);
    const lookalikes = posts(60, 100).map((post) => post.postId);
    const byPost = new Map<number, number[]>();
    favorites.forEach((postId, index) => byPost.set(postId, [3, 4, ...(index < 9 ? [1] : []), ...(index < 3 ? [2] : [])]));
    lookalikes.forEach((postId, index) => byPost.set(postId, [3, 4, ...(index < 36 ? [2] : [])]));

    const result = contrastSets(favorites, lookalikes, byPost, tags, options);
    expect(result.more.map((tag) => tag.name)).toEqual(["3d rendering"]);
    expect(result.more[0]).toMatchObject({ share: 0.3, otherShare: 0 });
    expect(result.less.map((tag) => tag.name)).toEqual(["sex toy"]);
    expect(result.less[0]).toMatchObject({ share: 0.1, otherShare: 0.6 });
  });

  it("returns nothing when either side is empty", () => {
    expect(contrastSets([], [1], new Map(), tags, options)).toEqual({ more: [], less: [] });
  });
});

describe("sufficiency", () => {
  it("reports progress toward a minimum", () => {
    expect(sufficiency(12, 30)).toEqual({ have: 12, need: 30, enough: false });
    expect(sufficiency(30, 30).enough).toBe(true);
  });
});

describe("summarizeClusterGroups", () => {
  it("keeps the merged cluster behind each merged summary", () => {
    const dimensions = 2;
    const members: TasteMember[] = [1, 2, 3, 4].map((postId) => ({ postId, weight: 1, kind: "favorite" }));
    const vectors = normalizeRows(new Float32Array([1, 0, 1, 0, 0.9, 0.1, 0.9, 0.1]), dimensions);
    const model = fitTasteModel(members, vectors, dimensions, { clusterCount: 2, minClusterSize: 1, maxIterations: 5 }, 1,
      normalizeRows(new Float32Array([1, 0, 0.9, 0.1]), dimensions));
    const tags = tagMap([[10, "maid", 10]]);
    const byPost = new Map<number, number[]>([[1, [10]], [2, [10]], [3, [10]], [4, [10]]]);
    const groups = summarizeClusterGroups(model, members, vectors, byPost, tags, new Map(), collectionShare(TOTAL_POSTS), {
      exemplarCount: 4, tags: OPTIONS, mergeOverlap: 0.5, mergeTopTags: 5,
    });
    expect(model.clusters).toHaveLength(2);
    expect(groups).toHaveLength(1);
    expect(groups[0].cluster.memberPostIds.sort()).toEqual([1, 2, 3, 4]);
    expect(groups[0].summary.memberCount).toBe(4);
  });
});

describe("favoriteRegion", () => {
  // Deterministic gaussian noise around one axis, like a theme's embeddings.
  function sampler(seed: number, dimensions: number) {
    let state = seed;
    const uniform = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return (state + 0.5) / 4294967296;
    };
    const gaussian = () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
    return () => {
      const vector = new Float32Array(dimensions);
      for (let dimension = 0; dimension < dimensions; dimension += 1) vector[dimension] = gaussian() * 0.04;
      vector[0] += 1;
      return normalizeRows(vector, dimensions);
    };
  }

  it("lets new posts from the theme's own distribution in (leave-one-out, no self-inclusion bias)", () => {
    const dimensions = 768;
    const draw = sampler(7, dimensions);
    const favorites = Array.from({ length: 15 }, draw);
    const vectors = new Float32Array(favorites.length * dimensions);
    favorites.forEach((vector, row) => vectors.set(vector, row * dimensions));
    const rowByPost = new Map(favorites.map((_, row) => [row + 1, row]));
    const region = favoriteRegion([...rowByPost.keys()], rowByPost, vectors, dimensions, 0.1)!;

    const fresh = Array.from({ length: 200 }, draw);
    const inside = fresh.filter((vector) => {
      let similarity = 0;
      for (let dimension = 0; dimension < dimensions; dimension += 1) similarity += vector[dimension] * region.direction[dimension];
      return similarity >= region.floor;
    }).length;
    // A 10th-percentile floor should admit roughly 90% of fresh look-alikes.
    expect(inside / fresh.length).toBeGreaterThan(0.75);

    // A post from another theme stays out.
    const other = new Float32Array(dimensions);
    other[1] = 1;
    let otherSimilarity = 0;
    for (let dimension = 0; dimension < dimensions; dimension += 1) otherSimilarity += other[dimension] * region.direction[dimension];
    expect(otherSimilarity).toBeLessThan(region.floor);
  });

  it("needs at least two favorites with vectors", () => {
    expect(favoriteRegion([1], new Map([[1, 0]]), new Float32Array([1, 0]), 2, 0.1)).toBeNull();
    expect(favoriteRegion([1, 2], new Map([[1, 0]]), new Float32Array([1, 0]), 2, 0.1)).toBeNull();
  });
});
