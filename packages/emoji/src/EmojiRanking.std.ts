// SPDX-License-Identifier: AGPL-3.0-only

// Ranking for EmojiSearch.search() (EmojiSearch.std.ts): the `:name` completion in the
// composer and the search of the emoji and sticker pickers.
//
// Results come in tiers by how well they match the query: emoji the user
// picked before for this query (or a longer one starting with it), exact
// names and keywords, keywords starting with the query, keywords with a word
// starting with it, keywords containing it, then typos (Fuse), which only
// fill up a short list of real matches. Within a tier: how much the user uses
// the emoji, then how central the keyword is to it (its position in the
// emoji's names and keywords) and how popular the emoji is.

import Fuse from 'fuse.js';
import type { IFuseOptions } from 'fuse.js';
import type { Emoji } from './Emoji.std.ts';

export type EmojiSearchItem = Readonly<{
  parent: Emoji.Parent;
  /** Popularity, 1 = most popular, 0 = unknown */
  rank: number;
  /** Normalized like the query, most central first */
  completion: string;
  completionAlts: ReadonlyArray<string>;
  emoticon: string | null;
  emoticonAlts: ReadonlyArray<string>;
}>;

/** What the user's own emoji use says about one query */
export type EmojiSearchPersonalization = Readonly<{
  /** How much the user uses the emoji lately, 0 if not at all */
  getUsage: (parent: Emoji.Parent) => number;
  /** Emoji the user picked for this query or a longer one starting with it */
  learned: ReadonlyMap<Emoji.Parent, number>;
}>;

type EmojiSearchPersonalizer = (
  query: string
) => EmojiSearchPersonalization | null;

let personalizer: EmojiSearchPersonalizer | null = null;

export function setEmojiSearchPersonalizer(
  next: EmojiSearchPersonalizer | null
): void {
  personalizer = next;
}

const Tier = {
  Learned: 0,
  Exact: 1,
  Prefix: 2,
  WordPrefix: 3,
  Substring: 4,
  Fuzzy: 5,
  None: 6,
} as const;
type Tier = (typeof Tier)[keyof typeof Tier];

/** Typos only fill the results up to this many */
const ENOUGH_REAL_MATCHES = 8;

/** How much a keyword's position counts against a popularity step */
const POSITION_WEIGHT = 2;

/** Unranked emoji count as less popular than any ranked one */
const UNRANKED = 4096;

const FUSE_OPTIONS: IFuseOptions<string> = {
  shouldSort: false,
  threshold: 0.2,
  minMatchCharLength: 1,
  includeScore: true,
};

const FUSE_MAX_PATTERN_LENGTH = 32;

type IndexKey = Readonly<{
  /** A name, keyword or emoticon, normalized */
  text: string;
  /** Lower for keys more central to the emoji */
  weight: number;
}>;

type IndexEntry = Readonly<{
  parent: Emoji.Parent;
  keys: ReadonlyArray<IndexKey>;
  popularity: number;
}>;

type Candidate = {
  parent: Emoji.Parent;
  tier: Tier;
  usage: number;
  learned: number;
  fuzzyScore: number;
  relevance: number;
};

export type EmojiSearchIndex = Readonly<{
  search: (query: string, limit: number) => ReadonlyArray<Emoji.Parent>;
}>;

function positionWeight(position: number): number {
  return POSITION_WEIGHT * Math.log2(1 + position);
}

function matchKey(key: string, query: string, allowInfix: boolean): Tier {
  const index = key.indexOf(query);
  if (index === -1) {
    return Tier.None;
  }
  if (index === 0) {
    return key.length === query.length ? Tier.Exact : Tier.Prefix;
  }
  if (!allowInfix) {
    return Tier.None;
  }
  if (key[index - 1] === ' ' || key.includes(` ${query}`)) {
    return Tier.WordPrefix;
  }
  return Tier.Substring;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    a.tier - b.tier ||
    b.learned - a.learned ||
    b.usage - a.usage ||
    a.fuzzyScore - b.fuzzyScore ||
    a.relevance - b.relevance
  );
}

export function createEmojiSearchIndex(
  items: ReadonlyArray<EmojiSearchItem>,
  normalize: (input: string) => string
): EmojiSearchIndex {
  const entries: Array<IndexEntry> = items.map(item => {
    const names = [item.completion, ...item.completionAlts];
    const emoticons = [item.emoticon, ...item.emoticonAlts]
      .filter(emoticon => emoticon != null)
      .map(normalize);
    return {
      parent: item.parent,
      keys: [
        ...names.map((text, position) => {
          return { text, weight: positionWeight(position) };
        }),
        ...emoticons.map(text => {
          return { text, weight: 0 };
        }),
      ],
      popularity: Math.log2(item.rank > 0 ? item.rank : UNRANKED),
    };
  });

  // Typos are looked up once per distinct name or keyword, many are shared
  const keyUses = new Map<string, Array<[IndexEntry, IndexKey]>>();
  for (const entry of entries) {
    for (const key of entry.keys) {
      let uses = keyUses.get(key.text);
      if (uses == null) {
        uses = [];
        keyUses.set(key.text, uses);
      }
      uses.push([entry, key]);
    }
  }

  let fuse: Fuse<string> | null = null;
  function getFuse(): Fuse<string> {
    fuse ??= new Fuse(Array.from(keyUses.keys()), FUSE_OPTIONS);
    return fuse;
  }

  function search(query: string, limit: number): ReadonlyArray<Emoji.Parent> {
    const personal = personalizer?.(query) ?? null;
    // Single characters match the start of names and keywords only
    const allowInfix = query.length >= 2;

    const candidates: Array<Candidate> = [];
    const seen = new Set<Emoji.Parent>();

    for (const entry of entries) {
      let tier: Tier = Tier.None;
      let relevance = Infinity;
      for (const key of entry.keys) {
        const keyTier = matchKey(key.text, query, allowInfix);
        if (keyTier < tier) {
          tier = keyTier;
          relevance = key.weight;
        } else if (keyTier === tier && tier !== Tier.None) {
          relevance = Math.min(relevance, key.weight);
        }
      }

      const learned = personal?.learned.get(entry.parent) ?? 0;
      if (learned > 0) {
        tier = Tier.Learned;
        relevance = Number.isFinite(relevance) ? relevance : 0;
      }
      if (tier === Tier.None) {
        continue;
      }

      seen.add(entry.parent);
      candidates.push({
        parent: entry.parent,
        tier,
        usage: personal?.getUsage(entry.parent) ?? 0,
        learned,
        fuzzyScore: 0,
        relevance: relevance + entry.popularity,
      });
    }

    candidates.sort(compareCandidates);

    const typos = ENOUGH_REAL_MATCHES - candidates.length;
    if (allowInfix && typos > 0) {
      const fuzzy = new Map<Emoji.Parent, Candidate>();
      const pattern = query.slice(0, FUSE_MAX_PATTERN_LENGTH);
      for (const result of getFuse().search(pattern)) {
        const fuzzyScore = result.score ?? 1;
        for (const [entry, key] of keyUses.get(result.item) ?? []) {
          if (seen.has(entry.parent)) {
            continue;
          }
          const candidate: Candidate = {
            parent: entry.parent,
            tier: Tier.Fuzzy,
            usage: 0,
            learned: 0,
            fuzzyScore,
            relevance: key.weight + entry.popularity,
          };
          const previous = fuzzy.get(entry.parent);
          if (previous == null || compareCandidates(candidate, previous) < 0) {
            fuzzy.set(entry.parent, candidate);
          }
        }
      }
      candidates.push(
        ...Array.from(fuzzy.values()).sort(compareCandidates).slice(0, typos)
      );
    }

    return candidates.slice(0, limit).map(candidate => candidate.parent);
  }

  return { search };
}
