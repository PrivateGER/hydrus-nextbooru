import { prisma } from "@/lib/db";
import { Prisma, SourceType } from "@/generated/prisma/client";
import { invalidateAllCaches } from "@/lib/cache";
import { bumpTagStatsGeneration } from "@/lib/recommendations";
import { syncLog } from "@/lib/logger";
import { deriveTitleSourceId, extractTitleGroupsFromTags, stripTitleSeparators } from "./title-grouper";
import {
  loadTitleGroupRules,
  markTitleGroupsReconciled,
  titleGroupsNeedReconcile,
  type TitleGroupRules,
} from "./title-group-settings";

// Posts whose stored tags are regrouped per read (keyset pages over Post.id).
const POST_PAGE_SIZE = 2000;
// Posts whose TITLE links are rewritten per transaction.
const LINK_BATCH_POSTS = 500;
const TRANSACTION_OPTIONS = {
  timeout: 60000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

export interface TitleGroupReconcileSummary {
  postsScanned: number;
  postsChanged: number;
  linksAdded: number;
  linksRemoved: number;
  positionsUpdated: number;
  groupsRenamed: number;
  groupsCreated: number;
  groupsDeleted: number;
  translationsCarried: number;
}

interface DesiredLink {
  key: string;
  position: number;
}

interface ExistingGroup {
  id: number;
  sourceId: string;
  title: string | null;
}

interface RenamePlan {
  groupId: number;
  fromSourceId: string;
  toSourceId: string;
  toTitle: string;
  /** Translated text for the new title when the rename only strips separators. */
  carryTranslation: boolean;
}

/**
 * Regroup the stored title tags of every post under the current title rules
 * and converge TITLE groups and links on the result, without Hydrus.
 *
 * Sync re-derives a post's groups whenever it processes the post, but a rule
 * change would otherwise only reach posts a later full sync rewrites, and a
 * changed key (e.g. "The Loop -" -> "The Loop") would come back as a new group
 * with a new id. Here a re-keyed title keeps its group row: the existing group
 * sharing most members with the new key is renamed in place, so /groups/<id>
 * links and per-group reading progress survive, and its title translation is
 * carried over when the rename only strips trailing separators.
 *
 * Every step is idempotent and each batch is its own transaction, so an
 * interrupted run is simply repeated. Callers must hold the sync lock: sync
 * is the only other writer of TITLE groups.
 */
export async function reconcileTitleGroups(rules: TitleGroupRules): Promise<TitleGroupReconcileSummary> {
  const summary: TitleGroupReconcileSummary = {
    postsScanned: 0,
    postsChanged: 0,
    linksAdded: 0,
    linksRemoved: 0,
    positionsUpdated: 0,
    groupsRenamed: 0,
    groupsCreated: 0,
    groupsDeleted: 0,
    translationsCarried: 0,
  };

  // 1. What every post's title groups should be under the current rules.
  const desired = new Map<number, DesiredLink[]>();
  const titleForKey = new Map<string, string>();
  let cursor = 0;
  for (;;) {
    const page = await prisma.$queryRaw<{ id: number }[]>`
      SELECT id FROM "Post" WHERE id > ${cursor} ORDER BY id LIMIT ${POST_PAGE_SIZE}
    `;
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;
    summary.postsScanned += page.length;

    const ids = page.map((row) => row.id);
    const tagsByPost = await loadTitleTags(ids);
    for (const [postId, tags] of tagsByPost) {
      const groups = extractTitleGroupsFromTags(tags, rules);
      if (groups.length === 0) continue;
      desired.set(postId, groups.map((g) => ({ key: g.sourceId, position: g.position })));
      for (const g of groups) {
        if (!titleForKey.has(g.sourceId)) titleForKey.set(g.sourceId, g.normalizedTitle);
      }
    }
    if (page.length < POST_PAGE_SIZE) break;
  }

  // 2. Current TITLE groups and links.
  const existingGroups = await prisma.$queryRaw<ExistingGroup[]>`
    SELECT id, "sourceId", title FROM "Group" WHERE "sourceType" = 'TITLE'
  `;
  const groupByKey = new Map(existingGroups.map((g) => [g.sourceId, g]));
  const existingLinks = await prisma.$queryRaw<{ postId: number; groupId: number }[]>`
    SELECT pg."postId", pg."groupId"
    FROM "PostGroup" pg
    JOIN "Group" g ON g.id = pg."groupId"
    WHERE g."sourceType" = 'TITLE'
  `;
  const linkedGroupsByPost = new Map<number, number[]>();
  const memberCount = new Map<number, number>();
  for (const link of existingLinks) {
    memberCount.set(link.groupId, (memberCount.get(link.groupId) ?? 0) + 1);
    const list = linkedGroupsByPost.get(link.postId);
    if (list) list.push(link.groupId);
    else linkedGroupsByPost.set(link.postId, [link.groupId]);
  }

  // 3. Resolve every desired key to a group: existing row, renamed row, or new row.
  const membersOfMissingKey = new Map<string, number[]>();
  for (const [postId, links] of desired) {
    for (const { key } of links) {
      if (groupByKey.has(key)) continue;
      const members = membersOfMissingKey.get(key);
      if (members) members.push(postId);
      else membersOfMissingKey.set(key, [postId]);
    }
  }
  const desiredKeys = new Set<string>();
  for (const links of desired.values()) for (const { key } of links) desiredKeys.add(key);
  const dyingGroups = new Map(
    existingGroups.filter((g) => !desiredKeys.has(g.sourceId)).map((g) => [g.id, g])
  );

  const renames: RenamePlan[] = [];
  const toCreate: { sourceId: string; title: string }[] = [];
  const missingKeys = [...membersOfMissingKey.entries()].sort(
    (a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  );
  for (const [key, members] of missingKeys) {
    const overlap = new Map<number, number>();
    for (const postId of members) {
      for (const groupId of linkedGroupsByPost.get(postId) ?? []) {
        if (dyingGroups.has(groupId)) overlap.set(groupId, (overlap.get(groupId) ?? 0) + 1);
      }
    }
    // Rename only a group most of whose files move to the new key ("The Loop
    // -" -> "The Loop"); a dying label sharing a few files ("untitled") must
    // not hand its id to an unrelated work.
    let best: ExistingGroup | undefined;
    let bestOverlap = 0;
    for (const [groupId, count] of overlap) {
      if (count * 2 <= (memberCount.get(groupId) ?? 0)) continue;
      if (count > bestOverlap || (count === bestOverlap && best && groupId < best.id)) {
        best = dyingGroups.get(groupId);
        bestOverlap = count;
      }
    }
    const title = titleForKey.get(key) ?? key;
    if (!best) {
      toCreate.push({ sourceId: key, title });
      continue;
    }
    dyingGroups.delete(best.id);
    // Keep the old display casing when the new key is the old title minus
    // trailing separators; only then does its translation still apply.
    const stripped = best.title ? stripTitleSeparators(best.title) : "";
    const separatorStrip = stripped !== "" && stripped !== best.title && deriveTitleSourceId(stripped) === key;
    renames.push({
      groupId: best.id,
      fromSourceId: best.sourceId,
      toSourceId: key,
      toTitle: separatorStrip ? stripped : title,
      carryTranslation: separatorStrip,
    });
  }

  const groupIdByKey = new Map<string, number>();
  for (const g of existingGroups) if (desiredKeys.has(g.sourceId)) groupIdByKey.set(g.sourceId, g.id);

  if (renames.length > 0) {
    const carried = await applyRenames(renames);
    summary.groupsRenamed = renames.length;
    summary.translationsCarried = carried;
    for (const r of renames) groupIdByKey.set(r.toSourceId, r.groupId);
  }
  if (toCreate.length > 0) {
    const created = await createGroups(toCreate);
    summary.groupsCreated = created.inserted;
    for (const [key, id] of created.ids) groupIdByKey.set(key, id);
  }

  // 4. Rewrite links, a batch of posts per transaction.
  const postIds = [...new Set([...desired.keys(), ...linkedGroupsByPost.keys()])].sort((a, b) => a - b);
  for (let i = 0; i < postIds.length; i += LINK_BATCH_POSTS) {
    const batch = postIds.slice(i, i + LINK_BATCH_POSTS);
    const result = await rewriteLinks(batch, desired, groupIdByKey);
    summary.linksAdded += result.added;
    summary.linksRemoved += result.removed;
    summary.positionsUpdated += result.positionsUpdated;
    summary.postsChanged += result.postsChanged;
  }

  // 5. Groups no file belongs to any more (and any left empty before).
  summary.groupsDeleted = await prisma.$executeRaw`
    DELETE FROM "Group" g
    WHERE g."sourceType" = 'TITLE'
      AND NOT EXISTS (SELECT 1 FROM "PostGroup" pg WHERE pg."groupId" = g.id)
  `;

  const changed = summary.postsChanged > 0 || summary.groupsRenamed > 0 || summary.groupsDeleted > 0;
  if (changed) {
    // Group membership reshapes recommendation neighbourhoods and listings.
    await bumpTagStatsGeneration();
    invalidateAllCaches();
  }
  return summary;
}

/** title:/page: tags plus character tags of the given posts, as Hydrus-style tag strings. */
async function loadTitleTags(postIds: number[]): Promise<Map<number, string[]>> {
  const rows = await prisma.$queryRaw<{ postId: number; name: string }[]>`
    SELECT pt."postId", t.name
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = ANY(${postIds}::int[])
      AND t.category = 'GENERAL'
      AND (t.name ILIKE 'title:%' OR t.name ILIKE 'page:%')
    ORDER BY pt."postId", t.id
  `;
  const tagsByPost = new Map<number, string[]>();
  const titled: number[] = [];
  for (const row of rows) {
    const list = tagsByPost.get(row.postId);
    if (list) list.push(row.name);
    else tagsByPost.set(row.postId, [row.name]);
  }
  for (const [postId, tags] of tagsByPost) {
    if (tags.some((tag) => tag.toLowerCase().startsWith("title:"))) titled.push(postId);
    else tagsByPost.delete(postId);
  }
  if (titled.length === 0) return tagsByPost;

  // Character tags are stored without their namespace; restore one so the
  // grouper recognises them exactly as it does in Hydrus metadata.
  const characters = await prisma.$queryRaw<{ postId: number; name: string }[]>`
    SELECT pt."postId", t.name
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = ANY(${titled}::int[])
      AND t.category = 'CHARACTER'
    ORDER BY pt."postId", t.id
  `;
  for (const row of characters) tagsByPost.get(row.postId)?.push(`character:${row.name}`);
  return tagsByPost;
}

/**
 * Rename groups in place, carrying translations for separator-only renames.
 * Guarded by the old sourceId so a repeated run is a no-op.
 */
async function applyRenames(renames: RenamePlan[]): Promise<number> {
  const carryIds = renames.filter((r) => r.carryTranslation).map((r) => r.groupId);
  const translations = carryIds.length === 0
    ? []
    : await prisma.$queryRaw<{ id: number; translatedContent: string }[]>`
        SELECT g.id, ct."translatedContent"
        FROM "Group" g
        JOIN "ContentTranslation" ct ON ct."contentHash" = g."titleHash"
        WHERE g.id = ANY(${carryIds}::int[])
      `;
  const translatedById = new Map(translations.map((t) => [t.id, t.translatedContent]));

  let carried = 0;
  await prisma.$transaction(async (tx) => {
    const carry = renames.filter((r) => translatedById.has(r.groupId));
    if (carry.length > 0) {
      const oldIds = carry.map((r) => r.groupId);
      const newTitles = carry.map((r) => r.toTitle);
      const newTexts = carry.map((r) => {
        const text = translatedById.get(r.groupId)!;
        return stripTitleSeparators(text) || text;
      });
      carried = await tx.$executeRaw`
        INSERT INTO "ContentTranslation" ("contentHash", "translatedContent", "sourceLanguage", "targetLanguage", "translatedAt")
        SELECT encode(digest(u.new_title, 'sha256'), 'hex'), u.new_text, ct."sourceLanguage", ct."targetLanguage", ct."translatedAt"
        FROM unnest(${oldIds}::int[], ${newTitles}::text[], ${newTexts}::text[]) AS u(group_id, new_title, new_text)
        JOIN "Group" g ON g.id = u.group_id
        JOIN "ContentTranslation" ct ON ct."contentHash" = g."titleHash"
        ON CONFLICT ("contentHash") DO NOTHING
      `;
    }

    await tx.$executeRaw`
      UPDATE "Group" g
      SET "sourceId" = u.to_source_id, title = u.to_title
      FROM unnest(
        ${renames.map((r) => r.groupId)}::int[],
        ${renames.map((r) => r.fromSourceId)}::text[],
        ${renames.map((r) => r.toSourceId)}::text[],
        ${renames.map((r) => r.toTitle)}::text[]
      ) AS u(group_id, from_source_id, to_source_id, to_title)
      WHERE g.id = u.group_id
        AND g."sourceType" = 'TITLE'
        AND g."sourceId" = u.from_source_id
    `;
  }, TRANSACTION_OPTIONS);
  return carried;
}

async function createGroups(
  groups: { sourceId: string; title: string }[]
): Promise<{ inserted: number; ids: Map<string, number> }> {
  const sourceIds = groups.map((g) => g.sourceId);
  const titles = groups.map((g) => g.title);
  return prisma.$transaction(async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO "Group" ("sourceType", "sourceId", "title")
      SELECT 'TITLE'::"SourceType", u.source_id, u.title
      FROM unnest(${sourceIds}::text[], ${titles}::text[]) AS u(source_id, title)
      ON CONFLICT ("sourceType", "sourceId") DO NOTHING
    `;
    const rows = await tx.$queryRaw<{ id: number; sourceId: string }[]>`
      SELECT id, "sourceId" FROM "Group"
      WHERE "sourceType" = ${SourceType.TITLE}::"SourceType" AND "sourceId" = ANY(${sourceIds}::text[])
    `;
    return { inserted, ids: new Map(rows.map((r) => [r.sourceId, r.id])) };
  }, TRANSACTION_OPTIONS);
}

/**
 * Make the TITLE links of `postIds` match `desired`, reading the current
 * links inside the transaction so the diff never acts on a stale snapshot.
 */
async function rewriteLinks(
  postIds: number[],
  desired: Map<number, DesiredLink[]>,
  groupIdByKey: Map<string, number>
): Promise<{ added: number; removed: number; positionsUpdated: number; postsChanged: number }> {
  return prisma.$transaction(async (tx) => {
    const current = await tx.$queryRaw<{ postId: number; groupId: number; position: number }[]>`
      SELECT pg."postId", pg."groupId", pg.position
      FROM "PostGroup" pg
      JOIN "Group" g ON g.id = pg."groupId"
      WHERE pg."postId" = ANY(${postIds}::int[]) AND g."sourceType" = 'TITLE'
    `;
    const currentByPost = new Map<number, Map<number, number>>();
    for (const link of current) {
      let links = currentByPost.get(link.postId);
      if (!links) currentByPost.set(link.postId, (links = new Map()));
      links.set(link.groupId, link.position);
    }

    const delPosts: number[] = [];
    const delGroups: number[] = [];
    const upPosts: number[] = [];
    const upGroups: number[] = [];
    const upPositions: number[] = [];
    const changedPosts = new Set<number>();
    let added = 0;
    let positionsUpdated = 0;

    for (const postId of postIds) {
      const have = currentByPost.get(postId) ?? new Map<number, number>();
      const want = new Map<number, number>();
      for (const { key, position } of desired.get(postId) ?? []) {
        const groupId = groupIdByKey.get(key);
        if (groupId === undefined) throw new Error(`Title group "${key}" was not resolved`);
        if (!want.has(groupId)) want.set(groupId, position);
      }
      for (const groupId of have.keys()) {
        if (!want.has(groupId)) {
          delPosts.push(postId);
          delGroups.push(groupId);
          changedPosts.add(postId);
        }
      }
      for (const [groupId, position] of want) {
        const existing = have.get(groupId);
        if (existing === position) continue;
        if (existing === undefined) added++;
        else positionsUpdated++;
        upPosts.push(postId);
        upGroups.push(groupId);
        upPositions.push(position);
        changedPosts.add(postId);
      }
    }

    if (delPosts.length > 0) {
      await tx.$executeRaw`
        DELETE FROM "PostGroup" pg
        USING unnest(${delPosts}::int[], ${delGroups}::int[]) AS u(post_id, group_id)
        WHERE pg."postId" = u.post_id AND pg."groupId" = u.group_id
      `;
    }
    if (upPosts.length > 0) {
      await tx.$executeRaw`
        INSERT INTO "PostGroup" ("postId", "groupId", position)
        SELECT u.post_id, u.group_id, u.position
        FROM unnest(${upPosts}::int[], ${upGroups}::int[], ${upPositions}::int[]) AS u(post_id, group_id, position)
        ON CONFLICT ("postId", "groupId") DO UPDATE
        SET position = EXCLUDED.position
        WHERE "PostGroup".position IS DISTINCT FROM EXCLUDED.position
      `;
    }
    if (changedPosts.size > 0) {
      // Same scope as invalidateRecommendationsForPost, batched: the changed
      // posts' own lists and every list that recommended one of them.
      const changed = [...changedPosts];
      await tx.$executeRaw`
        DELETE FROM "PostRecommendation"
        WHERE "postId" = ANY(${changed}::int[])
           OR "postId" IN (
             SELECT DISTINCT "postId" FROM "PostRecommendation" WHERE "recommendedId" = ANY(${changed}::int[])
           )
      `;
    }

    return { added, removed: delPosts.length, positionsUpdated, postsChanged: changedPosts.size };
  }, TRANSACTION_OPTIONS);
}

/**
 * Reconcile stored title groups if the rules (code version or extra
 * stoplist) changed since the last reconciliation, then return the rules for
 * the sync to group new files with. The caller must hold the sync lock.
 */
export async function ensureTitleGroupRules(): Promise<TitleGroupRules> {
  const rules = await loadTitleGroupRules();
  if (!(await titleGroupsNeedReconcile(rules))) return rules;

  const startedAt = Date.now();
  const summary = await reconcileTitleGroups(rules);
  await markTitleGroupsReconciled(rules);
  syncLog.info(
    { ...summary, rules: rules.fingerprint, durationMs: Date.now() - startedAt },
    "Title groups reconciled with current grouping rules"
  );
  return rules;
}
