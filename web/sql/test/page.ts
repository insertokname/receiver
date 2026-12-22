// SPDX-License-Identifier: AGPL-3.0-only
//
// Storage test page (served by sql/test/run.mjs only, never deployed): the
// in-page main process's database side (web/main/sql.ts) and the real SQL
// worker of the site, driven through the same IPC channels Desktop's
// renderer uses.

import { ipcRenderer } from '../../main/ipc.ts';
import { installSql, onDatabaseFailure } from '../../main/sql.ts';

declare global {
  interface Window {
    storageTest: {
      ready: Promise<unknown>;
      failures: Array<{ name: string; message: string }>;
      invoke(channel: string, ...args: Array<unknown>): Promise<unknown>;
    };
  }
}

const failures: Window['storageTest']['failures'] = [];
const ready = installSql({ configDir: '/userData', appVersion: '0.0.0-storage-test', cdn0Url: 'https://cdn.signal.org' });
onDatabaseFailure(error => failures.push(error));

window.storageTest = {
  ready,
  failures,
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
};
