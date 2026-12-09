import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { SourceType, TagCategory } from '@/generated/prisma/client';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from './setup';
import { setTestPrisma } from '@/lib/db';
import { createGroup, createPostWithTags } from './factories';
import { upsertCompleteEmbedding } from '@/lib/embeddings/store';
import { getLatestTasteProfile, refreshTasteProfile } from '@/lib/taste-profile';
import * as tasteRoute from '@/app/api/feed/taste/route';

const DIMENSIONS = 768;
const EMBEDDING_CONFIG = {
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'google/gemini-embedding-2-preview',
  dimensions: DIMENSIONS,
  imageMaxResolution: 1024,
  videoEnabled: false,
};
const DAY_MS = 86_400_000;

// Members of one group share a direction exactly: with fewer members than
// clusters, k-means would otherwise give each its own singleton cluster.
function axis(index: number): number[] {
  const vector = Array.from({ length: DIMENSIONS }, () => 0);
  vector[index] = 1;
  return vector;
}

async function embed(postId: number, vector: number[]) {
  await upsertCompleteEmbedding({
    postId,
    config: EMBEDDING_CONFIG,
    embedding: vector,
    sourceWidth: 100,
    sourceHeight: 100,
    processedWidth: 100,
    processedHeight: 100,
  });
}

async function enableEmbeddings() {
  await getTestPrisma().settings.createMany({
    data: [
      { key: 'openrouter.apiKey', value: 'sk-or-v1-test' },
      { key: 'openrouter.embedding.model', value: EMBEDDING_CONFIG.model },
      { key: 'openrouter.embedding.dimensions', value: String(DIMENSIONS) },
      { key: 'openrouter.embedding.imageMaxResolution', value: String(EMBEDDING_CONFIG.imageMaxResolution) },
    ],
  });
}

/**
 * Two visual groups of favorites: four recent maid illustrations by one
 * artist (axis 0) and four older cosplay videos (axis 1), plus a library of
 * unrelated posts and `dismissalCount` dismissals that share the liked
 * "liked everywhere" tag but also carry "gore".
 */
async function seedLibrary(dismissalCount = 10) {
  const prisma = getTestPrisma();
  const now = Date.now();
  const illustrations = [];
  for (let i = 0; i < 4; i++) {
    illustrations.push(
      await createPostWithTags(prisma, ['maid', 'liked everywhere', { name: 'artist alpha', category: TagCategory.ARTIST }])
    );
  }
  const videos = [];
  for (let i = 0; i < 4; i++) {
    videos.push(
      await createPostWithTags(prisma, ['cosplay', 'liked everywhere'], { mimeType: 'video/mp4', extension: '.mp4' })
    );
  }
  const filler = [];
  for (let i = 0; i < 40; i++) {
    filler.push(await createPostWithTags(prisma, ['scenery', i < 2 ? 'maid' : 'landscape']));
  }
  const dismissed = [];
  for (let i = 0; i < dismissalCount; i++) {
    dismissed.push(await createPostWithTags(prisma, ['liked everywhere', 'gore']));
  }

  for (const post of illustrations) await embed(post.id, axis(0));
  for (const post of videos) await embed(post.id, axis(1));

  await prisma.favorite.createMany({
    data: [
      ...illustrations.map((post, index) => ({ postId: post.id, favoritedAt: new Date(now - index * 1000) })),
      ...videos.map((post, index) => ({ postId: post.id, favoritedAt: new Date(now - 200 * DAY_MS - index * 1000) })),
    ],
  });
  await prisma.feedDismissal.createMany({ data: dismissed.map((post) => ({ postId: post.id })) });
  return { illustrations, videos, filler, dismissed };
}

describe('taste profile (Integration)', () => {
  beforeAll(async () => {
    const { prisma } = await setupTestDatabase();
    setTestPrisma(prisma);
  });

  afterAll(async () => {
    setTestPrisma(null);
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it('maps each visual cluster back to its own tags and example posts', async () => {
    const { illustrations, videos } = await seedLibrary();
    await enableEmbeddings();

    const result = await refreshTasteProfile();
    expect(result.status).toBe('computed');
    const snapshot = await getLatestTasteProfile();
    expect(snapshot).not.toBeNull();
    const data = snapshot!.data;

    expect(data).toMatchObject({ memberCount: 8, favoriteCount: 8, viewCount: 0, embeddedCount: 8, dismissalCount: 10 });
    expect(data.clusters).toHaveLength(2);

    // Recent favorites weigh more, so the illustrations come first.
    const [first, second] = data.clusters;
    expect(first.share).toBeGreaterThan(second.share);
    expect(first.share + second.share).toBeCloseTo(1);
    expect(first.exemplarPostIds.sort()).toEqual(illustrations.map((post) => post.id).sort());
    expect(second.exemplarPostIds.sort()).toEqual(videos.map((post) => post.id).sort());
    expect(first.tags.map((tag) => tag.name)).toEqual(expect.arrayContaining(['artist alpha', 'maid']));
    expect(first.tags.map((tag) => tag.name)).not.toContain('cosplay');
    expect(second.tags.map((tag) => tag.name)).toContain('cosplay');
    expect(first.videoShare).toBe(0);
    expect(second.videoShare).toBe(1);

    const overall = data.overall.map((tag) => tag.name);
    expect(overall).toEqual(expect.arrayContaining(['artist alpha', 'maid', 'cosplay']));
    expect(overall).not.toContain('scenery');
    expect(data.overall.find((tag) => tag.name === 'artist alpha')?.category).toBe(TagCategory.ARTIST);

    // "liked everywhere" is on every dismissal but also on every favorite.
    expect(data.avoided.map((tag) => tag.name)).toEqual(['gore']);
  });

  it('names nothing as avoided from too few dismissals', async () => {
    await seedLibrary(3);
    await refreshTasteProfile();
    const data = (await getLatestTasteProfile())!.data;
    expect(data.dismissalCount).toBe(3);
    expect(data.avoided).toEqual([]);
  });

  it('skips recomputing while favorites and dismissals are unchanged, and recomputes when they change', async () => {
    const { filler } = await seedLibrary();
    await enableEmbeddings();

    expect((await refreshTasteProfile()).status).toBe('computed');
    expect((await refreshTasteProfile()).status).toBe('fresh');

    await getTestPrisma().favorite.create({ data: { postId: filler[10].id } });
    expect((await refreshTasteProfile()).status).toBe('computed');
    expect((await getLatestTasteProfile())!.data.favoriteCount).toBe(9);

    expect((await refreshTasteProfile({ force: true })).status).toBe('computed');
    expect(await getTestPrisma().tasteProfile.count()).toBe(3);
  });

  it('reproduces the same clusters on a forced refresh (warm start from stored centroids)', async () => {
    await seedLibrary();
    await enableEmbeddings();

    await refreshTasteProfile();
    const first = await getLatestTasteProfile();
    await refreshTasteProfile({ force: true });
    const second = await getLatestTasteProfile();

    // Same partition, examples and tags; weights drift by the milliseconds between runs.
    const shape = (data: NonNullable<typeof first>['data']) =>
      data.clusters.map((cluster) => ({
        exemplars: [...cluster.exemplarPostIds].sort(),
        tags: cluster.tags.map((tag) => tag.name),
      }));
    expect(shape(second!.data)).toEqual(shape(first!.data));
    const rows = await getTestPrisma().tasteProfile.findMany({ select: { centroids: true, embeddingKey: true } });
    expect(rows.every((row) => row.centroids !== null && row.centroids.byteLength === 2 * DIMENSIONS * 4)).toBe(true);
    expect(rows[0].embeddingKey).toContain(EMBEDDING_CONFIG.model);
  });

  it('still reports tags without embeddings, with no clusters', async () => {
    await seedLibrary();

    await refreshTasteProfile();
    const data = (await getLatestTasteProfile())!.data;

    expect(data.clusters).toEqual([]);
    expect(data.embeddedCount).toBe(0);
    expect(data.overall.map((tag) => tag.name)).toEqual(expect.arrayContaining(['maid', 'cosplay']));
  });

  it('shares one computation between concurrent refreshes', async () => {
    await seedLibrary();
    const first = refreshTasteProfile({ force: true });
    const second = refreshTasteProfile({ force: true });
    expect(second).toBe(first);
    await first;
    expect(await getTestPrisma().tasteProfile.count()).toBe(1);
  });

  it('stores an empty profile when there are no favorites', async () => {
    await refreshTasteProfile();
    const data = (await getLatestTasteProfile())!.data;
    expect(data).toMatchObject({ memberCount: 0, clusters: [], overall: [], avoided: [] });
  });

  describe('engagement sections', () => {
    /** n posts in one statement, tagged by `tagsFor(i)` (1-based), returning their ids in order. */
    async function bulkPosts(n: number, tagsFor: (i: number) => string[]) {
      const prisma = getTestPrisma();
      const ids: number[] = [];
      for (let i = 1; i <= n; i++) ids.push((await createPostWithTags(prisma, tagsFor(i))).id);
      return ids;
    }

    it('shows progress instead of results while there is too little engagement data', async () => {
      await seedLibrary();
      await refreshTasteProfile();
      const data = (await getLatestTasteProfile())!.data;
      expect(data.opens).toMatchObject({ seen: { have: 0, enough: false }, opened: { have: 0, enough: false }, higher: [], lower: [] });
      expect(data.attention).toMatchObject({ measured: { have: 0, enough: false }, higher: [], lower: [] });
    });

    it('finds tags opened more or less often than the cards seen around them', async () => {
      const prisma = getTestPrisma();
      // 400 cards seen. megumin: 40 of 60 opened; chastity: 3 of 100; the rest 37 of 240 (20% overall).
      const ids = await bulkPosts(400, (i) => ['smile', ...(i <= 60 ? ['megumin'] : i <= 160 ? ['chastity'] : [])]);
      await prisma.favorite.create({ data: { postId: ids[0] } });
      await prisma.postImpression.createMany({ data: ids.map((postId) => ({ postId, surface: 'GALLERY' })) });
      const opened = [...ids.slice(0, 40), ...ids.slice(60, 63), ...ids.slice(160, 197)];
      await prisma.postView.createMany({ data: opened.map((postId) => ({ postId })) });
      // Paged-only arrivals are not opens.
      await prisma.postView.createMany({ data: ids.slice(300, 340).map((postId) => ({ postId, viewCount: 0, pagedViewCount: 1 })) });

      await refreshTasteProfile({ force: true });
      const { opens } = (await getLatestTasteProfile())!.data;
      expect(opens.seen).toMatchObject({ have: 400, enough: true });
      expect(opens.opened).toMatchObject({ have: 80, enough: true });
      expect(opens.baseRate).toBe(0.2);
      expect(opens.higher.map((rate) => rate.name)).toEqual(['megumin']);
      expect(opens.higher[0]).toMatchObject({ total: 60, hits: 40 });
      expect(opens.lower.map((rate) => rate.name)).toEqual(['chastity']);
    }, 120_000);

    it('finds tags that get long looks, counting only deliberate visits', async () => {
      const prisma = getTestPrisma();
      // 300 opened posts with measured visits. Long looks (>= 10 s): 50 of 60 "encased", 20 of 240 others.
      const ids = await bulkPosts(300, (i) => ['latex', ...(i <= 60 ? ['encased'] : [])]);
      await prisma.favorite.create({ data: { postId: ids[0] } });
      await prisma.postView.createMany({
        data: ids.map((postId, index) => {
          const long = index < 50 || (index >= 60 && index < 80);
          return { postId, viewCount: 1, dwellVisits: 1, dwellMs: long ? 20_000 : 2_000, maxDwellMs: long ? 20_000 : 2_000 };
        }),
      });
      // A paged visit with a long look is not a deliberate visit: excluded from the population.
      const paged = await bulkPosts(30, () => ['encased']);
      await prisma.postView.createMany({
        data: paged.map((postId) => ({ postId, viewCount: 0, pagedViewCount: 1, dwellVisits: 1, pagedDwellVisits: 1, dwellMs: 30_000, pagedDwellMs: 30_000 })),
      });

      await refreshTasteProfile({ force: true });
      const { attention } = (await getLatestTasteProfile())!.data;
      expect(attention.measured).toMatchObject({ have: 300, enough: true });
      expect(attention.longLooks).toMatchObject({ have: 70, enough: true });
      expect(attention.higher.map((rate) => rate.name)).toEqual(['encased']);
      expect(attention.higher[0]).toMatchObject({ total: 60, hits: 50 });
    }, 120_000);

    it('judges a long look per deliberate visit: summed short video visits or paged playback are not one', async () => {
      const prisma = getTestPrisma();
      // 300 deliberately opened posts. 30 "encased" ones get real long looks (20 s per visit).
      const ids = await bulkPosts(300, (i) => ['latex', ...(i <= 60 ? ['encased'] : [])]);
      await prisma.favorite.create({ data: { postId: ids[0] } });
      await prisma.postView.createMany({
        data: ids.map((postId, index) => {
          if (index < 30) return { postId, dwellVisits: 1, dwellMs: 20_000 };
          if (index >= 60 && index < 90) {
            // Five 2 s video visits: 10 s of video in total, never a long look in one visit.
            return { postId, viewCount: 5, dwellVisits: 5, dwellMs: 10_000, videoWatchedMs: 10_000 };
          }
          if (index >= 90 && index < 110) {
            // One short deliberate visit, plus 30 s of video played while paging past it later.
            return { postId, dwellVisits: 2, dwellMs: 32_000, pagedViewCount: 1, pagedDwellVisits: 1, pagedDwellMs: 30_000, videoWatchedMs: 30_000 };
          }
          return { postId, dwellVisits: 1, dwellMs: 2_000 };
        }),
      });

      await refreshTasteProfile({ force: true });
      const { attention } = (await getLatestTasteProfile())!.data;
      expect(attention.measured).toMatchObject({ have: 300, enough: true });
      expect(attention.longLooks).toMatchObject({ have: 30, enough: true });
    }, 120_000);

    it('finds seen look-alikes even when more than a neighbour page of favorites lies closer', async () => {
      const prisma = getTestPrisma();
      await enableEmbeddings();
      const near = (jitter: number) => {
        const vector = axis(0);
        vector[3] = jitter;
        return vector;
      };
      // The rest of the library (other content), so "maid" is distinctive and the theme's
      // k-means slices merge into one theme instead of 16 untagged ones.
      await prisma.post.createMany({
        data: Array.from({ length: 1500 }, (_, index) => ({
          hash: (index + 1).toString(16).padStart(64, '0'),
          hydrusFileId: 900_000 + index,
          mimeType: 'image/png',
          extension: '.png',
          fileSize: 1,
          width: 1,
          height: 1,
          importedAt: new Date(),
        })),
      });
      // 400 favorites spread over jitter 0..0.05 around their mean (0.025); 40 seen look-alikes at
      // 0.040..0.044, inside the region (the favorites' floor sits ~0.0225 from the mean) but
      // behind ~320 closer favorites: more than a 300-post neighbour page.
      const favorites = await bulkPosts(400, () => ['maid']);
      for (const [index, id] of favorites.entries()) await embed(id, near((index / 400) * 0.05));
      await prisma.favorite.createMany({ data: favorites.map((postId) => ({ postId })) });
      const lookalikes = await bulkPosts(40, () => ['maid']);
      for (const [index, id] of lookalikes.entries()) await embed(id, near(0.04 + index / 10_000));
      await prisma.postImpression.createMany({ data: lookalikes.map((postId) => ({ postId, surface: 'GALLERY' })) });

      await refreshTasteProfile({ force: true });
      const { clusters } = (await getLatestTasteProfile())!.data;
      expect(clusters).toHaveLength(1);
      expect(clusters[0].favoriteCount).toBe(400);
      expect(clusters[0].contrast?.seen).toMatchObject({ have: 40, enough: true });
    }, 300_000);

    it('does not count the other pages of a favorited set as look-alikes that were passed over', async () => {
      const prisma = getTestPrisma();
      await enableEmbeddings();
      const near = (jitter: number) => {
        const vector = axis(0);
        vector[3] = jitter;
        return vector;
      };
      const favorites = await bulkPosts(10, () => ['maid']);
      for (const [index, id] of favorites.entries()) await embed(id, near(index * 0.012));
      await prisma.favorite.createMany({ data: favorites.map((postId) => ({ postId })) });
      // The first favorite is one page of a 36-page set; every other page was seen in a grid.
      const group = await createGroup(prisma, SourceType.PIXIV, 'favorited-set');
      const pages = await bulkPosts(35, () => ['maid', 'set page']);
      for (const [index, id] of pages.entries()) await embed(id, near(0.001 + index / 10_000));
      await prisma.postGroup.createMany({
        data: [favorites[0], ...pages].map((postId, position) => ({ postId, groupId: group.id, position })),
      });
      // 31 unrelated look-alikes, also seen.
      const seenLookalikes = await bulkPosts(31, () => ['maid', 'passed over']);
      for (const [index, id] of seenLookalikes.entries()) await embed(id, near(0.02 + index / 1000));
      await prisma.postImpression.createMany({
        data: [...pages, ...seenLookalikes].map((postId) => ({ postId, surface: 'GALLERY' as const })),
      });

      await refreshTasteProfile({ force: true });
      const [theme] = (await getLatestTasteProfile())!.data.clusters;

      expect(theme.contrast?.seen).toMatchObject({ have: 31, enough: true });
      expect(theme.contrast?.less.map((tag) => tag.name)).toEqual(['passed over']);
    }, 120_000);

    it('contrasts a theme\'s favorites with similar posts that were seen, ignoring unseen ones', async () => {
      const prisma = getTestPrisma();
      await enableEmbeddings();
      const near = (jitter: number) => {
        const vector = axis(0);
        vector[3] = jitter;
        return vector;
      };
      // Theme: 10 favorites around axis 0 (spread like a real theme), 6 of them 3D renders.
      const favorites = await bulkPosts(10, (i) => ['maid', ...(i <= 6 ? ['3d rendering'] : [])]);
      for (const [index, id] of favorites.entries()) await embed(id, near(index * 0.012));
      await prisma.favorite.createMany({ data: favorites.map((postId) => ({ postId })) });
      // 40 similar posts seen and passed over: 24 with sex toys, none rendered.
      const seenLookalikes = await bulkPosts(40, (i) => ['maid', ...(i <= 24 ? ['sex toy'] : [])]);
      for (const [index, id] of seenLookalikes.entries()) await embed(id, near(0.02 + index / 1000));
      await prisma.postImpression.createMany({ data: seenLookalikes.map((postId) => ({ postId, surface: 'FEED' })) });
      // 40 more similar posts never seen, all 3D renders: must not count.
      const unseen = await bulkPosts(40, () => ['maid', '3d rendering']);
      for (const [index, id] of unseen.entries()) await embed(id, near(0.03 + index / 1000));
      // 30 posts seen far outside the theme (another region): not look-alikes, however few posts the library has.
      const elsewhere = await bulkPosts(30, () => ['smile']);
      for (const id of elsewhere) await embed(id, axis(2));
      await prisma.postImpression.createMany({ data: elsewhere.map((postId) => ({ postId, surface: 'GALLERY' })) });

      await refreshTasteProfile({ force: true });
      const [theme] = (await getLatestTasteProfile())!.data.clusters;
      expect(theme.contrast?.seen).toMatchObject({ have: 40, enough: true });
      expect(theme.contrast?.more.map((tag) => tag.name)).toEqual(['3d rendering']);
      expect(theme.contrast?.more[0]).toMatchObject({ share: 0.6, otherShare: 0 });
      expect(theme.contrast?.less.map((tag) => tag.name)).toEqual(['sex toy']);
      // The theme's own defining tag is not "picked more": both sides are inside the theme.
      expect(theme.contrast?.more.map((tag) => tag.name)).not.toContain('maid');

      // Without enough seen look-alikes the theme reports progress instead.
      await prisma.postImpression.deleteMany({ where: { postId: { in: seenLookalikes.slice(10) } } });
      await refreshTasteProfile({ force: true });
      const [thin] = (await getLatestTasteProfile())!.data.clusters;
      expect(thin.contrast).toEqual({ seen: { have: 10, need: 30, enough: false }, more: [], less: [] });
    }, 120_000);
  });

  it('POST /api/feed/taste recomputes and returns when it finished', async () => {
    await seedLibrary();
    const response = await tasteRoute.POST(
      new NextRequest('http://localhost/api/feed/taste', { method: 'POST' })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe('computed');
    expect(new Date(body.computedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});
