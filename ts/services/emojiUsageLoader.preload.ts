// SPDX-License-Identifier: AGPL-3.0-only

// Loads the user's emoji habits for emoji search (axo/emojiUsage.std.ts) from
// the `emojiUsage` item and saves them back there. Seeded from the recent
// emoji the first time. Failures leave emoji search unpersonalized.

import { installEmojiUsage } from '../axo/emojiUsage.std.ts';
import type { EmojiUsageData } from '../axo/emojiUsage.std.ts';
import type { Emoji } from '../axo/emoji.std.ts';
import { createLogger } from '../logging/log.std.ts';
import { DataReader } from '../sql/Client.preload.ts';
import { itemStorage } from '../textsecure/Storage.preload.ts';
import { toLogFormat } from '../types/errors.std.ts';
import { drop } from '../util/drop.std.ts';

const log = createLogger('emojiUsageLoader');

const RECENT_EMOJI_TO_SEED = 32;

async function saveEmojiUsage(data: EmojiUsageData): Promise<void> {
  try {
    await itemStorage.put('emojiUsage', data);
  } catch (error) {
    log.warn('failed to save emoji usage', toLogFormat(error));
  }
}

export async function loadEmojiUsage(): Promise<void> {
  try {
    const stored = itemStorage.get('emojiUsage');
    let recentEmojis: ReadonlyArray<Emoji.Parent> = [];
    if (stored == null) {
      recentEmojis = await DataReader.getRecentEmojis(RECENT_EMOJI_TO_SEED);
    }
    installEmojiUsage({
      stored,
      recentEmojis,
      persist(data) {
        drop(saveEmojiUsage(data));
      },
    });
  } catch (error) {
    log.warn('failed to load emoji usage', toLogFormat(error));
  }
}
