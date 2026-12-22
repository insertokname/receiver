// SPDX-License-Identifier: AGPL-3.0-only
//
// opfs-sahpool reports every failed write as SQLITE_IOERR. SQLite's own VFSes
// return SQLITE_FULL when the disk is full, and the page tells the user about
// a full storage by that error (web/main/sql.ts). So remember that the
// browser refused a write for lack of space, for the error of the SQL
// statement that made the write.

let refused = false;

type SyncAccessHandle = { write(data: ArrayBufferView, options?: { at?: number }): number };

function markRefused(): void {
  refused = true;
  // Statements are synchronous: over by the next microtask.
  queueMicrotask(() => {
    refused = false;
  });
}

/** Call before the database is opened. */
export function watchWrites(): void {
  const prototype = (globalThis as unknown as { FileSystemSyncAccessHandle: { prototype: SyncAccessHandle } })
    .FileSystemSyncAccessHandle.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { write } = prototype;
  prototype.write = function watchedWrite(this: SyncAccessHandle, data, options) {
    try {
      const written = write.call(this, data, options);
      // Firefox writes what fits, Chromium throws. (SQLite's VFSes also take
      // a short write for a full disk.)
      if (written < data.byteLength) markRefused();
      return written;
    } catch (error) {
      if (error instanceof Error && error.name === 'QuotaExceededError') markRefused();
      throw error;
    }
  };
}

/** Whether the running statement had a write refused for lack of space. */
export function wasWriteRefused(): boolean {
  return refused;
}
