// SPDX-License-Identifier: AGPL-3.0-only
//
// Signal's emoji search keywords (emoji-index-<locale>.json), which Desktop
// downloads from Signal's update server (app/OptionalResourceService.main.ts):
// here static files of the site (emoji-index/<locale>.json, from
// scripts/emoji-index.mjs), checked against the SHA-512 digests Desktop pins.
//
// People type English emoji names in any language, so another locale's
// keywords come with the English ones after them.

import localAssets from 'virtual:web-local-assets';

export type EmojiIndexItem = {
  emoji: string;
  shortName: string;
  tags: Array<string>;
  rank: number;
};

const BASE = new URL('./emoji-index/', document.baseURI);
const ENGLISH = 'en';
const TIMEOUT_MS = 60_000;

function isItem(value: unknown): value is EmojiIndexItem {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const item = value as Partial<EmojiIndexItem>;
  return (
    typeof item.emoji === 'string' &&
    typeof item.shortName === 'string' &&
    Array.isArray(item.tags) &&
    item.tags.every(tag => typeof tag === 'string') &&
    typeof item.rank === 'number'
  );
}

async function fetchIndex(locale: string): Promise<Array<EmojiIndexItem>> {
  const integrity = localAssets.emojiIndex[locale];
  if (!integrity) {
    throw new Error(`emoji index: ${locale}: not part of this build`);
  }
  const response = await fetch(new URL(`${locale}.json`, BASE), {
    integrity,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`emoji index: ${locale}: HTTP ${response.status}`);
  }
  const items: unknown = await response.json();
  if (!Array.isArray(items) || !items.every(isItem)) {
    throw new Error(`emoji index: ${locale}: unexpected format`);
  }
  return items;
}

function uniqueTags(tags: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  return tags.filter(tag => {
    const key = tag.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * The locale's keywords for each emoji, then the English ones it does not
 * have; the locale's popularity rank unless it has none (0).
 */
export function mergeEmojiIndex(
  localized: ReadonlyArray<EmojiIndexItem>,
  english: ReadonlyArray<EmojiIndexItem>
): Array<EmojiIndexItem> {
  const englishByEmoji = new Map(english.map(item => [item.emoji, item]));
  const merged = localized.map(item => {
    const en = englishByEmoji.get(item.emoji);
    englishByEmoji.delete(item.emoji);
    return {
      emoji: item.emoji,
      shortName: item.shortName,
      tags: uniqueTags([...item.tags, ...(en?.tags ?? [])]),
      rank: item.rank || (en?.rank ?? 0),
    };
  });
  return merged.concat([...englishByEmoji.values()]);
}

/**
 * The emoji search keywords for `locale` (with English), or English alone
 * when the build has none for it.
 */
export async function loadEmojiIndex(locale: string): Promise<Array<EmojiIndexItem>> {
  if (locale === ENGLISH || !localAssets.emojiIndex[locale]) {
    return fetchIndex(ENGLISH);
  }
  const [localized, english] = await Promise.all([fetchIndex(locale), fetchIndex(ENGLISH)]);
  return mergeEmojiIndex(localized, english);
}
