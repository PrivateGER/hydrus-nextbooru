import { describe, it, expect } from "vitest";
import { SourceType } from "@/generated/prisma/enums";
import {
  dedupeFilmstripGroups,
  windowFilmstrip,
  filmstripRange,
  hiddenRuns,
  selectStrips,
  stripItemLabel,
  FILMSTRIP_RADIUS,
  MAX_EXPANDED_STRIPS,
} from "./filmstrip-groups";

interface TestGroup {
  id: number;
  sourceType: SourceType;
  sourceId: string;
  title: string | null;
  translation: { translatedContent: string } | null;
  sequenceKey: string;
}

function makeGroup(overrides: Partial<TestGroup> & { id: number }): TestGroup {
  return {
    sourceType: SourceType.PIXIV,
    sourceId: String(overrides.id),
    title: null,
    translation: null,
    sequenceKey: "1,2",
    ...overrides,
  };
}

describe("dedupeFilmstripGroups", () => {
  it("keeps groups with distinct members untouched", () => {
    const groups = [makeGroup({ id: 1 }), makeGroup({ id: 2, sequenceKey: "3,4" })];

    const result = dedupeFilmstripGroups(groups);

    expect(result.map((g) => g.id)).toEqual([1, 2]);
    expect(result[0].duplicateGroupIds).toEqual([]);
    expect(result[0].displayTitle).toEqual({
      title: null,
      originalTitle: null,
      titleGroupId: null,
      otherTitleCount: 0,
    });
  });

  it("drops a TITLE group that duplicates a source group, showing its title on the survivor", () => {
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.PIXIV }),
      makeGroup({ id: 2, sourceType: SourceType.TITLE, title: "devils-of-delusion : nangong yu" }),
    ];

    const result = dedupeFilmstripGroups(groups);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(1);
    expect(result[0].duplicateGroupIds).toEqual([2]);
    expect(result[0].displayTitle).toMatchObject({
      title: "devils-of-delusion : nangong yu",
      titleGroupId: 2,
      otherTitleCount: 0,
    });
  });

  it("prefers the non-TITLE survivor even when the TITLE group comes first", () => {
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.TITLE, title: "collection" }),
      makeGroup({ id: 2, sourceType: SourceType.TWITTER }),
    ];

    const result = dedupeFilmstripGroups(groups);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(2);
    expect(result[0].displayTitle.title).toBe("collection");
    expect(result[0].duplicateGroupIds).toEqual([1]);
  });

  it("uses the translated title and keeps the original alongside it", () => {
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.PIXIV }),
      makeGroup({
        id: 2,
        sourceType: SourceType.TITLE,
        title: "妄想エンジェル",
        translation: { translatedContent: "Delusion Angel" },
      }),
    ];

    const [survivor] = dedupeFilmstripGroups(groups);

    expect(survivor.displayTitle).toMatchObject({
      title: "Delusion Angel",
      originalTitle: "妄想エンジェル",
    });
  });

  it("keeps the lowest-id TITLE group when all duplicates are TITLE groups", () => {
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.TITLE, title: "first" }),
      makeGroup({ id: 2, sourceType: SourceType.TITLE, title: "second" }),
    ];

    const result = dedupeFilmstripGroups(groups);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(1);
    expect(result[0].duplicateGroupIds).toEqual([2]);
    expect(result[0].displayTitle).toMatchObject({ title: "first", otherTitleCount: 1 });
  });

  it("shows one title and counts the rest when many titled duplicates collapse", () => {
    // A reused promo image carrying 95 title tags: 95 TITLE groups holding
    // the same two posts. One strip, one title, "+94 other titles".
    const titles = Array.from({ length: 95 }, (_, i) =>
      makeGroup({ id: 100 + i, sourceType: SourceType.TITLE, title: `Title ${i}` })
    );

    const result = dedupeFilmstripGroups([...titles].reverse());

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(100);
    expect(result[0].duplicateGroupIds).toHaveLength(94);
    expect(result[0].displayTitle).toMatchObject({
      title: "Title 0",
      titleGroupId: 100,
      otherTitleCount: 94,
    });
  });

  it("counts other titles only among groups with a title", () => {
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.PIXIV }),
      makeGroup({ id: 2, sourceType: SourceType.TWITTER }),
      makeGroup({ id: 3, sourceType: SourceType.TITLE, title: "a" }),
      makeGroup({ id: 4, sourceType: SourceType.TITLE, title: "b" }),
    ];

    const [survivor] = dedupeFilmstripGroups(groups);

    expect(survivor.id).toBe(1);
    expect(survivor.duplicateGroupIds).toEqual([2, 3, 4]);
    expect(survivor.displayTitle).toMatchObject({ title: "a", otherTitleCount: 1 });
  });

  it("keeps groups with the same members in a different order separate", () => {
    // Same set, different reading order: these are materially different
    // collections and both must render so ?in= can target either.
    const groups = [
      makeGroup({ id: 1, sourceType: SourceType.PIXIV, sequenceKey: "7,8" }),
      makeGroup({ id: 2, sourceType: SourceType.TITLE, title: "reordered", sequenceKey: "8,7" }),
    ];

    const result = dedupeFilmstripGroups(groups);

    expect(result.map((g) => g.id)).toEqual([1, 2]);
    expect(result[0].displayTitle.title).toBeNull();
    expect(result[1].displayTitle.title).toBe("reordered");
  });

  it("preserves the input order of the survivors", () => {
    const groups = [
      makeGroup({ id: 5, sequenceKey: "a" }),
      makeGroup({ id: 3, sourceType: SourceType.TITLE, title: "x", sequenceKey: "b" }),
      makeGroup({ id: 4, sequenceKey: "b" }),
    ];

    expect(dedupeFilmstripGroups(groups).map((g) => g.id)).toEqual([5, 4]);
  });

  it("handles an empty group list", () => {
    expect(dedupeFilmstripGroups([])).toEqual([]);
  });
});

describe("selectStrips", () => {
  const g = (id: number, memberCount = 5) => ({ id, memberCount });

  it("skips single-post groups entirely", () => {
    const { expanded, collapsed } = selectStrips([g(1, 1), g(2, 3), g(3, 1)]);
    expect(expanded.map((x) => x.id)).toEqual([2]);
    expect(collapsed).toEqual([]);
  });

  it("expands the first few groups and collapses the rest in input order", () => {
    const groups = Array.from({ length: 10 }, (_, i) => g(i + 1));
    const { expanded, collapsed } = selectStrips(groups);
    expect(expanded.map((x) => x.id)).toEqual([1, 2, 3].slice(0, MAX_EXPANDED_STRIPS));
    expect(collapsed.map((x) => x.id)).toEqual(
      groups.slice(MAX_EXPANDED_STRIPS).map((x) => x.id)
    );
  });

  it("always expands the navigation group first, even when it sorts late", () => {
    const groups = Array.from({ length: 10 }, (_, i) => g(i + 1));
    const { expanded, collapsed } = selectStrips(groups, 8, 3);
    expect(expanded.map((x) => x.id)).toEqual([8, 1, 2]);
    expect(collapsed.map((x) => x.id)).toEqual([3, 4, 5, 6, 7, 9, 10]);
  });

  it("ignores a navigation group id that is not a multi-post group", () => {
    const { expanded } = selectStrips([g(1), g(2, 1), g(3)], 2, 3);
    expect(expanded.map((x) => x.id)).toEqual([1, 3]);
  });

  it("renders nothing collapsed when everything fits", () => {
    const { expanded, collapsed } = selectStrips([g(1), g(2)], 2, 3);
    expect(expanded.map((x) => x.id)).toEqual([2, 1]);
    expect(collapsed).toEqual([]);
  });
});

describe("filmstripRange", () => {
  const size = 2 * FILMSTRIP_RADIUS + 1;

  it("covers the whole group when it fits", () => {
    expect(filmstripRange(3, 10)).toEqual({ offset: 0, size: 10 });
    expect(filmstripRange(1, size)).toEqual({ offset: 0, size });
  });

  it("centers on the current ordinal in a large group", () => {
    expect(filmstripRange(151, 300)).toEqual({ offset: 150 - FILMSTRIP_RADIUS, size });
  });

  it("clamps to the group bounds without shrinking", () => {
    expect(filmstripRange(1, 300)).toEqual({ offset: 0, size });
    expect(filmstripRange(300, 300)).toEqual({ offset: 300 - size, size });
  });

  it("always contains the current member's neighbours", () => {
    for (const ordinal of [1, 2, 26, 27, 150, 299, 300]) {
      const { offset, size: n } = filmstripRange(ordinal, 300);
      const first = offset + 1;
      const last = offset + n;
      expect(first).toBeLessThanOrEqual(Math.max(1, ordinal - 1));
      expect(last).toBeGreaterThanOrEqual(Math.min(300, ordinal + 1));
    }
  });

  it("windows from the start for an unknown ordinal", () => {
    expect(filmstripRange(0, 300).offset).toBe(0);
    expect(filmstripRange(Number.NaN, 300).offset).toBe(0);
  });
});

describe("hiddenRuns", () => {
  it("reports nothing hidden for a whole group", () => {
    expect(hiddenRuns(0, 10, 10)).toEqual({});
  });

  it("points each run at the hidden ordinal adjacent to the window", () => {
    // Window shows ordinals 101..151 of 300.
    expect(hiddenRuns(100, 51, 300)).toEqual({
      before: { count: 100, nearestOrdinal: 100 },
      after: { count: 149, nearestOrdinal: 152 },
    });
  });

  it("reports only the side that is cut", () => {
    expect(hiddenRuns(0, 51, 300)).toEqual({ after: { count: 249, nearestOrdinal: 52 } });
    expect(hiddenRuns(249, 51, 300)).toEqual({ before: { count: 249, nearestOrdinal: 249 } });
  });
});

describe("stripItemLabel", () => {
  it("names a thumbnail by its ordinal", () => {
    expect(stripItemLabel(3, 15)).toBe("Page 3 of 15");
  });
});

describe("windowFilmstrip", () => {
  const size = 2 * FILMSTRIP_RADIUS + 1;
  const members = (n: number) => Array.from({ length: n }, (_, i) => ({ post: { hash: `h${i}` } }));
  const hashes = (w: { posts: Array<{ post: { hash: string } }> }) => w.posts.map((p) => p.post.hash);

  it("returns the whole group untouched when it fits the window", () => {
    const posts = members(size);
    const w = windowFilmstrip(posts, "h3");
    expect(w).toEqual({ posts, offset: 0, total: size });
  });

  it("centers the window on the current post", () => {
    const posts = members(300);
    const w = windowFilmstrip(posts, "h150");
    expect(w.offset).toBe(150 - FILMSTRIP_RADIUS);
    expect(w.total).toBe(300);
    expect(w.posts).toHaveLength(size);
    expect(hashes(w)[FILMSTRIP_RADIUS]).toBe("h150");
  });

  it("clamps to the start and end without shrinking the window", () => {
    const posts = members(300);
    const start = windowFilmstrip(posts, "h2");
    expect(start.offset).toBe(0);
    expect(hashes(start)[0]).toBe("h0");
    expect(start.posts).toHaveLength(size);

    const end = windowFilmstrip(posts, "h298");
    expect(end.offset).toBe(300 - size);
    expect(hashes(end).at(-1)).toBe("h299");
    expect(end.posts).toHaveLength(size);
  });

  it("windows from the start when the current post is not a member", () => {
    const w = windowFilmstrip(members(300), "missing");
    expect(w.offset).toBe(0);
    expect(hashes(w)[0]).toBe("h0");
    expect(w.posts).toHaveLength(size);
  });
});
