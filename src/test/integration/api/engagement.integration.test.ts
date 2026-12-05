import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from '../setup';
import { setTestPrisma } from '@/lib/db';
import { createPost } from '../factories';
import * as impressionsRoute from '@/app/api/impressions/route';
import * as dwellRoute from '@/app/api/posts/[hash]/dwell/route';
import * as viewRoute from '@/app/api/posts/[hash]/view/route';
import { MAX_DWELL_MS, PAGED_INTEREST_MS } from '@/lib/engagement';
import { refreshTasteProfile, getLatestTasteProfile } from '@/lib/taste-profile';

function post(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

async function reportImpressions(body: unknown) {
  return impressionsRoute.POST(post('http://localhost/api/impressions', body));
}

async function reportDwell(hash: string, body: unknown) {
  return dwellRoute.POST(post(`http://localhost/api/posts/${hash}/dwell`, body), {
    params: Promise.resolve({ hash }),
  });
}

describe('engagement signals (Integration)', () => {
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

  describe('POST /api/impressions', () => {
    it('counts impressions per post and surface, accumulating across reports', async () => {
      const prisma = getTestPrisma();
      const [a, b] = [await createPost(prisma), await createPost(prisma)];

      const first = await reportImpressions({ surface: 'feed', hashes: [a.hash, b.hash] });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ recorded: 2 });
      await reportImpressions({ surface: 'feed', hashes: [a.hash] });
      await reportImpressions({ surface: 'search', hashes: [a.hash.toUpperCase()] });

      const rows = await prisma.postImpression.findMany();
      const counts = Object.fromEntries(rows.map((row) => [`${row.postId}:${row.surface}`, row.count]));
      expect(counts).toEqual({ [`${a.id}:FEED`]: 2, [`${a.id}:SEARCH`]: 1, [`${b.id}:FEED`]: 1 });
      const feedA = rows.find((row) => row.postId === a.id && row.surface === 'FEED')!;
      expect(feedA.lastSeenAt.getTime()).toBeGreaterThanOrEqual(feedA.firstSeenAt.getTime());
    });

    it('ignores hashes of posts that no longer exist', async () => {
      const prisma = getTestPrisma();
      const a = await createPost(prisma);
      const response = await reportImpressions({ surface: 'gallery', hashes: [a.hash, 'f'.repeat(64)] });
      expect(await response.json()).toEqual({ recorded: 1 });
      expect(await prisma.postImpression.count()).toBe(1);
    });

    it('rejects malformed reports without recording anything', async () => {
      const prisma = getTestPrisma();
      const a = await createPost(prisma);
      for (const body of [{ surface: 'nowhere', hashes: [a.hash] }, { surface: 'feed', hashes: [a.hash, 'nope'] }]) {
        expect((await reportImpressions(body)).status).toBe(400);
      }
      const invalidJson = await impressionsRoute.POST(
        new NextRequest('http://localhost/api/impressions', { method: 'POST', body: '{' })
      );
      expect(invalidJson.status).toBe(400);
      expect(await prisma.postImpression.count()).toBe(0);
    });
  });

  describe('POST /api/posts/[hash]/view arrivals', () => {
    async function reportView(hash: string, body?: unknown) {
      return viewRoute.POST(
        new NextRequest(`http://localhost/api/posts/${hash}/view`, {
          method: 'POST',
          ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
        }),
        { params: Promise.resolve({ hash }) }
      );
    }

    it('keeps paging through posts apart from opening them', async () => {
      const prisma = getTestPrisma();
      const [opened, paged, both] = [await createPost(prisma), await createPost(prisma), await createPost(prisma)];

      await reportView(opened.hash); // older clients send no body: an open
      await reportView(opened.hash, { via: 'open' });
      await reportView(paged.hash, { via: 'paged' });
      await reportView(paged.hash, { via: 'paged' });
      await reportView(both.hash, { via: 'open' });
      const before = await prisma.postView.findUniqueOrThrow({ where: { postId: both.id } });
      await reportView(both.hash, { via: 'paged' });

      const rows = new Map((await prisma.postView.findMany()).map((row) => [row.postId, row]));
      expect(rows.get(opened.id)).toMatchObject({ viewCount: 2, pagedViewCount: 0, lastPagedAt: null });
      expect(rows.get(paged.id)).toMatchObject({ viewCount: 0, pagedViewCount: 2 });
      expect(rows.get(paged.id)!.lastPagedAt).not.toBeNull();
      // Paging past an opened post does not make it look freshly opened.
      expect(rows.get(both.id)).toMatchObject({ viewCount: 1, pagedViewCount: 1 });
      expect(rows.get(both.id)!.lastViewedAt).toEqual(before.lastViewedAt);
    });

    it('does not let posts only paged past act as views of taste', async () => {
      const prisma = getTestPrisma();
      const favorite = await createPost(prisma);
      const [opened, paged] = [await createPost(prisma), await createPost(prisma)];
      await prisma.favorite.create({ data: { postId: favorite.id } });
      await reportView(opened.hash, { via: 'open' });
      await reportView(paged.hash, { via: 'paged' });

      await refreshTasteProfile({ force: true });
      const data = (await getLatestTasteProfile())!.data;
      expect(data).toMatchObject({ favoriteCount: 1, viewCount: 1, memberCount: 2 });
    });
  });

  describe('POST /api/posts/[hash]/dwell', () => {
    it('adds each visit to the view row: total, longest, visits and video time', async () => {
      const prisma = getTestPrisma();
      const a = await createPost(prisma);
      await viewRoute.POST(new NextRequest(`http://localhost/api/posts/${a.hash}/view`, { method: 'POST' }), {
        params: Promise.resolve({ hash: a.hash }),
      });

      expect((await reportDwell(a.hash, { ms: 4000, videoMs: 3000 })).status).toBe(200);
      await reportDwell(a.hash, { ms: 12_000 });
      await reportDwell(a.hash, { ms: MAX_DWELL_MS * 10 });

      await reportDwell(a.hash, { ms: 900, paged: true });

      const view = await prisma.postView.findUniqueOrThrow({ where: { postId: a.id } });
      expect(view).toMatchObject({
        viewCount: 1,
        dwellMs: 16_900 + MAX_DWELL_MS,
        maxDwellMs: MAX_DWELL_MS,
        dwellVisits: 4,
        pagedDwellMs: 900,
        pagedDwellVisits: 1,
        videoWatchedMs: 3000,
      });
    });

    it('counts one view per visit whichever of view and dwell arrives first', async () => {
      const prisma = getTestPrisma();
      const [a, b] = [await createPost(prisma), await createPost(prisma)];
      const view = (hash: string, via: string) =>
        viewRoute.POST(
          new NextRequest(`http://localhost/api/posts/${hash}/view`, {
            method: 'POST',
            body: JSON.stringify({ via }),
            headers: { 'Content-Type': 'application/json' },
          }),
          { params: Promise.resolve({ hash }) }
        );

      // Dwell lands first, then the view of the same short visit.
      await reportDwell(a.hash, { ms: 2500 });
      await view(a.hash, 'open');
      await reportDwell(b.hash, { ms: 700, paged: true });
      await view(b.hash, 'paged');

      expect(await prisma.postView.findUniqueOrThrow({ where: { postId: a.id } })).toMatchObject({
        viewCount: 1,
        pagedViewCount: 0,
        dwellMs: 2500,
        dwellVisits: 1,
      });
      expect(await prisma.postView.findUniqueOrThrow({ where: { postId: b.id } })).toMatchObject({
        viewCount: 0,
        pagedViewCount: 1,
        pagedDwellMs: 700,
        pagedDwellVisits: 1,
      });
    });

    it('counts stopping on a paged post (long look or video) as one view of interest', async () => {
      const prisma = getTestPrisma();
      const [glance, look, video] = [await createPost(prisma), await createPost(prisma), await createPost(prisma)];
      await reportDwell(glance.hash, { ms: PAGED_INTEREST_MS - 1, paged: true });
      await reportDwell(look.hash, { ms: PAGED_INTEREST_MS, paged: true });
      await reportDwell(video.hash, { ms: 2000, videoMs: PAGED_INTEREST_MS, paged: true });
      // An open visit is already counted by its view beacon: no extra view however long.
      await reportDwell(glance.hash, { ms: PAGED_INTEREST_MS * 3 });

      const rows = new Map((await prisma.postView.findMany()).map((row) => [row.postId, row]));
      expect(rows.get(glance.id)).toMatchObject({ viewCount: 0, pagedDwellVisits: 1, dwellVisits: 2 });
      expect(rows.get(look.id)).toMatchObject({ viewCount: 1 });
      expect(rows.get(video.id)).toMatchObject({ viewCount: 1, videoWatchedMs: PAGED_INTEREST_MS });

      // ...and the taste profile then uses it like any other view.
      const favorite = await createPost(prisma);
      await prisma.favorite.create({ data: { postId: favorite.id } });
      await refreshTasteProfile({ force: true });
      expect((await getLatestTasteProfile())!.data).toMatchObject({ favoriteCount: 1, viewCount: 2 });
    });

    it('rejects bad bodies and unknown posts', async () => {
      const prisma = getTestPrisma();
      const a = await createPost(prisma);
      expect((await reportDwell(a.hash, { ms: -5 })).status).toBe(400);
      expect((await reportDwell('f'.repeat(64), { ms: 100 })).status).toBe(404);
      expect((await reportDwell('nothex', { ms: 100 })).status).toBe(400);
      expect(await prisma.postView.count()).toBe(0);
    });
  });
});
