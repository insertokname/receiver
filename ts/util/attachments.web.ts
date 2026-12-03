// SPDX-License-Identifier: AGPL-3.0-only

// Web build: saving an attachment is a browser download, streamed and
// decrypted through the service worker (web/main/downloads.ts); the rest of
// the module is Desktop's.

import type { AttachmentType } from '../types/Attachment.std.ts';
import { getSuggestedFilename } from './Attachment.std.ts';
import { saveAttachment as desktopSaveAttachment } from './attachments.preload.ts';
import { getDesktopLocalAttachmentUrl } from './getLocalAttachmentUrl.web.ts';
import { sealLocalUrl } from '../../web/main/local-urls.ts';
import { canStreamDownloads, downloadLocalUrl } from '../../web/main/downloads.ts';

export * from './attachments.preload.ts';

/**
 * Desktop's saveAttachment(): the file goes to the browser's downloads (with
 * Desktop's suggested name) instead of a path from a save dialog; `baseDir`
 * (saving several attachments into a folder) is the browser's downloads
 * too. Resolves to the name, which Desktop shows in its "saved" toast.
 * Without the service worker, Desktop's own decryption feeds the download
 * (windows/main/attachments.web.ts).
 */
export async function saveAttachment(
  options: Parameters<typeof desktopSaveAttachment>[0]
): Promise<string | null> {
  const { attachment, index, timestamp } = options;
  if (!attachment.path || !canStreamDownloads()) {
    return desktopSaveAttachment(options);
  }
  const name = getSuggestedFilename({ attachment, timestamp, index });
  const url = new URL(getDesktopLocalAttachmentUrl(attachment as AttachmentType));
  url.searchParams.set('webDownload', name);
  downloadLocalUrl(sealLocalUrl(url.toString()));
  return name;
}
