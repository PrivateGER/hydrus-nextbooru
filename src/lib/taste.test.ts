import { describe, expect, it } from "vitest";
import {
  allocateAcrossClusters,
  diversifyRanked,
  fitTasteModel,
  normalizeRows,
  type TasteMember,
  type TasteModel,
} from "./taste";

const DIMENSIONS = 8;

function partition(model: TasteModel): number[][] {
  return model.clusters
    .map((cluster) => [...cluster.memberPostIds].sort((left, right) => left - right))
    .sort((left, right) => left[0] - right[0]);
}

function makeMembers(count: number): TasteMember[] {
  return Array.from({ length: count }, (_, index) => ({
    postId: index + 1,
    weight: index + 1,
    kind: index % 2 === 0 ? "favorite" : "view",
  }));
}

function normalizedVectors(rows: readonly number[][]): Float32Array {
  return normalizeRows(
    new Float32Array(rows.flat()),
    rows[0]?.length ?? DIMENSIONS,
  );
}

function items(start: number, count: number): { id: number }[] {
  return Array.from({ length: count }, (_, index) => ({ id: start + index }));
}

describe("normalizeRows", () => {
  it("normalizes nonzero rows in place and preserves a zero row", () => {
    const vectors = new Float32Array([3, 4, 0, 0]);
    const returned = normalizeRows(vectors, 2);

    expect(returned).toBe(vectors);
    expect(Array.from(vectors)).toEqual([0.6000000238418579, 0.800000011920929, 0, 0]);
  });
});

describe("fitTasteModel", () => {
  it("weights centroids by member weight so a weak view barely moves a favorite's centroid", () => {
    // One cluster (K=1): a favorite at e1 and a member at e2. With equal
    // weights the centroid is the 45° bisector; with the e2 member at view
    // weight 0.1 the centroid stays close to e1.
    const vectors = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
    ]);
    const config = { clusterCount: 1, minClusterSize: 1, maxIterations: 10 };
    const equal = fitTasteModel(
      [{ postId: 1, weight: 1, kind: "favorite" }, { postId: 2, weight: 1, kind: "favorite" }],
      vectors, DIMENSIONS, config, 1
    );
    const weak = fitTasteModel(
      [{ postId: 1, weight: 1, kind: "favorite" }, { postId: 2, weight: 0.1, kind: "view" }],
      vectors, DIMENSIONS, config, 1
    );
    expect(equal.clusters[0].centroid[0]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(equal.clusters[0].centroid[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(weak.clusters[0].centroid[0]).toBeCloseTo(1 / Math.hypot(1, 0.1), 5);
    expect(weak.clusters[0].centroid[1]).toBeCloseTo(0.1 / Math.hypot(1, 0.1), 5);
    // Mass still counts every member's weight; the view is a weak member, not excluded.
    expect(weak.clusters[0].mass).toBeCloseTo(1.1, 10);
    expect(weak.clusters[0].favoritePostIds).toEqual([1]);
  });

  it("deterministically recovers three well-separated partitions in D=8", () => {
    const members = makeMembers(12);
    const vectors = normalizedVectors([
      [1, 0.08, 0, 0, 0, 0, 0, 0],
      [1, -0.06, 0.02, 0, 0, 0, 0, 0],
      [1, 0.03, -0.04, 0, 0, 0, 0, 0],
      [1, -0.02, 0.06, 0, 0, 0, 0, 0],
      [0.04, 1, 0, 0, 0, 0, 0, 0],
      [-0.05, 1, 0.03, 0, 0, 0, 0, 0],
      [0.02, 1, -0.05, 0, 0, 0, 0, 0],
      [-0.03, 1, 0.06, 0, 0, 0, 0, 0],
      [0.03, 0, 1, 0, 0, 0, 0, 0],
      [-0.04, 0.02, 1, 0, 0, 0, 0, 0],
      [0.05, -0.03, 1, 0, 0, 0, 0, 0],
      [-0.02, 0.05, 1, 0, 0, 0, 0, 0],
    ]);
    const config = { clusterCount: 3, minClusterSize: 2, maxIterations: 30 };

    const first = fitTasteModel(members, vectors, DIMENSIONS, config, 4);
    const repeated = fitTasteModel(members, vectors, DIMENSIONS, config, 4);
    const otherSeed = fitTasteModel(members, vectors, DIMENSIONS, config, 91);
    const expected = [
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
    ];

    expect(partition(first)).toEqual(expected);
    expect(repeated).toEqual(first);
    expect(partition(otherSeed)).toEqual(expected);
    expect(first.clusters.map((cluster) => cluster.index)).toEqual([0, 1, 2]);
  });

  it("uses a correctly sized converged warm start without changing it in one iteration", () => {
    const members = makeMembers(4);
    const vectors = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
    ]);
    const warmStart = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
    ]);

    const model = fitTasteModel(
      members,
      vectors,
      DIMENSIONS,
      { clusterCount: 2, minClusterSize: 1, maxIterations: 1 },
      1,
      warmStart,
    );

    expect(partition(model)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(Array.from(model.clusters[0].centroid)).toEqual(
      Array.from(warmStart.slice(0, DIMENSIONS)),
    );
    expect(Array.from(model.clusters[1].centroid)).toEqual(
      Array.from(warmStart.slice(DIMENSIONS)),
    );
  });

  it("uses a partial warm start and seeds the remaining centroids from unused rows", () => {
    const members = makeMembers(4);
    const vectors = normalizedVectors([
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ]);
    const warmStart = normalizedVectors([
      [1, 0],
      [0, 1],
    ]);

    const model = fitTasteModel(
      members,
      vectors,
      2,
      { clusterCount: 4, minClusterSize: 1, maxIterations: 1 },
      11,
      warmStart,
    );

    expect(partition(model)).toEqual([[1], [2], [3], [4]]);
    expect(Array.from(model.clusters[0].centroid)).toEqual([1, 0]);
    expect(Array.from(model.clusters[1].centroid)).toEqual([0, 1]);
  });

  it("ignores malformed warm starts and exactly matches cold seeding", () => {
    const members = makeMembers(4);
    const vectors = normalizedVectors([
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ]);
    const config = { clusterCount: 3, minClusterSize: 1, maxIterations: 1 };
    const cold = fitTasteModel(members, vectors, 2, config, 17);
    const malformed = [
      new Float32Array([1, 0, 1]),
      new Float32Array(vectors),
      new Float32Array(),
    ];

    for (const warmStart of malformed) {
      expect(fitTasteModel(members, vectors, 2, config, 17, warmStart)).toEqual(
        cold,
      );
    }
  });

  it("seeds distinct member rows when K equals N", () => {
    const members = makeMembers(4);
    const vectors = normalizedVectors([
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ]);

    const model = fitTasteModel(
      members,
      vectors,
      2,
      { clusterCount: 4, minClusterSize: 1, maxIterations: 1 },
      23,
    );

    expect(partition(model)).toEqual([[1], [2], [3], [4]]);
  });

  it("stops early without changing a converged result", () => {
    const members = makeMembers(4);
    const vectors = normalizedVectors([
      [1, 0],
      [1, 0],
      [0, 1],
      [0, 1],
    ]);
    const warmStart = normalizedVectors([
      [1, 0],
      [0, 1],
    ]);

    const oneIteration = fitTasteModel(
      members,
      vectors,
      2,
      { clusterCount: 2, minClusterSize: 1, maxIterations: 1 },
      3,
      warmStart,
    );
    const fiftyIterations = fitTasteModel(
      members,
      vectors,
      2,
      { clusterCount: 2, minClusterSize: 1, maxIterations: 50 },
      3,
      warmStart,
    );

    expect(fiftyIterations).toEqual(oneIteration);
  });

  it("merges a lone outlier into its nearest sufficiently large cluster", () => {
    const members = makeMembers(7);
    const vectors = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [1, 0.04, 0, 0, 0, 0, 0, 0],
      [1, -0.04, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
      [0.04, 1, 0, 0, 0, 0, 0, 0],
      [-0.04, 1, 0, 0, 0, 0, 0, 0],
      [0.8, 0, 0.6, 0, 0, 0, 0, 0],
    ]);
    const warmStart = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
      [0.8, 0, 0.6, 0, 0, 0, 0, 0],
    ]);

    const model = fitTasteModel(
      members,
      vectors,
      DIMENSIONS,
      { clusterCount: 3, minClusterSize: 2, maxIterations: 10 },
      3,
      warmStart,
    );

    expect(partition(model)).toEqual([
      [1, 2, 3, 7],
      [4, 5, 6],
    ]);
    expect(model.clusters.reduce((sum, cluster) => sum + cluster.mass, 0)).toBe(28);
    expect(
      model.clusters.flatMap((cluster) => cluster.favoritePostIds).sort((a, b) => a - b),
    ).toEqual([1, 3, 5, 7]);
  });

  it("keeps the largest cluster and reassigns everyone when all clusters are tiny", () => {
    const members = makeMembers(3);
    const vectors = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
      [0, 0, 1, 0, 0, 0, 0, 0],
    ]);

    const model = fitTasteModel(
      members,
      vectors,
      DIMENSIONS,
      { clusterCount: 3, minClusterSize: 2, maxIterations: 1 },
      8,
      new Float32Array(vectors),
    );

    expect(model.clusters).toHaveLength(1);
    expect(model.clusters[0].memberPostIds).toEqual([1, 2, 3]);
    expect(model.clusters[0].index).toBe(0);
  });

  it("caps K at the member count and returns an empty model for no members", () => {
    const members = makeMembers(2);
    const vectors = normalizedVectors([
      [1, 0, 0, 0, 0, 0, 0, 0],
      [0, 1, 0, 0, 0, 0, 0, 0],
    ]);

    const capped = fitTasteModel(
      members,
      vectors,
      DIMENSIONS,
      { clusterCount: 20, minClusterSize: 1, maxIterations: 2 },
      5,
    );
    const empty = fitTasteModel(
      [],
      new Float32Array(),
      DIMENSIONS,
      { clusterCount: 3, minClusterSize: 1, maxIterations: 2 },
      5,
    );

    expect(capped.clusters).toHaveLength(2);
    expect(partition(capped)).toEqual([[1], [2]]);
    expect(empty).toEqual({ clusters: [], dimensions: DIMENSIONS });
  });
});

describe("allocateAcrossClusters", () => {
  it("skips items sharing a taken dedupe key and fills the slot with the next candidate", () => {
    // Cluster A's second item is a perceptual duplicate of its first; cluster
    // B's first item duplicates A's first. Both are skipped in place, so the
    // page still fills to 4 from ranked successors.
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 4)],
        [1, items(10, 4)],
      ]),
      new Map([[0, 1], [1, 1]]),
      new Map(),
      { pageSize: 4, pageCount: 1, floorShare: 0 },
      new Map([[1, "same"], [2, "same"], [10, "same"]])
    );
    expect(allocated.map(({ item }) => item.id)).toEqual([1, 11, 3, 12]);
  });

  it("uses proportional quotas that sum to the page size on every page", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 20)],
        [1, items(101, 20)],
      ]),
      new Map([
        [0, 3],
        [1, 1],
      ]),
      new Map(),
      { pageSize: 8, pageCount: 2, floorShare: 0.02 },
    );

    expect(allocated).toHaveLength(16);
    for (let page = 0; page < 2; page += 1) {
      const pageItems = allocated.slice(page * 8, (page + 1) * 8);
      expect(pageItems).toHaveLength(8);
      expect(pageItems.filter((entry) => entry.cluster === 0)).toHaveLength(6);
      expect(pageItems.filter((entry) => entry.cluster === 1)).toHaveLength(2);
    }
  });

  it("gives a 0.5%-mass cluster at least one slot on a 48-item page", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 60)],
        [1, items(101, 60)],
      ]),
      new Map([
        [0, 995],
        [1, 5],
      ]),
      new Map(),
      { pageSize: 48, pageCount: 1, floorShare: 0.02 },
    );

    expect(allocated).toHaveLength(48);
    expect(allocated.filter((entry) => entry.cluster === 1).length).toBeGreaterThanOrEqual(1);
  });

  it("deduplicates groups across cluster lists and transfers a dry cluster's slots", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, [{ id: 1 }]],
        [1, [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }, { id: 7 }]],
      ]),
      new Map([
        [0, 1],
        [1, 1],
      ]),
      new Map([
        [1, [50]],
        [2, [50]],
      ]),
      { pageSize: 6, pageCount: 1, floorShare: 0 },
    );

    expect(allocated).toHaveLength(6);
    expect(allocated.filter((entry) => entry.cluster === 0)).toHaveLength(1);
    expect(allocated.filter((entry) => entry.cluster === 1)).toHaveLength(5);
    expect(allocated.map((entry) => entry.item.id)).toContain(1);
    expect(allocated.map((entry) => entry.item.id)).not.toContain(2);
  });

  it("round-robins equal-mass clusters and honors the total page cap", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 20)],
        [1, items(101, 20)],
      ]),
      new Map([
        [0, 1],
        [1, 1],
      ]),
      new Map(),
      { pageSize: 6, pageCount: 2, floorShare: 0 },
    );

    expect(allocated.map((entry) => entry.cluster)).toEqual([
      0, 1, 0, 1, 0, 1,
      0, 1, 0, 1, 0, 1,
    ]);
    expect(allocated.length).toBeLessThanOrEqual(12);
  });

  it("breaks equal largest-remainder fractions by mass and then cluster index", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 10)],
        [1, items(101, 10)],
        [2, items(201, 10)],
        [3, items(301, 10)],
      ]),
      new Map([
        [0, 5],
        [1, 2],
        [2, 2],
        [3, 3],
      ]),
      new Map(),
      { pageSize: 4, pageCount: 1, floorShare: 0 },
    );
    expect(
      [0, 1, 2, 3].map(
        (cluster) =>
          allocated.filter((entry) => entry.cluster === cluster).length,
      ),
    ).toEqual([2, 1, 0, 1]);
  });

  it("gives every cluster with candidates a slot per page beside one dominant cluster", () => {
    // Fifteen floored clusters: each rounds down to 0 and only eleven
    // remainder slots exist, so rounding alone leaves four without a place.
    const ranked = new Map(
      Array.from({ length: 16 }, (_, cluster) => [cluster, items(cluster * 1000 + 1, 100)]),
    );
    // Cluster 7 has mass but nothing to show; it must not take a slot.
    ranked.set(7, []);
    const masses = new Map(
      Array.from({ length: 16 }, (_, cluster) => [cluster, cluster === 0 ? 1000 : 1]),
    );

    const allocated = allocateAcrossClusters(ranked, masses, new Map(), {
      pageSize: 48,
      pageCount: 2,
      floorShare: 0.02,
    });

    expect(allocated).toHaveLength(96);
    for (const page of [allocated.slice(0, 48), allocated.slice(48)]) {
      const perCluster = new Map<number, number>();
      for (const entry of page) perCluster.set(entry.cluster, (perCluster.get(entry.cluster) ?? 0) + 1);
      expect([...perCluster.keys()].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 16 }, (_, cluster) => cluster).filter((cluster) => cluster !== 7),
      );
      // The slots came out of the dominant cluster's share, one each.
      for (let cluster = 1; cluster < 16; cluster += 1) {
        if (cluster !== 7) expect(perCluster.get(cluster)).toBe(1);
      }
      expect(perCluster.get(0)).toBe(34);
    }
  });

  it("counts only clusters with candidates against the page when reserving slots", () => {
    // Six clusters on a four-slot page, but only three have anything to show.
    const ranked = new Map<number, { id: number }[]>([
      [0, items(1, 20)],
      [1, []],
      [2, items(2001, 20)],
      [3, []],
      [4, items(4001, 20)],
      [5, []],
    ]);
    const masses = new Map([
      [0, 1000],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 1],
    ]);

    const allocated = allocateAcrossClusters(ranked, masses, new Map(), {
      pageSize: 4,
      pageCount: 1,
      floorShare: 0.02,
    });

    expect(allocated.map((entry) => entry.cluster).sort()).toEqual([0, 0, 2, 4]);
  });

  it("takes a slot from a cluster with nothing to show before leaving one with candidates out", () => {
    // Six equal clusters on a four-slot page: rounding seats clusters 0-3,
    // but only 0, 4 and 5 have candidates. No cluster holds two slots.
    const ranked = new Map<number, { id: number }[]>([
      [0, items(1, 20)],
      [1, []],
      [2, []],
      [3, []],
      [4, items(4001, 20)],
      [5, items(5001, 20)],
    ]);
    const masses = new Map(Array.from({ length: 6 }, (_, cluster) => [cluster, 1]));

    const allocated = allocateAcrossClusters(ranked, masses, new Map(), {
      pageSize: 4,
      pageCount: 3,
      floorShare: 0.02,
    });

    expect(allocated).toHaveLength(12);
    for (let page = 0; page < 3; page += 1) {
      const clusters = allocated.slice(page * 4, page * 4 + 4).map((entry) => entry.cluster);
      expect([...new Set(clusters)].sort()).toEqual([0, 4, 5]);
    }
  });

  it("lays quotas out per page when pages differ in size", () => {
    const ranked = new Map(
      Array.from({ length: 4 }, (_, cluster) => [cluster, items(cluster * 1000 + 1, 100)]),
    );
    const masses = new Map([
      [0, 100],
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
    const pageSizes = [6, 6, 7, 8];

    const allocated = allocateAcrossClusters(ranked, masses, new Map(), {
      pageSize: 8,
      pageCount: 5,
      pageSizes,
      floorShare: 0.02,
    });

    // Four listed pages and a fifth at the default size.
    expect(allocated).toHaveLength(6 + 6 + 7 + 8 + 8);
    let start = 0;
    for (const size of [...pageSizes, 8]) {
      const page = allocated.slice(start, start + size);
      start += size;
      expect(new Set(page.map((entry) => entry.cluster)).size).toBe(4);
      // The dominant cluster gets what the three single slots leave.
      expect(page.filter((entry) => entry.cluster === 0)).toHaveLength(size - 3);
    }
    expect(new Set(allocated.map((entry) => entry.item.id)).size).toBe(allocated.length);
  });

  it("leaves quotas alone without a floor", () => {
    const ranked = new Map(
      Array.from({ length: 16 }, (_, cluster) => [cluster, items(cluster * 1000 + 1, 100)]),
    );
    const masses = new Map(
      Array.from({ length: 16 }, (_, cluster) => [cluster, cluster === 0 ? 1000 : 1]),
    );

    const allocated = allocateAcrossClusters(ranked, masses, new Map(), {
      pageSize: 48,
      pageCount: 1,
      floorShare: 0,
    });

    // Purely proportional: 47.3 slots to the dominant cluster, whose remainder also wins the last one.
    expect(allocated.filter((entry) => entry.cluster === 0)).toHaveLength(48);
  });

  it("renormalizes floors across many tiny clusters to one page", () => {
    const clusterCount = 100;
    const ranked = new Map(
      Array.from({ length: clusterCount }, (_, cluster) => [
        cluster,
        items(cluster * 1000 + 1, 60),
      ]),
    );
    const masses = new Map(
      Array.from({ length: clusterCount }, (_, cluster) => [
        cluster,
        cluster === 0 ? 10_000 : 1,
      ]),
    );

    const allocated = allocateAcrossClusters(
      ranked,
      masses,
      new Map(),
      { pageSize: 48, pageCount: 1, floorShare: 0.02 },
    );

    expect(allocated).toHaveLength(48);
    expect(new Set(allocated.map((entry) => entry.item.id))).toHaveLength(48);
  });

  it("redistributes a cluster's exhausted quota on later pages", () => {
    const allocated = allocateAcrossClusters(
      new Map([
        [0, items(1, 2)],
        [1, items(101, 10)],
      ]),
      new Map([
        [0, 1],
        [1, 1],
      ]),
      new Map(),
      { pageSize: 4, pageCount: 2, floorShare: 0 },
    );

    expect(allocated).toHaveLength(8);
    expect(
      allocated.slice(0, 4).filter((entry) => entry.cluster === 0),
    ).toHaveLength(2);
    expect(
      allocated.slice(4, 8).filter((entry) => entry.cluster === 1),
    ).toHaveLength(4);
  });
});

describe("diversifyRanked", () => {
  const unit = (values: number[]) => normalizeRows(new Float32Array(values), values.length);
  const vectorById = new Map([
    [1, unit([1, 0])],
    [2, unit([0.999, 0.04])],
    [3, unit([0, 1])],
    [4, unit([0.998, 0.06])],
  ]);
  const ranked = [
    { id: 1, score: 0.9 },
    { id: 2, score: 0.89 },
    { id: 4, score: 0.88 },
    { id: 3, score: 0.6 },
  ];

  it("moves a distinct item ahead of near-twins of an earlier pick", () => {
    const before = structuredClone(ranked);
    const result = diversifyRanked(ranked, vectorById, { lambda: 0.7, depth: 10 });

    expect(result.map((item) => item.id)).toEqual([1, 3, 2, 4]);
    expect(ranked).toEqual(before);
  });

  it("keeps relevance order at lambda 1 and beyond the configured depth", () => {
    expect(
      diversifyRanked(ranked, vectorById, { lambda: 1, depth: 10 }).map((item) => item.id),
    ).toEqual([1, 2, 4, 3]);
    // Depth 2 reorders two picks; the remainder stays relevance-ordered.
    expect(
      diversifyRanked(ranked, vectorById, { lambda: 0.7, depth: 2 }).map((item) => item.id),
    ).toEqual([1, 3, 2, 4]);
    expect(
      diversifyRanked(
        [...ranked, { id: 5, score: 0.5 }, { id: 6, score: 0.4 }],
        new Map([...vectorById, [5, unit([1, 0])], [6, unit([0, 1])]]),
        { lambda: 0.7, depth: 2 },
      ).map((item) => item.id),
    ).toEqual([1, 3, 2, 4, 5, 6]);
  });

  it("applies the similarity mapping and never penalizes an item without a vector", () => {
    // With similarity rescaled to zero nothing is penalized: relevance order.
    expect(
      diversifyRanked(ranked, vectorById, {
        lambda: 0.7,
        depth: 10,
        similarity: () => 0,
      }).map((item) => item.id),
    ).toEqual([1, 2, 4, 3]);
    // Post 2 has no vector: it keeps its relevance value and stays second.
    const withoutTwo = new Map(vectorById);
    withoutTwo.delete(2);
    expect(
      diversifyRanked(ranked, withoutTwo, { lambda: 0.7, depth: 10 }).map((item) => item.id),
    ).toEqual([1, 2, 3, 4]);
  });

  it("is unaffected by the scale of the scores", () => {
    const scaled = ranked.map((item) => ({ ...item, score: item.score * 40 }));
    expect(
      diversifyRanked(scaled, vectorById, { lambda: 0.7, depth: 10 }).map((item) => item.id),
    ).toEqual([1, 3, 2, 4]);
  });

  it("returns every item exactly once", () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, score: 1 - index / 100 }));
    const vectors = new Map(
      many.map((item) => [item.id, unit([Math.cos(item.id), Math.sin(item.id), item.id % 3])]),
    );
    const result = diversifyRanked(many, vectors, { lambda: 0.5, depth: 25 });
    expect(result).toHaveLength(40);
    expect(new Set(result.map((item) => item.id)).size).toBe(40);
  });
});
