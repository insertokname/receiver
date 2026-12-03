// SPDX-License-Identifier: AGPL-3.0-only
// @signalapp/clonefile (copy-on-write copies, macOS): a plain copy in the
// origin private file system, as the package itself falls back to.

import { copyFile } from '../node/fs-promises.ts';

export async function clonefile(src: string, dst: string): Promise<void> {
  if (typeof src !== 'string' || typeof dst !== 'string') {
    throw new Error('Expected strings as src/dst arguments');
  }
  await copyFile(src, dst);
}
