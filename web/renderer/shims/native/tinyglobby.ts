// SPDX-License-Identifier: AGPL-3.0-only
// tinyglobby: Desktop lists every file of a directory with it
// (app/attachments.node.ts). Only that pattern; the package itself needs
// Node's module loader.

import { posix } from 'node:path';

import { readdir } from '../node/fs-promises.ts';

export async function glob(
  pattern: string,
  { cwd, onlyFiles }: { cwd: string; onlyFiles: boolean }
): Promise<Array<string>> {
  if (pattern !== '**/*' || !onlyFiles) {
    throw new Error(`glob: only all files of a directory in the web build, not ${pattern}`);
  }
  const files: Array<string> = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(posix.join(cwd, directory), { withFileTypes: true });
    } catch (error) {
      // As the package: a directory that does not exist has no files.
      if ((error as { code?: unknown }).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = posix.join(directory, entry.name);
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        // oxlint-disable-next-line no-await-in-loop
        await visit(path);
      } else {
        files.push(path);
      }
    }
  };
  await visit('');
  return files;
}
