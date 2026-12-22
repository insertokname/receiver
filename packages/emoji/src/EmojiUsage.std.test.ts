// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { Emoji } from './Emoji.std.ts';
import { _resetEmojiLocalizer } from './_internal/emojiLocale.std.ts';
import { EmojiSearch } from './EmojiSearch.std.ts';
import {
  _uninstallEmojiUsage,
  EMOJI_USAGE_HALF_LIFE,
  EmojiUsage,
  installEmojiUsage,
  MAX_EMOJI_USAGE_ITEMS,
  MAX_EMOJI_USAGE_QUERIES,
  recordEmojiQuery,
  recordEmojiUse,
} from './EmojiUsage.std.ts';
import type { EmojiUsageData } from './EmojiUsage.std.ts';
import { assert } from './_internal/assert.std.ts';

const NOW = Date.UTC(2026, 11, 9);
const DAY = 24 * 60 * 60 * 1000;

function parent(emoji: string): Emoji.Parent {
  assert(Emoji.isParent(emoji), `not a parent: ${emoji}`);
  return emoji;
}

const PENSIVE = parent('😔');
const PEN = parent('🖊️');
const PENGUIN = parent('🐧');
const HEADSTONE = parent('🪦');

function allParents(): Array<Emoji.Parent> {
  return Emoji.CATEGORY_ORDER.flatMap(category =>
    Emoji.getCategoryParents(category)
  );
}

describe('EmojiUsage', () => {
  test('a use adds 1 to a score that halves every 14 days', () => {
    expect(EMOJI_USAGE_HALF_LIFE).toBe(14 * DAY);
    const usage = new EmojiUsage();
    usage.recordUse(PENSIVE, NOW);
    expect(usage.getUsage(PENSIVE, NOW)).toBe(1);
    expect(usage.getUsage(PENSIVE, NOW + 14 * DAY)).toBeCloseTo(0.5);
    expect(usage.getUsage(PENSIVE, NOW + 28 * DAY)).toBeCloseTo(0.25);

    usage.recordUse(PENSIVE, NOW + 14 * DAY);
    expect(usage.getUsage(PENSIVE, NOW + 14 * DAY)).toBeCloseTo(1.5);
    expect(usage.getUsage(PENSIVE, NOW + 28 * DAY)).toBeCloseTo(0.75);
  });

  test('unused emoji and long unused ones score 0', () => {
    const usage = new EmojiUsage();
    usage.recordUse(PENSIVE, NOW);
    expect(usage.getUsage(PEN, NOW)).toBe(0);
    expect(usage.getUsage(PENSIVE, NOW + 365 * DAY)).toBe(0);
  });

  test('a clock that went back does not inflate scores', () => {
    const usage = new EmojiUsage();
    usage.recordUse(PENSIVE, NOW);
    expect(usage.getUsage(PENSIVE, NOW - 14 * DAY)).toBe(1);
  });

  test('learns queries, for themselves and shorter ones', () => {
    const usage = new EmojiUsage();
    usage.recordQuery(PENSIVE, 'pen', NOW);
    const learned = (query: string) =>
      usage.personalize(query, NOW).learned.get(PENSIVE);
    expect(learned('pen')).toBe(2);
    expect(learned('pe')).toBe(1);
    expect(learned('p')).toBe(1);
    expect(learned('pens')).toBeUndefined();
    expect(learned('en')).toBeUndefined();
    expect(usage.personalize('', NOW).learned.size).toBe(0);
  });

  test('normalizes learned queries like search queries', () => {
    const usage = new EmojiUsage();
    usage.recordQuery(PENSIVE, ' Pén_Sive ', NOW);
    expect(usage.personalize('pen sive', NOW).learned.get(PENSIVE)).toBe(2);
  });

  test('keeps the best queries of an emoji', () => {
    const usage = new EmojiUsage();
    usage.recordQuery(PENSIVE, 'keep', NOW);
    usage.recordQuery(PENSIVE, 'keep', NOW);
    for (let i = 0; i < MAX_EMOJI_USAGE_QUERIES + 2; i += 1) {
      usage.recordQuery(PENSIVE, `query${i}`, NOW + i);
    }
    const [item] = usage.toData().emojis;
    expect(item?.queries.length).toBe(MAX_EMOJI_USAGE_QUERIES);
    const queries = item?.queries.map(q => q.query);
    expect(queries).toContain('keep');
    expect(queries).toContain(`query${MAX_EMOJI_USAGE_QUERIES + 1}`);
    expect(queries).not.toContain('query0');
  });

  test(`keeps at most ${MAX_EMOJI_USAGE_ITEMS} emoji, dropping the lowest score`, () => {
    const parents = allParents().slice(0, MAX_EMOJI_USAGE_ITEMS + 1);
    const first = assert(parents[0]);
    const second = assert(parents[1]);
    const rest = parents.slice(2);
    const usage = new EmojiUsage();
    usage.recordUse(first, NOW);
    usage.recordUse(first, NOW);
    usage.recordUse(second, NOW - 30 * DAY);
    for (const emoji of rest) {
      usage.recordUse(emoji, NOW);
    }
    expect(usage.size).toBe(MAX_EMOJI_USAGE_ITEMS);
    expect(usage.getUsage(first, NOW)).toBe(2);
    expect(usage.getUsage(second, NOW)).toBe(0);
    expect(usage.toData().emojis.map(item => item.emoji)).not.toContain(second);
  });

  test('round trips through stored data', () => {
    const usage = new EmojiUsage();
    usage.recordUse(PENSIVE, NOW);
    usage.recordQuery(PENSIVE, 'pen', NOW);
    usage.recordUse(PEN, NOW - DAY);
    const data = JSON.parse(JSON.stringify(usage.toData())) as unknown;
    const restored = EmojiUsage.fromData(data);
    expect(restored.toData()).toStrictEqual(usage.toData());
    expect(restored.getUsage(PEN, NOW)).toBeCloseTo(0.5 ** (1 / 14));
  });

  test.each([
    undefined,
    null,
    'x',
    42,
    [],
    {},
    { version: 2, emojis: [] },
    { version: 1, emojis: 'x' },
    {
      version: 1,
      emojis: [
        null,
        'x',
        { emoji: 'not an emoji', score: 1, lastUsedAt: NOW, queries: [] },
      ],
    },
    {
      version: 1,
      emojis: [{ emoji: '😔', score: -1, lastUsedAt: NOW, queries: [] }],
    },
    {
      version: 1,
      emojis: [
        { emoji: '😔', score: Number.NaN, lastUsedAt: NOW, queries: [] },
      ],
    },
    {
      version: 1,
      emojis: [{ emoji: '😔', score: 1, lastUsedAt: 'yesterday', queries: [] }],
    },
  ])('starts empty from missing or corrupt data: %j', value => {
    expect(EmojiUsage.fromData(value).size).toBe(0);
  });

  test('keeps the valid parts of partly corrupt data', () => {
    const usage = EmojiUsage.fromData({
      version: 1,
      emojis: [
        { emoji: '🍇', score: 'x' },
        {
          emoji: '😔',
          score: 1,
          lastUsedAt: NOW,
          queries: [
            null,
            { query: '', score: 1, lastUsedAt: NOW },
            { query: 'pen', score: 1, lastUsedAt: NOW },
          ],
        },
        { emoji: '🐧', score: 1, lastUsedAt: NOW, queries: 'x' },
      ],
    });
    expect(usage.size).toBe(2);
    expect(usage.personalize('pen', NOW).learned.get(PENSIVE)).toBe(2);
    expect(usage.getUsage(PENGUIN, NOW)).toBe(1);
  });

  test('seeds small scores from the recent emoji, most recent first', () => {
    const usage = EmojiUsage.fromRecentEmojis([PENSIVE, PEN, PENGUIN], NOW);
    const pensive = usage.getUsage(PENSIVE, NOW);
    const pen = usage.getUsage(PEN, NOW);
    const penguin = usage.getUsage(PENGUIN, NOW);
    expect(pensive).toBeGreaterThan(pen);
    expect(pen).toBeGreaterThan(penguin);
    expect(penguin).toBeGreaterThan(0);
    expect(pensive).toBeLessThan(1);
  });
});

describe('emoji usage in EmojiSearch.search()', () => {
  /** Installs it for the rest of the current test, with a fake clock */
  function install(
    stored?: unknown,
    recentEmojis: ReadonlyArray<Emoji.Parent> = []
  ) {
    vi.useFakeTimers({ now: vi.isFakeTimers() ? Date.now() : NOW });
    onTestFinished(() => {
      _uninstallEmojiUsage();
      vi.useRealTimers();
    });
    const persist = vi.fn<(data: EmojiUsageData) => void>();
    installEmojiUsage({ stored, recentEmojis, persist });
    return persist;
  }

  function setupLocale() {
    Emoji.setupLocale([
      { emoji: '🖊️', rank: 10, tags: ['pen', 'ballpoint'] },
      { emoji: '🐧', rank: 20, tags: ['penguin', 'bird'] },
      { emoji: '😔', rank: 30, tags: ['pensive', 'sad'] },
      { emoji: '🪦', rank: 0, tags: ['headstone', 'rip'] },
    ]);
    onTestFinished(() => {
      _resetEmojiLocalizer();
    });
  }

  test('pen -> 😔 first after picking 😔 for "pen"', () => {
    setupLocale();
    install();
    expect(EmojiSearch.search('pen')[0]).toBe(PEN);

    recordEmojiQuery(PENSIVE, 'pen');
    recordEmojiUse(PENSIVE);
    expect(EmojiSearch.search('pen')[0]).toBe(PENSIVE);
    expect(EmojiSearch.search('pe')[0]).toBe(PENSIVE);
    // Not learned, but used: first among the emoji starting with "pens"
    expect(EmojiSearch.search('pens')[0]).toBe(PENSIVE);
  });

  test('a learned query is a personal shortcut', () => {
    setupLocale();
    install();
    expect(EmojiSearch.search('grave')).not.toContain(HEADSTONE);
    recordEmojiQuery(HEADSTONE, 'grave');
    expect(EmojiSearch.search('grave')[0]).toBe(HEADSTONE);
    expect(EmojiSearch.search('gra')[0]).toBe(HEADSTONE);
  });

  test('usage alone does not lift an emoji over better matches', () => {
    setupLocale();
    install();
    for (let i = 0; i < 10; i += 1) {
      recordEmojiUse(PENGUIN);
    }
    // 🖊️ is an exact match, 🐧 only starts with "pen"
    expect(EmojiSearch.search('pen').slice(0, 2)).toStrictEqual([PEN, PENGUIN]);
  });

  test('saves once a second after the last change', () => {
    const persist = install();
    recordEmojiUse(PENSIVE);
    vi.advanceTimersByTime(500);
    recordEmojiQuery(PENSIVE, 'pen');
    vi.advanceTimersByTime(999);
    expect(persist).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(persist).toHaveBeenCalledOnce();
    const data = persist.mock.calls[0]?.[0];
    expect(data?.emojis).toStrictEqual([
      {
        emoji: PENSIVE,
        score: 1,
        lastUsedAt: NOW,
        queries: [{ query: 'pen', score: 1, lastUsedAt: NOW + 500 }],
      },
    ]);
  });

  test('loads stored data, or seeds from the recent emoji', () => {
    install(
      {
        version: 1,
        emojis: [{ emoji: PENGUIN, score: 3, lastUsedAt: NOW, queries: [] }],
      },
      [PENSIVE]
    );
    recordEmojiUse(PEN);
    vi.runAllTimers();
    _uninstallEmojiUsage();

    const persist = install(undefined, [PENSIVE, PEN]);
    recordEmojiUse(PENGUIN);
    vi.runAllTimers();
    const emojis = persist.mock.calls[0]?.[0].emojis.map(item => item.emoji);
    expect(emojis).toStrictEqual([PENSIVE, PEN, PENGUIN]);
  });

  test('records nothing before it is installed', () => {
    recordEmojiUse(PENSIVE);
    recordEmojiQuery(PENSIVE, 'pen');
    const persist = install();
    vi.runAllTimers();
    expect(persist).not.toHaveBeenCalled();
  });
});
