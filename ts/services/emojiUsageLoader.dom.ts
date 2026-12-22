// SPDX-License-Identifier: AGPL-3.0-only

// Loads the user's emoji habits for emoji search (packages/emoji/src/EmojiUsage.std.ts) from
// the `emojiUsage` item and saves them back there. Seeded from the recent
// emoji the first time. Failures leave emoji search unpersonalized.

import { installEmojiUsage } from '@signalapp/emoji/usage';
import type { EmojiUsageData } from '@signalapp/emoji/usage';
import type { Emoji } from '@signalapp/emoji';
import { createLogger } from '../logging/log.std.ts';
import { DataReader } from '../sql/Client.dom.ts';
import { itemStorage } from '../textsecure/Storage.dom.ts';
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
