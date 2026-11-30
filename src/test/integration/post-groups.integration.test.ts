import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from './setup';
import { setTestPrisma } from '@/lib/db';
import { createGroup, createPost, createPostInGroup } from './factories';
import { SourceType } from '@/generated/prisma/client';
import { getGroupMemberWindows, getPostGroupMemberships } from '@/lib/post-groups';

describe('Post page group loaders (Integration)', () => {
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

  it('summarizes every group of a post with size, reading ordinal and ordered fingerprint', async () => {
    const prisma = getTestPrisma();
    const pixiv = await createGroup(prisma, SourceType.PIXIV, '111');
    const title = await createGroup(prisma, SourceType.TITLE, 't1', 'Same order');
    const reordered = await createGroup(prisma, SourceType.TITLE, 't2', 'Reversed');

    // Positions tie at 0 for the first two: postId breaks the tie.
    const a = await createPostInGroup(prisma, pixiv, 0);
    const b = await createPostInGroup(prisma, pixiv, 0);
    const c = await createPostInGroup(prisma, pixiv, 1);
    await prisma.postGroup.createMany({
      data: [
        { groupId: title.id, postId: a.id, position: 0 },
        { groupId: title.id, postId: b.id, position: 1 },
        { groupId: title.id, postId: c.id, position: 2 },
        { groupId: reordered.id, postId: c.id, position: 0 },
        { groupId: reordered.id, postId: b.id, position: 1 },
        { groupId: reordered.id, postId: a.id, position: 2 },
      ],
    });

    const rows = await getPostGroupMemberships(b.hash);

    expect(rows.map((r) => r.groupId)).toEqual([pixiv.id, title.id, reordered.id]);
    expect(rows.map((r) => r.memberCount)).toEqual([3, 3, 3]);
    expect(rows.map((r) => r.ordinal)).toEqual([2, 2, 2]);
    expect(rows[0].sequenceKey).toBe(rows[1].sequenceKey);
    expect(rows[2].sequenceKey).not.toBe(rows[0].sequenceKey);

    const first = await getPostGroupMemberships(c.hash);
    expect(first.map((r) => r.ordinal)).toEqual([3, 3, 1]);
  });

  it('returns no rows for a post outside every group', async () => {
    const prisma = getTestPrisma();
    const post = await createPost(prisma);
    expect(await getPostGroupMemberships(post.hash)).toEqual([]);
  });

  it('loads only the requested window of each group, in reading order', async () => {
    const prisma = getTestPrisma();
    const big = await createGroup(prisma, SourceType.TITLE, 'big', 'Big');
    const small = await createGroup(prisma, SourceType.PIXIV, '222');
    const bigPosts = [];
    // Insert in reverse position order so row order differs from reading order.
    for (let position = 79; position >= 0; position--) {
      bigPosts[position] = await createPostInGroup(prisma, big, position);
    }
    const s1 = await createPostInGroup(prisma, small, 5);
    const s0 = await createPostInGroup(prisma, small, 1);

    const windows = await getGroupMemberWindows([
      { groupId: big.id, offset: 20, size: 10 },
      { groupId: small.id, offset: 0, size: 51 },
    ]);

    const bigWindow = windows.get(big.id)!;
    expect(bigWindow.map((m) => m.ordinal)).toEqual(
      Array.from({ length: 10 }, (_, i) => 21 + i)
    );
    expect(bigWindow.map((m) => m.post.hash)).toEqual(
      bigPosts.slice(20, 30).map((p) => p.hash)
    );
    expect(bigWindow[0].post).toMatchObject({
      id: bigPosts[20].id,
      mimeType: bigPosts[20].mimeType,
    });

    expect(windows.get(small.id)!.map((m) => [m.ordinal, m.post.hash])).toEqual([
      [1, s0.hash],
      [2, s1.hash],
    ]);
  });

  it('skips empty windows and empty requests', async () => {
    const prisma = getTestPrisma();
    const group = await createGroup(prisma, SourceType.PIXIV, '333');
    await createPostInGroup(prisma, group, 0);

    expect((await getGroupMemberWindows([])).size).toBe(0);
    expect((await getGroupMemberWindows([{ groupId: group.id, offset: 0, size: 0 }])).size).toBe(0);
  });
});
