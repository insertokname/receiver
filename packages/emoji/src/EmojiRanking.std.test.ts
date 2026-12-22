// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, onTestFinished, test } from 'vitest';
import { Emoji } from './Emoji.std.ts';
import { _toEmojiCompletionQuery } from './_internal/completion.std.ts';
import type {
  EmojiSearchItem,
  EmojiSearchPersonalization,
} from './EmojiRanking.std.ts';
import {
  createEmojiSearchIndex,
  setEmojiSearchPersonalizer,
} from './EmojiRanking.std.ts';
import { assert } from './_internal/assert.std.ts';

function parent(emoji: string): Emoji.Parent {
  assert(Emoji.isParent(emoji), `not a parent: ${emoji}`);
  return emoji;
}

function normalize(input: string): string {
  return _toEmojiCompletionQuery(input as Emoji.ShortName);
}

type Item = Readonly<{
  emoji: string;
  rank?: number;
  names: ReadonlyArray<string>;
}>;

function createIndex(items: ReadonlyArray<Item>) {
  const searchItems: Array<EmojiSearchItem> = items.map(item => {
    const [completion, ...completionAlts] = item.names.map(normalize);
    return {
      parent: parent(item.emoji),
      rank: item.rank ?? 0,
      completion: completion ?? '',
      completionAlts,
      emoticon: null,
      emoticonAlts: [],
    };
  });
  const index = createEmojiSearchIndex(searchItems, normalize);
  return (query: string, limit = 200) => index.search(normalize(query), limit);
}

function personalize(
  personalization: Partial<{
    usage: Record<string, number>;
    learned: Record<string, number>;
  }>
): void {
  const value: EmojiSearchPersonalization = {
    getUsage: emoji => personalization.usage?.[emoji] ?? 0,
    learned: new Map(
      Object.entries(personalization.learned ?? {}).map(([emoji, score]) => [
        parent(emoji),
        score,
      ])
    ),
  };
  setEmojiSearchPersonalizer(() => value);
  onTestFinished(() => {
    setEmojiSearchPersonalizer(null);
  });
}

describe('emoji search ranking', () => {
  test('ranks exact > prefix > word prefix > substring > typo', () => {
    const search = createIndex([
      { emoji: '😀', rank: 1, names: ['grinning', 'regrave'] }, // substring
      { emoji: '😃', rank: 2, names: ['smiley', 'grape'] }, // typo
      { emoji: '😄', rank: 3, names: ['smile', 'old grave'] }, // word prefix
      { emoji: '😁', rank: 4, names: ['grin', 'gravestone'] }, // prefix
      { emoji: '😆', rank: 5, names: ['laughing', 'x', 'grave'] }, // exact
    ]);
    expect(search('grave')).toStrictEqual(['😆', '😁', '😄', '😀', '😃']);
  });

  test('scores an emoji by its best matching keyword', () => {
    const search = createIndex([
      { emoji: '😀', rank: 1, names: ['grinning', 'dead inside', 'dead'] },
      { emoji: '😃', rank: 2, names: ['deadline', 'smiley'] },
    ]);
    // 😀's first matching keyword is only a word prefix, its best is exact
    expect(search('dead')).toStrictEqual(['😀', '😃']);
  });

  test('within a tier, earlier keywords and popular emoji first', () => {
    const search = createIndex([
      { emoji: '😀', rank: 50, names: ['a', 'b', 'c', 'd', 'e', 'f', 'dead'] },
      { emoji: '😃', rank: 60, names: ['a', 'b', 'dead'] },
      { emoji: '😄', rank: 0, names: ['a', 'dead'] },
      { emoji: '😁', rank: 1, names: ['dead'] },
    ]);
    expect(search('dead')).toStrictEqual(['😁', '😃', '😀', '😄']);
  });

  test('unranked emoji come after ranked ones with the same keyword position', () => {
    const search = createIndex([
      { emoji: '😀', rank: 0, names: ['dead'] },
      { emoji: '😃', rank: 1800, names: ['dead'] },
    ]);
    expect(search('dead')).toStrictEqual(['😃', '😀']);
  });

  test('single characters match the start of names and keywords only', () => {
    const search = createIndex([
      { emoji: '😀', rank: 1, names: ['xo'] },
      { emoji: '😃', rank: 2, names: ['ox'] },
      { emoji: '😄', rank: 3, names: ['x', 'o'] },
    ]);
    expect(search('o')).toStrictEqual(['😄', '😃']);
  });

  test('typos only fill up a short list of real matches', () => {
    const items: Array<Item> = [{ emoji: '🍇', rank: 1, names: ['grape'] }];
    const real = Array.from(
      Emoji.getCategoryParents(Emoji.Category.FOOD_AND_DRINK)
    )
      .filter(emoji => emoji !== '🍇')
      .slice(0, 10);
    const search = createIndex([
      ...items,
      ...real.map((emoji, i) => ({
        emoji,
        rank: i + 2,
        names: [`grave ${i}`],
      })),
    ]);
    // 10 real matches: no typo
    expect(search('grave')).not.toContain('🍇');

    const few = createIndex([
      ...items,
      ...real
        .slice(0, 3)
        .map((emoji, i) => ({ emoji, rank: i + 2, names: [`grave ${i}`] })),
    ]);
    expect(few('grave')).toStrictEqual([...real.slice(0, 3), '🍇']);
  });

  test('usage orders emoji within a tier, never across tiers', () => {
    const search = createIndex([
      { emoji: '😀', rank: 1, names: ['smile'] },
      { emoji: '😃', rank: 2, names: ['smile'] },
      { emoji: '😄', rank: 3, names: ['smiley'] },
      { emoji: '😁', rank: 4, names: ['big smile'] },
      { emoji: '😆', rank: 5, names: ['smole'] }, // typo
    ]);
    expect(search('smile')).toStrictEqual(['😀', '😃', '😄', '😁', '😆']);
    personalize({ usage: { '😃': 1, '😁': 0.5, '😄': 0.1, '😆': 100 } });
    expect(search('smile')).toStrictEqual(['😃', '😀', '😄', '😁', '😆']);
  });

  test('learned queries come first, even without a textual match', () => {
    const search = createIndex([
      { emoji: '😀', rank: 1, names: ['pen'] },
      { emoji: '😔', rank: 2, names: ['pensive'] },
      { emoji: '🪦', rank: 0, names: ['headstone'] },
    ]);
    personalize({ learned: { '😔': 1, '🪦': 3 } });
    expect(search('pen')).toStrictEqual(['🪦', '😔', '😀']);
  });

  test('learned queries count as real matches for typos', () => {
    const search = createIndex([
      { emoji: '🍇', rank: 1, names: ['grape'] },
      ...Array.from(Emoji.getCategoryParents(Emoji.Category.ANIMALS_AND_NATURE))
        .slice(0, 8)
        .map((emoji, i) => ({ emoji, rank: i + 2, names: [`animal ${i}`] })),
    ]);
    expect(search('grave')).toStrictEqual(['🍇']);
    personalize({
      learned: Object.fromEntries(
        Emoji.getCategoryParents(Emoji.Category.ANIMALS_AND_NATURE)
          .slice(0, 8)
          .map(emoji => [emoji, 1])
      ),
    });
    expect(search('grave')).not.toContain('🍇');
  });
});
