import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from './setup';
import { setTestPrisma } from '@/lib/db';
import { createGroup, createPostInGroup } from './factories';
import { SourceType, TagCategory } from '@/generated/prisma/client';
import { familyHeader } from '@/lib/group-detail-view';

let getGroupDetail: typeof import('@/lib/group-detail').getGroupDetail;
let getGroupFamily: typeof import('@/lib/group-detail').getGroupFamily;

type Prisma = ReturnType<typeof getTestPrisma>;

async function translateTitle(prisma: Prisma, title: string, translatedContent: string) {
  await prisma.contentTranslation.create({
    data: {
      contentHash: createHash('sha256').update(title, 'utf8').digest('hex'),
      translatedContent,
      sourceLanguage: 'zh',
      targetLanguage: 'en',
    },
  });
}

/** A group of `count` fresh posts at positions 0..count-1; returns post ids in order. */
async function seedGroup(prisma: Prisma, sourceType: SourceType, sourceId: string, count: number, title?: string) {
  const group = await createGroup(prisma, sourceType, sourceId, title);
  const postIds: number[] = [];
  for (let i = 0; i < count; i++) {
    postIds.push((await createPostInGroup(prisma, group, i)).id);
  }
  return { group, postIds };
}

/** Add existing posts to a new group, in the given order (positions 0..n-1). */
async function addSibling(prisma: Prisma, sourceType: SourceType, sourceId: string, postIds: number[], title?: string) {
  const group = await createGroup(prisma, sourceType, sourceId, title);
  for (const [position, postId] of postIds.entries()) {
    await prisma.postGroup.create({ data: { postId, groupId: group.id, position } });
  }
  return group;
}

async function okDetail(groupId: number, page: number, pageSize?: number) {
  const result = await getGroupDetail(groupId, page, getTestPrisma(), pageSize);
  if (result.kind !== 'ok') throw new Error(`expected ok, got ${result.kind}`);
  return result.detail;
}

describe('group detail loader (Integration)', () => {
  beforeAll(async () => {
    const { prisma } = await setupTestDatabase();
    setTestPrisma(prisma);
    const mod = await import('@/lib/group-detail');
    getGroupDetail = mod.getGroupDetail;
    getGroupFamily = mod.getGroupFamily;
  });

  afterAll(async () => {
    setTestPrisma(null);
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it('gives a Pixiv group and its TITLE sibling the same family header', async () => {
    const prisma = getTestPrisma();
    const { group: pixiv, postIds } = await seedGroup(prisma, SourceType.PIXIV, '107817094', 3);
    const title = await addSibling(prisma, SourceType.TITLE, 'quiz-hash', postIds, '随堂测验');
    await translateTitle(prisma, '随堂测验', 'In-class quiz');
    // Unrelated group with a different member set stays out of the family.
    await seedGroup(prisma, SourceType.PIXIV, '999', 2);

    for (const viewed of [pixiv.id, title.id]) {
      const detail = await okDetail(viewed, 1);
      expect(detail.family.map((g) => g.id).sort((a, b) => a - b)).toEqual([pixiv.id, title.id]);

      const header = familyHeader(detail.family, viewed);
      expect(header.name).toBe('In-class quiz');
      expect(header.originalTitle).toBe('随堂测验');
      expect(header.titleMember?.id).toBe(title.id);
      expect(header.titleMember?.sourceLanguage).toBe('zh');
      expect(header.sourceMembers.map((g) => [g.sourceType, g.sourceId])).toEqual([['PIXIV', '107817094']]);
      // Same member order: both pages read (and keep progress) on the primary.
      expect(detail.readGroupId).toBe(pixiv.id);
      expect(detail.members.map((m) => m.post.id)).toEqual(postIds);
    }

    const family = await getGroupFamily(title.id, prisma);
    expect(family?.map((g) => g.id).sort((a, b) => a - b)).toEqual([pixiv.id, title.id]);
  });

  it('keeps the viewed group as the read target when its order differs from the primary', async () => {
    const prisma = getTestPrisma();
    const { group: pixiv, postIds } = await seedGroup(prisma, SourceType.PIXIV, '1', 3);
    const reversed = [...postIds].reverse();
    const title = await addSibling(prisma, SourceType.TITLE, 'rev', reversed, 'Reversed');

    const detail = await okDetail(title.id, 1);
    expect(detail.readGroupId).toBe(title.id);
    // The grid shows the viewed group's own order.
    expect(detail.members.map((m) => m.post.id)).toEqual(reversed);

    expect((await okDetail(pixiv.id, 1)).readGroupId).toBe(pixiv.id);
  });

  it('loads only the requested page slice with absolute ordinals', async () => {
    const prisma = getTestPrisma();
    const { group, postIds } = await seedGroup(prisma, SourceType.TITLE, 'big', 7, 'big');

    const page2 = await okDetail(group.id, 2, 3);
    expect(page2.total).toBe(7);
    expect(page2.totalPages).toBe(3);
    expect(page2.page).toBe(2);
    expect(page2.members.map((m) => m.ordinal)).toEqual([4, 5, 6]);
    expect(page2.members.map((m) => m.post.id)).toEqual(postIds.slice(3, 6));

    const last = await okDetail(group.id, 3, 3);
    expect(last.members.map((m) => m.ordinal)).toEqual([7]);
  });

  it('redirects out-of-range pages to the last page', async () => {
    const prisma = getTestPrisma();
    const { group } = await seedGroup(prisma, SourceType.PIXIV, 'range', 7);

    expect(await getGroupDetail(group.id, 4, prisma, 3)).toEqual({ kind: 'redirect', page: 3 });
    expect(await getGroupDetail(group.id, 500, prisma, 3)).toEqual({ kind: 'redirect', page: 3 });
  });

  it('renders an empty group as its own single-page family', async () => {
    const prisma = getTestPrisma();
    const group = await createGroup(prisma, SourceType.PIXIV, 'empty');

    const detail = await okDetail(group.id, 1);
    expect(detail.total).toBe(0);
    expect(detail.totalPages).toBe(1);
    expect(detail.members).toEqual([]);
    expect(detail.family.map((g) => g.id)).toEqual([group.id]);
    expect(await getGroupDetail(group.id, 2, prisma)).toEqual({ kind: 'redirect', page: 1 });
  });

  it('returns not-found for a missing group', async () => {
    expect(await getGroupDetail(123456, 1, getTestPrisma())).toEqual({ kind: 'not-found' });
  });

  it('collects valid creators across all members, not just the page', async () => {
    const prisma = getTestPrisma();
    const { group, postIds } = await seedGroup(prisma, SourceType.PIXIV, 'creators', 4);
    const artist = await prisma.tag.create({ data: { name: 'some artist', category: TagCategory.ARTIST, postCount: 5 } });
    const numeric = await prisma.tag.create({ data: { name: '12345', category: TagCategory.ARTIST, postCount: 9 } });
    // Tagged only on the last member, which is not on page 1.
    await prisma.postTag.createMany({
      data: [
        { postId: postIds[3], tagId: artist.id },
        { postId: postIds[3], tagId: numeric.id },
      ],
    });

    const detail = await okDetail(group.id, 1, 2);
    expect(detail.creators).toEqual(['some artist']);
  });
});
