// SPDX-License-Identifier: AGPL-3.0-only
//
// Every IPC channel Desktop's main window uses (besides config, locale and
// settings, see index.ts / settings.ts), and what the web build does with
// it. Main -> renderer events ('show-window', 'power-channel:suspend', ...)
// need no handler; the web main sends the ones that apply.
//
// "stub" channels are explicit: they answer a safe value (or reject with a
// clear error) and log once that they were used. The database channels are
// in sql.ts; the network-backed ones belong to Phase 4.

import type { RendererConfigType } from '../../ts/types/RendererConfig.std.ts';
import { handle, logOnce, onSend, onSync, sendToRenderer, stub } from './ipc.ts';
import { setUnreadBadge } from '../shell/badge.ts';
import { showDebugLog } from '../shell/debug-log.ts';
import { fetchLogData, formatDebugLog, installDebugLogChannels } from './debug-log.ts';
import { clearLog } from './logs.ts';
import { type EmojiIndexItem, loadEmojiIndex } from './emoji-index.ts';

class NotAvailableError extends Error {
  override name = 'NotAvailableInWebBuildError';
}

function reject(what: string): () => never {
  return () => {
    throw new NotAvailableError(`${what} is not available in the web build`);
  };
}

// Stands for the browser's downloads where Desktop expects a folder.
const BROWSER_DOWNLOADS = 'Downloads';

export function installChannels({ config }: { config: RendererConfigType }): void {
  // Synchronous queries.
  onSync('OS.getClassName', () => 'os-linux');
  onSync('get-user-data-path', () => config.userDataPath);

  // Window and app shell. The browser owns the window: these are no-ops.
  handle('getMainWindowStats', () => ({
    isMaximized: false,
    isFullScreen: document.fullscreenElement != null,
  }));
  handle('getMenuOptions', () => ({
    development: false,
    devTools: false,
    includeSetup: false,
    isNightly: false,
    isProduction: true,
    platform: 'linux',
  }));
  handle('getZoomFactor', () => 1);
  onSend('setZoomFactor', () => undefined);
  stub('invoke', 'executeMenuRole', undefined, 'there is no application menu');
  for (const channel of [
    'add-setup-menu-items',
    'remove-setup-menu-items',
    'set-auto-hide-menu-bar',
    'set-menu-bar-visibility',
    'title-bar-double-click',
    'update-tray-icon',
    'bounce-app-icon-start',
    'bounce-app-icon-stop',
    'draw-attention',
    'ready-for-updates',
    'set-is-call-active',
    'start-tracking-query-stats',
    'stop-tracking-query-stats',
    'requested-close-confirmation',
    'received-close-confirmation',
    'now-ready-for-shutdown',
    'settings:response',
  ]) {
    onSend(channel, () => undefined);
  }
  onSend('show-window', () => window.focus());
  onSend('restart', () => window.location.reload());
  onSend('shutdown', () => undefined);
  onSend('signal-app-loaded', () => {
    document.documentElement.dataset.appLoaded = 'true';
  });

  // Unread count in the tab title and on its icon, like WhatsApp Web.
  onSend('set-badge-count', (_event, count: unknown) => {
    setUnreadBadge(typeof count === 'number' ? count : 0);
  });

  // DB-backed settings changed in the renderer: notify listeners (Electron
  // main relays this to every window).
  onSend('preferences-changed', () => sendToRenderer('preferences-changed'));

  // Clipboard: copying uses the browser's clipboard; clearing it afterwards
  // would need clipboard read permission to check the content, so it is left
  // to the user.
  onSend('SignalClipboard.copyTextTemporarily', (_event, text: unknown) => {
    if (typeof text === 'string') {
      navigator.clipboard?.writeText(text).catch(error => {
        // oxlint-disable-next-line no-console
        console.warn('web main: clipboard write failed', error?.name);
      });
    }
  });
  stub('send', 'SignalClipboard.clear', undefined, 'clearing the clipboard needs read permission');
  stub('send', 'SignalClipboard.clearIfNeeded', undefined, 'clearing the clipboard needs read permission');

  // Updates: the site is the update; a reload picks up the latest build.
  stub('invoke', 'start-update', undefined, 'updates come with the site');
  stub('invoke', 'updater/force-check', undefined, 'updates come with the site');

  // OS integration that does not exist in a browser.
  handle('get-auto-launch', () => false);
  stub('invoke', 'set-auto-launch', undefined, 'no auto launch in a browser');
  handle('get-media-access-status', () => undefined);
  stub('invoke', 'open-system-media-permissions', undefined, 'the browser manages camera and microphone permissions');
  stub('invoke', 'show-permissions-popup', undefined, 'the browser asks for permissions itself');
  stub('invoke', 'windows-notifications:show', undefined, 'Windows only');
  stub('invoke', 'windows-notifications:clear-all', undefined, 'Windows only');
  onSend('prompt-os-auth', (_event, request: { reason?: string } | undefined) => {
    sendToRenderer(`prompt-os-auth:${String(request?.reason)}`, 'unsupported');
  });
  stub('send', 'show-item-in-folder', undefined, 'no file manager in a browser');
  stub('invoke', 'crash-reports:get-count', 0, 'no native crash reports');
  stub('invoke', 'crash-reports:erase', undefined, 'no native crash reports');
  stub('invoke', 'crash-reports:write-to-log', undefined, 'no native crash reports');

  // Files are saved as browser downloads (ts/util/Attachment.web.ts,
  // ts/windows/main/attachments.web.ts), so nothing asks for a path. Saving
  // several attachments asks for a folder first: the browser's downloads.
  handle('show-save-dialog', reject('saving files'));
  handle('show-open-folder-dialog', (_event, options: { useMainWindow?: boolean } | undefined) =>
    options?.useMainWindow ? { canceled: false, dirPath: BROWSER_DOWNLOADS } : reject('choosing folders')()
  );
  handle('pdf:generate', reject('PDF export'));

  // Logs: kept in memory (logs.ts); Help > Debug log opens the shell's
  // view of them (copy or save). No upload: logs never leave the browser.
  handle('delete-all-logs', () => clearLog());
  installDebugLogChannels(config.version);
  handle('fetch-log', () => fetchLogData());
  handle('DebugLogs.getLogs', (_event, data: unknown, userAgent: unknown) =>
    formatDebugLog(data, typeof userAgent === 'string' ? userAgent : undefined)
  );
  handle('DebugLogs.upload', reject('debug log upload (logs stay in the browser: copy or save them)'));
  onSend('show-debug-log', () => showDebugLog());
  stub('send', 'show-debug-log-save-dialog', undefined, 'the debug log view saves by itself');

  // Optional resources (large emoji font, localized emoji search, calling
  // sounds) are downloaded by Electron's main process from Signal's update
  // server. The emoji search keywords are static files of the site
  // (emoji-index.ts); if they can't be loaded, emoji search uses the
  // built-in English names. Everything else is unavailable.
  handle('OptionalResourceService:getData', async (_event, name: unknown) => {
    const locale = typeof name === 'string' ? /^emoji-index-([\w-]+)\.json$/.exec(name)?.[1] : undefined;
    if (locale) {
      let items: Array<EmojiIndexItem> = [];
      try {
        items = await loadEmojiIndex(locale);
      } catch (error) {
        logOnce(
          'optional-resources:emoji-index',
          `emoji search keywords not loaded, emoji search uses English names: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return new TextEncoder().encode(JSON.stringify(items));
    }
    return reject('optional resources')();
  });

  // Secondary windows and calling: not in the web build yet.
  for (const channel of [
    'close-debug-log',
    'show-call-diagnostic',
    'close-call-diagnostic',
    'update-call-diagnostic-data',
    'close-about',
    'show-settings',
    'show-screen-share',
    'screen-share:status-change',
    'art-creator:onUploadProgress',
  ]) {
    stub('send', channel, undefined, 'secondary windows and calling are not in the web build yet');
  }

  // Captcha challenges (Phase 4) and HEIC conversion (needs a worker).
  stub('send', 'challenge:request', undefined, 'captcha challenges come with the network layer');
  onSend('convert-image', (_event, uuid: unknown) => {
    sendToRenderer(`convert-image:${String(uuid)}`, {
      error: new NotAvailableError('HEIC conversion is not available in the web build'),
    });
  });
}
