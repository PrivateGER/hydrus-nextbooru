import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import type { SetupServer } from 'msw/node';
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from '../setup';
import { createGroup, createPostWithTags } from '../factories';
import { setTestPrisma } from '@/lib/db';
import { invalidateAllCaches } from '@/lib/cache';
import { SourceType, TagCategory } from '@/generated/prisma/client';
import { createMockHydrusServer, createMockHydrusState, addFilesToState, type MockHydrusState } from '@/test/mocks/hydrus-server';
import { createMockFileWithTags } from '@/test/mocks/fixtures/hydrus-metadata';
import type * as ReconcileModule from '@/lib/hydrus/title-group-reconcile';
import type * as SettingsModule from '@/lib/hydrus/title-group-settings';
import type * as SyncModule from '@/lib/hydrus/sync';

let reconcileTitleGroups: typeof ReconcileModule.reconcileTitleGroups;
let ensureTitleGroupRules: typeof ReconcileModule.ensureTitleGroupRules;
let settings: typeof SettingsModule;
let syncFromHydrus: typeof SyncModule.syncFromHydrus;

type TagInput = string | { name: string; category: TagCategory };

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** A post with the given tags, linked to the given TITLE groups. */
async function post(tags: TagInput[], links: { id: number; position?: number }[] = []) {
  const prisma = getTestPrisma();
  const created = await createPostWithTags(prisma, tags);
  for (const link of links) {
    await prisma.postGroup.create({ data: { postId: created.id, groupId: link.id, position: link.position ?? 0 } });
  }
  return created;
}

function titleGroup(sourceId: string, title = sourceId) {
  return createGroup(getTestPrisma(), SourceType.TITLE, sourceId, title);
}

async function titleGroups() {
  const groups = await getTestPrisma().group.findMany({
    where: { sourceType: SourceType.TITLE },
    include: { posts: { orderBy: { postId: 'asc' } } },
    orderBy: { id: 'asc' },
  });
  return groups.map((g) => ({
    id: g.id,
    sourceId: g.sourceId,
    title: g.title,
    memberCount: g.memberCount,
    memberHash: g.memberHash,
    members: g.posts.map((p) => p.postId),
    positions: g.posts.map((p) => p.position),
  }));
}

function expectStatsConsistent(groups: Awaited<ReturnType<typeof titleGroups>>) {
  for (const g of groups) {
    expect(g.memberCount).toBe(g.members.length);
    expect(g.memberHash).toBe(g.members.length > 0 ? md5(g.members.join(',')) : null);
  }
}

describe('title group reconciliation (Integration)', () => {
  beforeAll(async () => {
    const { prisma } = await setupTestDatabase();
    setTestPrisma(prisma);
    // Imported after setTestPrisma so @/lib/db points at the test database.
    const reconcile = await import('@/lib/hydrus/title-group-reconcile');
    reconcileTitleGroups = reconcile.reconcileTitleGroups;
    ensureTitleGroupRules = reconcile.ensureTitleGroupRules;
    settings = await import('@/lib/hydrus/title-group-settings');
    syncFromHydrus = (await import('@/lib/hydrus/sync')).syncFromHydrus;
  });

  afterAll(async () => {
    setTestPrisma(null);
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await getTestPrisma().settings.deleteMany({ where: { key: { startsWith: 'titleGroups.' } } });
    invalidateAllCaches();
  });

  const defaultRules = () => settings.titleGroupRulesFor('');

  it('renames a re-keyed group in place, keeping its id and carrying the translation', async () => {
    const prisma = getTestPrisma();
    const old = await titleGroup('the loop -', 'The Loop -');
    await prisma.contentTranslation.create({
      data: { contentHash: sha256('The Loop -'), translatedContent: 'Die Schleife -', targetLanguage: 'de' },
    });
    const a = await post(['title:The Loop - 1/2'], [{ id: old.id, position: 1 }]);
    const b = await post(['title:The Loop - 2/2'], [{ id: old.id, position: 2 }]);

    const summary = await reconcileTitleGroups(defaultRules());

    const groups = await titleGroups();
    expect(groups).toEqual([
      expect.objectContaining({ id: old.id, sourceId: 'the loop', title: 'The Loop', members: [a.id, b.id], positions: [1, 2] }),
    ]);
    expectStatsConsistent(groups);
    const renamed = await prisma.group.findUniqueOrThrow({ where: { id: old.id }, include: { translation: true } });
    expect(renamed.titleHash).toBe(sha256('The Loop'));
    expect(renamed.translation).toEqual(expect.objectContaining({ translatedContent: 'Die Schleife', targetLanguage: 'de' }));
    expect(summary).toEqual(expect.objectContaining({
      groupsRenamed: 1, groupsCreated: 0, groupsDeleted: 0, linksAdded: 0, linksRemoved: 0, translationsCarried: 1,
    }));
  });

  it('does not carry a translation when the rename is more than a separator strip', async () => {
    const prisma = getTestPrisma();
    const old = await titleGroup('twitterまとめ2021/');
    await prisma.contentTranslation.create({
      data: { contentHash: sha256('twitterまとめ2021/'), translatedContent: 'Twitter summary 2021/' },
    });
    await post(['title:twitterまとめ2021/06/06'], [{ id: old.id }]);
    await post(['title:twitterまとめ2021/06/06'], [{ id: old.id }]);

    const summary = await reconcileTitleGroups(defaultRules());

    const renamed = await prisma.group.findUniqueOrThrow({ where: { id: old.id }, include: { translation: true } });
    expect(renamed.sourceId).toBe('twitterまとめ2021/06/06');
    expect(renamed.translation).toBeNull();
    expect(summary.translationsCarried).toBe(0);
  });

  it('merges a re-keyed group into an existing group with the new key', async () => {
    const slash = await titleGroup('develop (2) /');
    const plain = await titleGroup('develop (2)');
    const a = await post(['title:develop (2) / 3'], [{ id: slash.id, position: 3 }]);
    const b = await post(['title:develop (2) - 4'], [{ id: plain.id, position: 4 }]);

    const summary = await reconcileTitleGroups(defaultRules());

    const groups = await titleGroups();
    expect(groups).toEqual([expect.objectContaining({ id: plain.id, members: [a.id, b.id], positions: [3, 4] })]);
    expectStatsConsistent(groups);
    expect(summary).toEqual(expect.objectContaining({ groupsRenamed: 0, groupsDeleted: 1, linksAdded: 1, linksRemoved: 1 }));
  });

  it('removes placeholder, character-name and promo-image links and deletes emptied groups', async () => {
    const untitled = await titleGroup('untitled');
    const bowsette = await titleGroup('bowsette');
    const works = [];
    for (let i = 0; i < 11; i++) works.push(await titleGroup(`work ${String.fromCharCode(97 + i)}`));
    const character = { name: 'bowsette', category: TagCategory.CHARACTER };

    const u1 = await post(['title:untitled'], [{ id: untitled.id }]);
    await post(['title:Untitled'], [{ id: untitled.id }]);
    await post(['title:bowsette', character], [{ id: bowsette.id }]);
    await post(['title:bowsette', character], [{ id: bowsette.id }]);
    // One real page per work, plus a promo sheet tagged with all 11 titles.
    const pages = [];
    for (const work of works) pages.push(await post([`title:${work.sourceId}`], [{ id: work.id }]));
    const promo = await post(works.map((w) => `title:${w.sourceId}`), works.map((w) => ({ id: w.id })));

    const summary = await reconcileTitleGroups(defaultRules());

    const groups = await titleGroups();
    expect(groups.map((g) => g.sourceId)).toEqual(works.map((w) => w.sourceId));
    for (const [i, g] of groups.entries()) expect(g.members).toEqual([pages[i].id]);
    expect(groups.flatMap((g) => g.members)).not.toContain(promo.id);
    expect(groups.flatMap((g) => g.members)).not.toContain(u1.id);
    expectStatsConsistent(groups);
    expect(summary).toEqual(expect.objectContaining({ groupsDeleted: 2, linksRemoved: 15, linksAdded: 0 }));
  });

  it('does not hand a dying label group to an unrelated new title', async () => {
    const untitled = await titleGroup('untitled');
    const shared = await post(['title:untitled', 'title:fresh work'], [{ id: untitled.id }]);
    await post(['title:untitled'], [{ id: untitled.id }]);
    await post(['title:untitled'], [{ id: untitled.id }]);

    await reconcileTitleGroups(defaultRules());

    const groups = await titleGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toEqual(expect.objectContaining({ sourceId: 'fresh work', members: [shared.id] }));
    expect(groups[0].id).not.toBe(untitled.id);
  });

  it('creates groups for titles that have none and fixes stale positions', async () => {
    const work = await titleGroup('some work');
    const a = await post(['title:Some Work 1', 'page:5'], [{ id: work.id, position: 1 }]);
    const b = await post(['title:Brand New Thing 2']);

    const summary = await reconcileTitleGroups(defaultRules());

    const groups = await titleGroups();
    expect(groups).toEqual([
      expect.objectContaining({ id: work.id, members: [a.id], positions: [5] }),
      expect.objectContaining({ sourceId: 'brand new thing', title: 'Brand New Thing', members: [b.id], positions: [2] }),
    ]);
    expect(summary).toEqual(expect.objectContaining({ groupsCreated: 1, linksAdded: 1, positionsUpdated: 1 }));
  });

  it('leaves non-title groups alone', async () => {
    const pixiv = await createGroup(getTestPrisma(), SourceType.PIXIV, '123');
    const p = await post(['title:untitled'], [{ id: pixiv.id, position: 1 }]);

    await reconcileTitleGroups(defaultRules());

    const links = await getTestPrisma().postGroup.findMany({ where: { postId: p.id } });
    expect(links).toEqual([expect.objectContaining({ groupId: pixiv.id, position: 1 })]);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const old = await titleGroup('the loop -');
    await post(['title:the loop - 1/2'], [{ id: old.id }]);
    await post(['title:untitled'], [{ id: (await titleGroup('untitled')).id }]);
    await post(['title:new one 1']);
    await reconcileTitleGroups(defaultRules());
    const before = await titleGroups();

    const second = await reconcileTitleGroups(defaultRules());

    expect(await titleGroups()).toEqual(before);
    expect(second).toEqual(expect.objectContaining({
      postsChanged: 0, linksAdded: 0, linksRemoved: 0, positionsUpdated: 0, groupsRenamed: 0, groupsCreated: 0, groupsDeleted: 0,
    }));
  });

  it('invalidates cached recommendations of posts whose groups changed', async () => {
    const prisma = getTestPrisma();
    const untitled = await titleGroup('untitled');
    const changed = await post(['title:untitled'], [{ id: untitled.id }]);
    const neighbour = await post(['neighbour tag']);
    const bystander = await post(['tag']);
    await prisma.postRecommendation.createMany({
      data: [
        { postId: neighbour.id, recommendedId: changed.id, score: 1 },
        { postId: bystander.id, recommendedId: neighbour.id, score: 1 },
      ],
    });

    await reconcileTitleGroups(defaultRules());

    const left = await prisma.postRecommendation.findMany();
    expect(left).toEqual([expect.objectContaining({ postId: bystander.id })]);
  });

  describe('ensureTitleGroupRules', () => {
    it('reconciles once per rules fingerprint and again when the extra stoplist changes', async () => {
      const uzume = await titleGroup('うずめ');
      await post(['title:うずめ'], [{ id: uzume.id }]);
      await post(['title:うずめ'], [{ id: uzume.id }]);
      const untitled = await titleGroup('untitled');
      await post(['title:untitled'], [{ id: untitled.id }]);

      const first = await ensureTitleGroupRules();
      expect((await titleGroups()).map((g) => g.sourceId)).toEqual(['うずめ']);

      // Unchanged rules: nothing runs, even if data drifted meanwhile.
      const drift = await titleGroup('untitled');
      await post(['title:untitled'], [{ id: drift.id }]);
      expect((await ensureTitleGroupRules()).fingerprint).toBe(first.fingerprint);
      expect((await titleGroups()).map((g) => g.sourceId)).toEqual(['うずめ', 'untitled']);

      await settings.setTitleStoplist('ＵＺＵＭＥ\nうずめ');
      const second = await ensureTitleGroupRules();
      expect(second.fingerprint).not.toBe(first.fingerprint);
      expect(await titleGroups()).toEqual([]);

      // Clearing the list re-groups the titles it had suppressed.
      await settings.setTitleStoplist('');
      await ensureTitleGroupRules();
      expect((await titleGroups()).map((g) => [g.sourceId, g.members.length])).toEqual([['うずめ', 2]]);
    });
  });

  describe('sync', () => {
    let server: SetupServer;
    let hydrusState: MockHydrusState;

    beforeEach(() => {
      hydrusState = createMockHydrusState(0);
      server = createMockHydrusServer(hydrusState);
      server.listen({ onUnhandledRequest: 'error' });
    });

    afterEach(() => {
      server.resetHandlers();
      server.close();
    });

    it('groups synced files with the new rules', async () => {
      const promoTitles = Array.from({ length: 11 }, (_, i) => `title:promoted ${String.fromCharCode(97 + i)}`);
      addFilesToState(hydrusState, [
        createMockFileWithTags(['title:The Loop - 1/2'], { file_id: 1, hash: '1'.repeat(64) }),
        createMockFileWithTags(['title:The Loop - 2/2'], { file_id: 2, hash: '2'.repeat(64) }),
        createMockFileWithTags(['title:untitled'], { file_id: 3, hash: '3'.repeat(64) }),
        createMockFileWithTags(['title:tifa lockhart', 'character:tifa lockhart'], { file_id: 4, hash: '4'.repeat(64) }),
        createMockFileWithTags(promoTitles, { file_id: 5, hash: '5'.repeat(64) }),
      ]);

      const result = await syncFromHydrus();

      expect(result.errors).toEqual([]);
      const groups = await titleGroups();
      expect(groups.map((g) => [g.title, g.positions])).toEqual([['The Loop', [1, 2]]]);
      const stored = await getTestPrisma().settings.findUnique({ where: { key: settings.TITLE_GROUP_RULES_FINGERPRINT_KEY } });
      expect(stored?.value).toBe(settings.titleGroupRulesFor('').fingerprint);
    });

    it('reconciles stored groups at sync start after the stoplist changes', async () => {
      addFilesToState(hydrusState, [
        createMockFileWithTags(['title:ntr 7'], { file_id: 1, hash: '1'.repeat(64) }),
        createMockFileWithTags(['title:ntr 8'], { file_id: 2, hash: '2'.repeat(64) }),
      ]);
      await syncFromHydrus();
      expect((await titleGroups()).map((g) => g.sourceId)).toEqual(['ntr']);

      await settings.setTitleStoplist('ntr');
      // A filtered sync that fetches none of the files still converges them.
      hydrusState.fileIds = [];
      hydrusState.metadata.clear();
      const result = await syncFromHydrus({ tags: ['nothing-matches'] });

      expect(result.errors).toEqual([]);
      expect(await titleGroups()).toEqual([]);
    });
  });
});
