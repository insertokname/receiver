// SPDX-License-Identifier: AGPL-3.0-only

// Web build: files Desktop writes to a path the user picked (save dialog)
// or to a folder are browser downloads (web/main/downloads.ts).

import { basename } from 'node:path';
import type { Readable } from 'node:stream';

import { downloadParts } from '../../../web/main/downloads.ts';

export * from './attachments.preload.ts';

export const saveAttachmentToDisk = async ({
  data,
  name,
}: {
  data:
    | {
        type: 'bytes';
        bytes: Iterable<Uint8Array<ArrayBuffer>>;
      }
    | {
        type: 'stream';
        stream: Readable;
      };
  name: string;
  baseDir?: string;
}): Promise<null | { fullPath: string; name: string }> => {
  const parts: Array<Uint8Array> = [];
  if (data.type === 'bytes') {
    parts.push(...data.bytes);
  } else {
    for await (const chunk of data.stream) {
      parts.push(chunk);
    }
  }
  const fileName = basename(name);
  downloadParts(parts, fileName);
  return { fullPath: fileName, name: fileName };
};
