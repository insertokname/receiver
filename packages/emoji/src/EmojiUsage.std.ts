// SPDX-License-Identifier: AGPL-3.0-only

// The user's own emoji habits, for EmojiSearch.search() (EmojiRanking.std.ts): per
// emoji a usage score that halves every 14 days, when it was last used, and
// the last few queries it was picked for in a search. Kept on this device
// only, in the `emojiUsage` item (services/emojiUsageLoader.preload.ts).

import { Emoji } from './Emoji.std.ts';
import { _toEmojiCompletionQuery } from './_internal/completion.std.ts';
import type { EmojiSearchPersonalization } from './EmojiRanking.std.ts';
import { setEmojiSearchPersonalizer } from './EmojiRanking.std.ts';

const DAY = 24 * 60 * 60 * 1000;

export const EMOJI_USAGE_HALF_LIFE = 14 * DAY;
export const MAX_EMOJI_USAGE_ITEMS = 300;
export const MAX_EMOJI_USAGE_QUERIES = 5;

const MAX_QUERY_LENGTH = 32;
/** Scores below this count as no use at all */
const MIN_SCORE = 0.01;
/** The score of the most recent emoji when seeding from the recent emoji */
const SEED_SCORE = 0.5;
/** A query picked for exactly counts this much more than a longer one */
const EXACT_QUERY_FACTOR = 2;
const PERSIST_DELAY = 1000;

type EmojiUsageQuery = Readonly<{
  query: string;
  /** Decaying count of picks, as of `lastUsedAt` */
  score: number;
  lastUsedAt: number;
}>;

type EmojiUsageItem = Readonly<{
  emoji: string;
  /** Decaying count of uses, as of `lastUsedAt` */
  score: number;
  lastUsedAt: number;
  queries: ReadonlyArray<EmojiUsageQuery>;
}>;

export type EmojiUsageData = Readonly<{
  version: 1;
  emojis: ReadonlyArray<EmojiUsageItem>;
}>;

type Scored = { score: number; lastUsedAt: number };
type MutableItem = Scored & { queries: Array<Scored & { query: string }> };

function decayEmojiUsageScore(
  { score, lastUsedAt }: Scored,
  now: number
): number {
  const elapsed = Math.max(0, now - lastUsedAt);
  return score * 0.5 ** (elapsed / EMOJI_USAGE_HALF_LIFE);
}

function bumped(scored: Scored, now: number): Scored {
  return { score: decayEmojiUsageScore(scored, now) + 1, lastUsedAt: now };
}

function isScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeQuery(query: string): string {
  return _toEmojiCompletionQuery(query.trim() as Emoji.ShortName).slice(
    0,
    MAX_QUERY_LENGTH
  );
}

/** The key of the lowest scored entry other than `keep`, oldest on ties */
function findLowest<K, T extends Scored>(
  entries: Iterable<[K, T]>,
  keep: T,
  now: number
): K | undefined {
  let lowest: { key: K; score: number; lastUsedAt: number } | undefined;
  for (const [key, value] of entries) {
    if (value === keep) {
      continue;
    }
    const score = decayEmojiUsageScore(value, now);
    if (
      lowest == null ||
      score < lowest.score ||
      (score === lowest.score && value.lastUsedAt < lowest.lastUsedAt)
    ) {
      lowest = { key, score, lastUsedAt: value.lastUsedAt };
    }
  }
  return lowest?.key;
}

export class EmojiUsage {
  readonly #items = new Map<Emoji.Parent, MutableItem>();

  /** Reads stored data, skipping anything that isn't valid */
  static fromData(value: unknown): EmojiUsage {
    const usage = new EmojiUsage();
    if (value == null || typeof value !== 'object') {
      return usage;
    }
    const { version, emojis } = value as Partial<Record<string, unknown>>;
    if (version !== 1 || !Array.isArray(emojis)) {
      return usage;
    }
    for (const item of emojis as ReadonlyArray<unknown>) {
      if (item == null || typeof item !== 'object') {
        continue;
      }
      const { emoji, score, lastUsedAt, queries } = item as Partial<
        Record<string, unknown>
      >;
      if (
        typeof emoji !== 'string' ||
        !Emoji.isParent(emoji) ||
        usage.#items.has(emoji) ||
        !isScore(score) ||
        !isTime(lastUsedAt)
      ) {
        continue;
      }
      const validQueries: MutableItem['queries'] = [];
      if (Array.isArray(queries)) {
        for (const entry of queries as ReadonlyArray<unknown>) {
          if (entry == null || typeof entry !== 'object') {
            continue;
          }
          const q = entry as Partial<Record<string, unknown>>;
          if (
            typeof q.query === 'string' &&
            q.query !== '' &&
            q.query.length <= MAX_QUERY_LENGTH &&
            isScore(q.score) &&
            isTime(q.lastUsedAt) &&
            validQueries.length < MAX_EMOJI_USAGE_QUERIES
          ) {
            validQueries.push({
              query: q.query,
              score: q.score,
              lastUsedAt: q.lastUsedAt,
            });
          }
        }
      }
      usage.#items.set(emoji, { score, lastUsedAt, queries: validQueries });
      if (usage.#items.size >= MAX_EMOJI_USAGE_ITEMS) {
        break;
      }
    }
    return usage;
  }

  /** Small scores for the recent emoji, most recent first */
  static fromRecentEmojis(
    recent: ReadonlyArray<Emoji.Parent>,
    now: number
  ): EmojiUsage {
    const usage = new EmojiUsage();
    const seeded = recent.slice(0, MAX_EMOJI_USAGE_ITEMS);
    const count = seeded.length;
    for (const [i, parent] of seeded.entries()) {
      if (!usage.#items.has(parent)) {
        usage.#items.set(parent, {
          score: (SEED_SCORE * (count - i)) / count,
          lastUsedAt: now,
          queries: [],
        });
      }
    }
    return usage;
  }

  get size(): number {
    return this.#items.size;
  }

  #getOrCreate(parent: Emoji.Parent, now: number): MutableItem {
    let item = this.#items.get(parent);
    if (item == null) {
      item = { score: 0, lastUsedAt: now, queries: [] };
      this.#items.set(parent, item);
      if (this.#items.size > MAX_EMOJI_USAGE_ITEMS) {
        const lowest = findLowest(this.#items.entries(), item, now);
        if (lowest != null) {
          this.#items.delete(lowest);
        }
      }
    }
    return item;
  }

  recordUse(parent: Emoji.Parent, now: number): void {
    const item = this.#getOrCreate(parent, now);
    Object.assign(item, bumped(item, now));
  }

  /** The user picked `parent` from the results for `query` */
  recordQuery(parent: Emoji.Parent, query: string, now: number): void {
    const normalized = normalizeQuery(query);
    if (normalized === '') {
      return;
    }
    const { queries } = this.#getOrCreate(parent, now);
    let entry = queries.find(q => q.query === normalized);
    if (entry == null) {
      entry = { query: normalized, score: 0, lastUsedAt: now };
      queries.unshift(entry);
      if (queries.length > MAX_EMOJI_USAGE_QUERIES) {
        const lowest = findLowest(queries.entries(), entry, now);
        if (lowest != null) {
          queries.splice(lowest, 1);
        }
      }
    }
    Object.assign(entry, bumped(entry, now));
  }

  getUsage(parent: Emoji.Parent, now: number): number {
    const item = this.#items.get(parent);
    if (item == null) {
      return 0;
    }
    const score = decayEmojiUsageScore(item, now);
    return score >= MIN_SCORE ? score : 0;
  }

  /** For a normalized search query */
  personalize(query: string, now: number): EmojiSearchPersonalization {
    const learned = new Map<Emoji.Parent, number>();
    if (query !== '') {
      for (const [parent, item] of this.#items) {
        let best = 0;
        for (const entry of item.queries) {
          if (entry.query.startsWith(query)) {
            const factor = entry.query === query ? EXACT_QUERY_FACTOR : 1;
            best = Math.max(best, factor * decayEmojiUsageScore(entry, now));
          }
        }
        if (best >= MIN_SCORE) {
          learned.set(parent, best);
        }
      }
    }
    return {
      getUsage: parent => this.getUsage(parent, now),
      learned,
    };
  }

  toData(): EmojiUsageData {
    return {
      version: 1,
      emojis: Array.from(this.#items, ([emoji, item]) => {
        return {
          emoji,
          score: item.score,
          lastUsedAt: item.lastUsedAt,
          queries: item.queries.map(({ query, score, lastUsedAt }) => {
            return { query, score, lastUsedAt };
          }),
        };
      }),
    };
  }
}

/**
 * The user's emoji usage for this session
 * ----------------------------------------------------------------------------
 */

type EmojiUsageOptions = Readonly<{
  /** The stored `emojiUsage` item, if any */
  stored: unknown;
  /** Used when nothing usable is stored yet */
  recentEmojis: ReadonlyArray<Emoji.Parent>;
  /** Saves the data (debounced); must not throw */
  persist: (data: EmojiUsageData) => void;
}>;

let current: EmojiUsage | null = null;
let persist: EmojiUsageOptions['persist'] | null = null;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePersist(): void {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    if (current != null) {
      persist?.(current.toData());
    }
  }, PERSIST_DELAY);
}

export function installEmojiUsage(options: EmojiUsageOptions): void {
  const now = Date.now();
  let usage = EmojiUsage.fromData(options.stored);
  if (usage.size === 0) {
    usage = EmojiUsage.fromRecentEmojis(options.recentEmojis, now);
  }
  const installed = usage;
  current = installed;
  persist = options.persist;
  setEmojiSearchPersonalizer(query => {
    return installed.personalize(query, Date.now());
  });
}

/** @testexport */
export function _uninstallEmojiUsage(): void {
  clearTimeout(persistTimer);
  persistTimer = undefined;
  current = null;
  persist = null;
  setEmojiSearchPersonalizer(null);
}

export function recordEmojiUse(parent: Emoji.Parent): void {
  if (current == null) {
    return;
  }
  current.recordUse(parent, Date.now());
  schedulePersist();
}

/** The user picked `parent` from the search results for `query` */
export function recordEmojiQuery(parent: Emoji.Parent, query: string): void {
  if (current == null) {
    return;
  }
  current.recordQuery(parent, query, Date.now());
  schedulePersist();
}
