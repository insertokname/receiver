// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, onTestFinished, test } from 'vitest';
import { Emoji } from './Emoji.std.ts';
import { _resetEmojiLocalizer } from './_internal/emojiLocale.std.ts';
import { EmojiSearch } from './EmojiSearch.std.ts';
import { assert } from './_internal/assert.std.ts';

function parent(emoji: string): Emoji.Parent {
  assert(Emoji.isParent(emoji), `not a parent: ${emoji}`);
  return emoji;
}

/**
 * Signal's English keyword index (emoji-index-en.json), as the web build
 * ships it; there after web/scripts/emoji-index.mjs (renderer/build.sh).
 */
const EN_INDEX_DIR = new URL(
  '../../../web/dist/optional-resources/',
  import.meta.url
);
const EN_INDEX_FILE = existsSync(EN_INDEX_DIR)
  ? readdirSync(EN_INDEX_DIR).find(name =>
      /^emoji-index-en-[0-9a-f]+\.json$/.test(name)
    )
  : undefined;

describe.runIf(EN_INDEX_FILE != null)(
  "emoji search ranking with Signal's English keywords",
  () => {
    function setup() {
      const data = JSON.parse(
        readFileSync(new URL(assert(EN_INDEX_FILE), EN_INDEX_DIR), 'utf8')
      ) as Emoji.EmojiLocaleData;
      Emoji.setupLocale(data);
      onTestFinished(() => {
        _resetEmojiLocalizer();
      });
    }

    function position(query: string, emoji: string): number {
      return EmojiSearch.search(query, 50).indexOf(parent(emoji));
    }

    test.each([
      ['grave', '🪦', 0],
      ['lol', '😂', 0],
      ['cry', '😢', 0],
      ['dead', '💀', 0],
      ['sad', '😭', 0],
      ['heart', '❤️', 0],
      ['thumbs', '👍', 0],
      ['rip', '🪦', 0],
      ['thinkin', '🤔', 0],
    ])('%s: %s at %i', (query, emoji, expected) => {
      setup();
      expect(position(query, emoji)).toBe(expected);
    });

    test('sad: 😔 near the top', () => {
      setup();
      const at = position('sad', '😔');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(10);
    });

    test('typos never come before real matches', () => {
      setup();
      const results = EmojiSearch.search('grave', 50);
      expect(results[0]).toBe('🪦');
      // Only one real match, typos fill up to 8
      expect(results).toHaveLength(8);
      expect(results.indexOf(parent('🚀'))).toBeGreaterThan(0);
    });
  }
);
