// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
import type { Emoji } from './Emoji.std.ts';
import { _toEmojiCompletionQuery } from './_internal/completion.std.ts';
import { getLocaleIndexes } from './_internal/emojiLocale.std.ts';
import type { LocaleIndexes } from './_internal/emojiLocale.std.ts';
import { createEmojiSearchIndex } from './EmojiRanking.std.ts'; // WEB-FORK
import type { EmojiSearchIndex } from './EmojiRanking.std.ts'; // WEB-FORK

// WEB-FORK: ranking in EmojiRanking.std.ts, built once per locale
const INDEX_BY_LOCALE = new WeakMap<LocaleIndexes, EmojiSearchIndex>();

function getSearchIndex(): EmojiSearchIndex {
  const indexes = getLocaleIndexes();
  let index = INDEX_BY_LOCALE.get(indexes);
  if (index == null) {
    index = createEmojiSearchIndex(indexes.entries, input => {
      return _toEmojiCompletionQuery(input as Emoji.ShortName);
    });
    INDEX_BY_LOCALE.set(indexes, index);
  }
  return index;
}

export namespace EmojiSearch {
  /**
   * Finds emoji whose short names (in the locale from `Emoji.setupLocale()`)
   * or emoticons match `input`, best match first.
   */
  export function search(
    input: string,
    limit = 200
  ): ReadonlyArray<Emoji.Parent> {
    if (input.trim() === '') {
      return []; // fast path
    }
    const query = _toEmojiCompletionQuery(input.trim() as Emoji.ShortName);
    return getSearchIndex().search(query, limit);
  }
}
