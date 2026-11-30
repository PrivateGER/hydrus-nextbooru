import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ prisma: {} }));

import {
  normalizeTitleStoplistInput,
  titleGroupRulesFor,
  TITLE_STOPLIST_LIMITS,
} from './title-group-settings';
import { TITLE_GROUP_RULES_VERSION } from './title-grouper';

describe('titleGroupRulesFor', () => {
  it('fingerprints an empty stoplist as the bare rules version', () => {
    expect(titleGroupRulesFor('').fingerprint).toBe(`v${TITLE_GROUP_RULES_VERSION}`);
    expect(titleGroupRulesFor(' \n ').fingerprint).toBe(`v${TITLE_GROUP_RULES_VERSION}`);
  });

  it('changes the fingerprint when the effective stoplist changes', () => {
    const empty = titleGroupRulesFor('').fingerprint;
    const one = titleGroupRulesFor('うずめ').fingerprint;
    const two = titleGroupRulesFor('うずめ\nntr').fingerprint;
    expect(new Set([empty, one, two]).size).toBe(3);
  });

  it('ignores order, case, width and duplicates when fingerprinting', () => {
    expect(titleGroupRulesFor('NTR\nうずめ\nntr').fingerprint).toBe(titleGroupRulesFor('うずめ\nＮＴＲ').fingerprint);
  });

  it('exposes the stoplist as comparison keys', () => {
    expect([...titleGroupRulesFor('【Box】\nNTR').extraPlaceholders]).toEqual(['box', 'ntr']);
  });
});

describe('normalizeTitleStoplistInput', () => {
  it('trims lines and drops blank and duplicate ones', () => {
    expect(normalizeTitleStoplistInput('  うずめ \n\n ntr\r\nntr\n')).toEqual({ text: 'うずめ\nntr' });
  });

  it('accepts an empty list', () => {
    expect(normalizeTitleStoplistInput('')).toEqual({ text: '' });
  });

  it('rejects non-strings and oversized input', () => {
    expect(normalizeTitleStoplistInput(42)).toHaveProperty('error');
    expect(normalizeTitleStoplistInput('x'.repeat(TITLE_STOPLIST_LIMITS.maxEntryLength + 1))).toHaveProperty('error');
    const tooMany = Array.from({ length: TITLE_STOPLIST_LIMITS.maxEntries + 1 }, (_, i) => `title ${i}`).join('\n');
    expect(normalizeTitleStoplistInput(tooMany)).toHaveProperty('error');
  });
});
