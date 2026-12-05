import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { TagCategory } from '@/generated/prisma/client';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from './setup';
import { setTestPrisma } from '@/lib/db';
import { createPostWithTags } from './factories';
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
