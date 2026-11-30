import { describe, it, expect } from 'vitest';
import {
  deriveTitleSourceId,
  extractTitleGroups,
  extractTitleGroupsFromTags,
  isPlaceholderTitle,
  MAX_TITLE_GROUPS_PER_FILE,
  normalizeTitle,
  parseTitleStoplist,
  stripTitleSeparators,
  titleComparisonKey,
} from '@/lib/hydrus/title-grouper';
import { createMockFileMetadata } from '@/test/mocks/fixtures/hydrus-metadata';

// The legacy 32-bit djb2 hash, kept here only to prove the new scheme avoids a
// real collision it would have produced. Mirrors the removed implementation.
function legacyDjb2(title: string): string {
  let hash = 5381;
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 33) ^ title.charCodeAt(i);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function createMetadataWithTags(tags: string[]) {
  return createMockFileMetadata({
    tags: {
      'all known tags': {
        storage_tags: { '0': tags },
        display_tags: { '0': tags },
      },
    },
  });
}

describe('extractTitleGroups', () => {
  it('should extract from title: tags', () => {
    const metadata = createMetadataWithTags([
      'title:My Series Part 1',
      'artist:john',
    ]);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(1);
    expect(result[0].normalizedTitle).toBe('My Series');
    expect(result[0].position).toBe(1);
  });

  it('should prefer page: tag over title-derived position', () => {
    const metadata = createMetadataWithTags([
      'title:My Series Part 1',
      'page:5',
    ]);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(1);
    expect(result[0].position).toBe(5); // from page: tag, not 1 from title
  });

  it('should deduplicate groups by sourceId', () => {
    const metadata = createMetadataWithTags([
      'title:My Series Part 1',
      'title:My Series (1)', // Same base title
    ]);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(1);
  });

  it('should handle multiple different title groups', () => {
    const metadata = createMetadataWithTags([
      'title:Series A Part 1',
      'title:Series B Chapter 2',
    ]);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(2);
  });

  it('should handle missing metadata gracefully', () => {
    const metadata = createMockFileMetadata({
      tags: {},
    });

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(0);
  });

  it('should skip invalid title groups', () => {
    const metadata = createMetadataWithTags([
      'title:AB', // Too short
      'title:123', // Numeric only
      'title:Valid Title',
    ]);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(1);
    expect(result[0].normalizedTitle).toBe('Valid Title');
  });

  it('uses the lowercased normalized title directly as sourceId', () => {
    const metadata = createMetadataWithTags(['title:My Cool Series Part 3']);

    const result = extractTitleGroups(metadata);

    expect(result).toHaveLength(1);
    expect(result[0].normalizedTitle).toBe('My Cool Series');
    // sourceId is the lowercased base title, not an opaque hash.
    expect(result[0].sourceId).toBe('my cool series');
  });

  it('maps titles differing only by case to the same group (case-insensitive)', () => {
    const lower = extractTitleGroups(createMetadataWithTags(['title:battle royale']));
    const upper = extractTitleGroups(createMetadataWithTags(['title:Battle Royale']));

    expect(lower[0].sourceId).toBe(upper[0].sourceId);
    expect(lower[0].sourceId).toBe('battle royale');
  });
});

describe('deriveTitleSourceId', () => {
  it('returns normal-length titles lowercased verbatim', () => {
    expect(deriveTitleSourceId('Some Long Series Title')).toBe('some long series title');
    expect(deriveTitleSourceId('ALREADY LOWER')).toBe('already lower');
  });

  it('uses a bounded deterministic SHA-256 sourceId for very long titles', () => {
    const longTitle = 'A'.repeat(500);
    const sourceId = deriveTitleSourceId(longTitle);

    expect(sourceId).toMatch(/^title-sha256:[a-f0-9]{64}$/);
    expect(sourceId.length).toBeLessThan(longTitle.length);
    expect(deriveTitleSourceId(longTitle)).toBe(sourceId);
    expect(deriveTitleSourceId(`${longTitle}!`)).not.toBe(sourceId);
  });

  it('counts UTF-8 bytes when deciding whether to hash the title sourceId', () => {
    const multibyteTitle = 'あ'.repeat(81); // 243 bytes once lowercased.

    expect(deriveTitleSourceId(multibyteTitle)).toMatch(/^title-sha256:[a-f0-9]{64}$/);
  });

  it('gives distinct sourceIds for two titles that collided under the old djb2 hash', () => {
    // Real djb2 collision: both titles hash to the same 8-hex string under the
    // legacy scheme, which would have silently merged two unrelated series.
    const a = 'ruex grnvzph';
    const b = 'kjvs xlsasok';

    // Sanity: confirm the collision actually exists in the legacy scheme.
    expect(legacyDjb2(a)).toBe(legacyDjb2(b));

    // New scheme keeps them distinct.
    expect(deriveTitleSourceId(a)).not.toBe(deriveTitleSourceId(b));
    expect(deriveTitleSourceId(a)).toBe(a);
    expect(deriveTitleSourceId(b)).toBe(b);
  });

  it('produces distinct groups end-to-end for the colliding titles via extractTitleGroups', () => {
    // These titles contain no digits, so normalization leaves them intact and
    // they flow through to distinct groups (old hash would merge them).
    const ga = extractTitleGroups(createMetadataWithTags(['title:ruex grnvzph']));
    const gb = extractTitleGroups(createMetadataWithTags(['title:kjvs xlsasok']));

    expect(ga).toHaveLength(1);
    expect(gb).toHaveLength(1);
    expect(ga[0].sourceId).not.toBe(gb[0].sourceId);
  });
});

function titlesOf(tags: string[], extraPlaceholders?: ReadonlySet<string>): string[] {
  return extractTitleGroups(createMetadataWithTags(tags), { extraPlaceholders }).map((g) => g.normalizedTitle);
}

describe('title normalisation', () => {
  it.each([
    ['The Loop - 1/2', 'The Loop'],
    ['ttibas - part 16: mol - 2/3', 'ttibas - part 16: mol'],
    ['succubus empire re-begin- 1/3', 'succubus empire re-begin'],
    ['develop (2) / 3', 'develop (2)'],
    ['develop (2) _ 3', 'develop (2)'],
    ["edgar's escape: 4", "edgar's escape"],
    ['Mol: Chapter 2', 'Mol'],
    ['Foo (1/3', 'Foo'],
  ])('strips separators left after the page number: %s', (raw, base) => {
    expect(normalizeTitle(raw).baseTitle).toBe(base);
  });

  it('keeps the page number as position when stripping separators', () => {
    expect(normalizeTitle('The Loop - 2/2')).toEqual({ baseTitle: 'The Loop', position: 2 });
  });

  it('does not strip a sequel number exposed by separator removal', () => {
    expect(normalizeTitle('the loop 2 - 1/2').baseTitle).toBe('the loop 2');
  });

  it('drops a separator dangling after whitespace even without a page number', () => {
    expect(normalizeTitle('tocs -').baseTitle).toBe('tocs');
    expect(normalizeTitle('kurokawa kidnapped /').baseTitle).toBe('kurokawa kidnapped');
    expect(normalizeTitle('Bar 【').baseTitle).toBe('Bar');
  });

  it('keeps separators that are part of the title', () => {
    expect(normalizeTitle('the mummy -origin-').baseTitle).toBe('the mummy -origin-');
    expect(normalizeTitle('the mummy -origin- 1/3').baseTitle).toBe('the mummy -origin-');
    expect(normalizeTitle('アスカちゃんスク水緊縛 -その3-').baseTitle).toBe('アスカちゃんスク水緊縛 -その3-');
    expect(normalizeTitle('re-begin-').baseTitle).toBe('re-begin-');
    expect(normalizeTitle('Nier: Automata').baseTitle).toBe('Nier: Automata');
    expect(normalizeTitle("she's not going anywhere...").baseTitle).toBe("she's not going anywhere...");
  });

  it('does not read a trailing date as a page fraction', () => {
    expect(normalizeTitle('twitterまとめ2021/06/06')).toEqual({ baseTitle: 'twitterまとめ2021/06/06', position: 0 });
    expect(normalizeTitle('pixivリクエスト納品2024/05').baseTitle).toBe('pixivリクエスト納品2024/05');
    expect(normalizeTitle('skeb2023-05-05').baseTitle).toBe('skeb2023-05-05');
  });

  it('groups separator variants of one work together', () => {
    const a = extractTitleGroups(createMetadataWithTags(['title:develop (2) / 3']));
    const b = extractTitleGroups(createMetadataWithTags(['title:develop (2) _ 4']));
    const c = extractTitleGroups(createMetadataWithTags(['title:develop (2) - 5']));
    expect(a[0].sourceId).toBe('develop (2)');
    expect(b[0].sourceId).toBe(a[0].sourceId);
    expect(c[0].sourceId).toBe(a[0].sourceId);
  });

  it('keeps "(images only)" editions as their own group', () => {
    const [text] = extractTitleGroups(createMetadataWithTags(['title:rubber drones (komi)']));
    const [images] = extractTitleGroups(createMetadataWithTags(['title:rubber drones (komi) (images only)']));
    expect(images.sourceId).not.toBe(text.sourceId);
  });

  it('strips separators from translated text the same way', () => {
    expect(stripTitleSeparators('The Loop -')).toBe('The Loop');
    expect(stripTitleSeparators('The Loop')).toBe('The Loop');
  });
});

describe('placeholder titles', () => {
  it.each([
    'untitled', 'Untitled 3', 'UNTITLED - 2/5', '無題', '无题', 'no title', '【skeb】', '[Commission]',
    'commission 01', 'まとめ', 'rkgk', 'sketch', 'リクエスト', '...', '???', '2020 0212', '❤️',
  ])('rejects %s', (raw) => {
    expect(titlesOf([`title:${raw}`])).toEqual([]);
  });

  it.each([
    'twitterまとめ2021/06/06', 'commission: dominique\'s', 'Untitled Goose Saga', 'sketchbook of mia', 'skeb絵まとめ',
  ])('keeps a real title that merely contains a placeholder word: %s', (raw) => {
    expect(titlesOf([`title:${raw}`])).toHaveLength(1);
  });

  it('matches regardless of case, width and surrounding punctuation', () => {
    expect(isPlaceholderTitle('ＵＮＴＩＴＬＥＤ')).toBe(true);
    expect(isPlaceholderTitle('~ sketch ~')).toBe(true);
    expect(titleComparisonKey('  【Ｓｋｅｂ】 ')).toBe('skeb');
  });

  it('applies an extra stoplist in comparison-key form', () => {
    const extra = new Set(parseTitleStoplist('うずめ\n\n  NTR  \n'));
    expect([...extra]).toEqual(['ntr', 'うずめ']);
    expect(titlesOf(['title:うずめ'], extra)).toEqual([]);
    expect(titlesOf(['title:ntr 77'], extra)).toEqual([]);
    expect(titlesOf(['title:ntr story'], extra)).toEqual(['ntr story']);
    expect(titlesOf(['title:うずめ'])).toEqual(['うずめ']);
  });

  it('parses an empty stoplist to no keys', () => {
    expect(parseTitleStoplist('')).toEqual([]);
    expect(parseTitleStoplist(' \n\r\n ')).toEqual([]);
  });
});

describe('character-name titles', () => {
  it('rejects a title equal to a character tagged on the same file', () => {
    expect(titlesOf(['title:Bowsette', 'character:bowsette'])).toEqual([]);
    expect(titlesOf(['title:tifa lockhart 3', 'character:tifa lockhart'])).toEqual([]);
  });

  it('matches the character without its series qualifier or by its quoted nickname', () => {
    expect(titlesOf(['title:noel', 'character:noel (hololive)'])).toEqual([]);
    expect(titlesOf(['title:D.Va', 'character:hana "d.va" song'])).toEqual([]);
  });

  it('keeps titles that only mention the character', () => {
    expect(titlesOf(['title:tifa lockhart in trouble', 'character:tifa lockhart'])).toEqual(['tifa lockhart in trouble']);
  });

  it('keeps a character-name title when the character is not tagged on the file', () => {
    expect(titlesOf(['title:bowsette'])).toEqual(['bowsette']);
  });

  it('ignores non-character tags with the same name', () => {
    expect(titlesOf(['title:constraints', 'series:constraints'])).toEqual(['constraints']);
    expect(titlesOf(['title:locker room', 'locker room'])).toEqual(['locker room']);
  });
});

describe('reused images with many titles', () => {
  const titles = (n: number) => Array.from({ length: n }, (_, i) => `title:promoted work ${String.fromCharCode(97 + i)}`);

  it(`keeps every group for a file with ${MAX_TITLE_GROUPS_PER_FILE} distinct titles`, () => {
    expect(titlesOf(titles(MAX_TITLE_GROUPS_PER_FILE))).toHaveLength(MAX_TITLE_GROUPS_PER_FILE);
  });

  it('joins no title group when a file carries more distinct titles than the cap', () => {
    expect(titlesOf(titles(MAX_TITLE_GROUPS_PER_FILE + 1))).toEqual([]);
    expect(titlesOf(titles(26))).toEqual([]);
  });

  it('counts titles after normalisation, so page variants of one title count once', () => {
    const pages = Array.from({ length: 30 }, (_, i) => `title:one work ${i + 1}`);
    expect(titlesOf(pages)).toEqual(['one work']);
  });

  it('does not count rejected titles towards the cap', () => {
    const tags = [...titles(MAX_TITLE_GROUPS_PER_FILE), 'title:untitled', 'title:...', 'title:bowsette', 'character:bowsette'];
    expect(titlesOf(tags)).toHaveLength(MAX_TITLE_GROUPS_PER_FILE);
  });
});

describe('positions', () => {
  it('does not depend on the order of title tags that name the same work', () => {
    const forward = extractTitleGroupsFromTags(['title:lost in the cave', 'title:lost in the cave - pg3']);
    const backward = extractTitleGroupsFromTags(['title:lost in the cave - pg3', 'title:lost in the cave']);
    expect(forward).toEqual([expect.objectContaining({ sourceId: 'lost in the cave', position: 3 })]);
    expect(backward).toEqual(forward);
  });

  it('does not depend on the order of page: tags', () => {
    expect(extractTitleGroupsFromTags(['title:work', 'page:7', 'page:2'])[0].position).toBe(2);
    expect(extractTitleGroupsFromTags(['page:2', 'title:work', 'page:7'])[0].position).toBe(2);
  });

  it('lets a page: tag win over page numbers in titles', () => {
    expect(extractTitleGroupsFromTags(['title:work 3', 'title:work 1', 'page:9'])[0].position).toBe(9);
  });
});

describe('extractTitleGroupsFromTags', () => {
  it('groups stored tag strings exactly like file metadata', () => {
    const tags = ['title:The Loop - 1/2', 'page:7', 'character:tifa lockhart', 'title:tifa lockhart', 'artist:someone'];
    expect(extractTitleGroupsFromTags(tags)).toEqual(extractTitleGroups(createMetadataWithTags(tags)));
    expect(extractTitleGroupsFromTags(tags)).toEqual([
      expect.objectContaining({ sourceId: 'the loop', normalizedTitle: 'The Loop', position: 7 }),
    ]);
  });
});
