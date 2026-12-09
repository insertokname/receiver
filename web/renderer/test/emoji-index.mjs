// SPDX-License-Identifier: AGPL-3.0-only
//
// Emoji search keywords (main/emoji-index.ts) end to end in Node: the built
// app's emoji-index/ files served over HTTP, the page's
// 'OptionalResourceService:getData' handler (main/channels.ts), the
// renderer's schema, Desktop's Emoji.setupLocale and Emoji.search (and its
// ranking).
// Checks English, a merged locale, a locale without its own file, and that
// a file that doesn't match its digest leaves search on the built-in names.
//
// Run after renderer/build.sh:
//   node --experimental-transform-types renderer/test/emoji-index.mjs [APP_DIR]

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { prepareEmojiIndex } from '../../scripts/emoji-index.mjs';

const WEB = fileURLToPath(new URL('../..', import.meta.url));
const APP = process.argv[2] ?? join(WEB, 'dist/app');

// The digests the build records (renderer/build.mjs: virtual:web-local-assets).
const index = await prepareEmojiIndex({ log: () => {} });
const emojiIndex = Object.fromEntries(Object.entries(index).map(([locale, { integrity }]) => [locale, integrity]));
const assetsModule = `export default ${JSON.stringify({ sqlWorker: {}, locales: {}, emojiIndex })};`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'virtual:web-local-assets') {
      return { url: `data:text/javascript,${encodeURIComponent(assetsModule)}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  // Desktop's emoji module imports a .tsx file without JSX.
  load(url, context, next) {
    return next(url, url.endsWith('.tsx') ? { ...context, format: 'module-typescript' } : context);
  },
});

// The site: the built app's files, one of them tampered with on request.
let tampered = null;
const server = createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://x').pathname).slice(1);
  if (!/^emoji-index\/[\w-]+\.json$/.test(path)) {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = await readFile(join(APP, path));
    if (path === tampered) body = Buffer.concat([body, Buffer.from('\n')]);
    response.writeHead(200, { 'content-type': 'application/json' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
globalThis.document = { baseURI: `http://127.0.0.1:${server.address().port}/` };

const warnings = [];
const warn = console.warn;
console.warn = message => warnings.push(String(message));

const { installChannels } = await import('../../main/channels.ts');
const { ipcRenderer } = await import('../../main/ipc.ts');
const { LocaleEmojiListSchema } = await import('../../../ts/types/emoji.std.ts');
const { Emoji } = await import('../../../ts/axo/emoji.std.ts');
installChannels({ config: { userDataPath: '/' } });

let checks = 0;
const check = (ok, what) => {
  checks += 1;
  if (!ok) throw new Error(`FAIL: ${what}`);
};

// As the renderer does (ts/windows/context.preload.ts, localizedEmojiListLoader.dom.ts).
async function setup(locale) {
  const bytes = await ipcRenderer.invoke('OptionalResourceService:getData', `emoji-index-${locale}.json`);
  const list = LocaleEmojiListSchema.parse(JSON.parse(Buffer.from(bytes).toString()));
  Emoji.setupLocale(list);
  return list;
}
const top = query => Emoji.search(query, 10);

const english = await setup('en');
check(english.length > 1800, `en: ${english.length} items`);
check(top('grave')[0] === '🪦', `en: grave -> ${top('grave').join(' ')}`);
check(top('rip').includes('🪦'), `en: rip -> ${top('rip').join(' ')}`);
check(Emoji.search('dead').includes('💀'), 'en: dead finds 💀');
check(top('lol').includes('😂'), `en: lol -> ${top('lol').join(' ')}`);
// Ranking (ts/axo/emojiSearch.std.ts): best match and popularity first
for (const [query, emoji, within] of [
  ['grave', '🪦', 1],
  ['lol', '😂', 1],
  ['cry', '😢', 1],
  ['dead', '💀', 2],
  ['sad', '😭', 3],
  ['heart', '❤️', 1],
  ['thumbs', '👍', 1],
]) {
  const at = top(query).indexOf(emoji);
  check(at >= 0 && at < within, `en: ${query} -> ${emoji} at ${at} (${top(query).join(' ')})`);
}
console.log(`en: ${english.length} items; grave -> ${top('grave').slice(0, 5).join(' ')}; rip -> ${top('rip').slice(0, 5).join(' ')}`);

for (const [locale, word] of [['hu', 'sírkő'], ['de', 'Grabstein']]) {
  const list = await setup(locale);
  const headstone = list.find(item => item.emoji === '🪦');
  const tags = headstone.tags.join(', ');
  check(list.length === english.length, `${locale}: ${list.length} items`);
  check(headstone.tags[0] !== 'headstone' && headstone.tags.includes('grave'), `${locale}: 🪦 tags ${headstone.tags.join(',')}`);
  check(new Set(headstone.tags.map(t => t.toLowerCase())).size === headstone.tags.length, `${locale}: 🪦 tags unique`);
  check(top('grave').includes('🪦'), `${locale}: grave -> ${top('grave').join(' ')}`);
  check(top(word).includes('🪦'), `${locale}: ${word} -> ${top(word).join(' ')}`);
  console.log(`${locale}: 🪦 tags ${tags}; grave -> ${top('grave').slice(0, 5).join(' ')}`);
}

// No file of its own (Cantonese): English.
const yue = await setup('yue');
check(yue.length === english.length && yue.find(item => item.emoji === '🪦').tags[0] === 'headstone', 'yue: English');

// A file that doesn't match its digest: nothing (search keeps the built-in
// English names), reported once.
check((await setup('fr')).length === english.length, 'fr: loads');
tampered = 'emoji-index/fr.json';
check(warnings.length === 0, `no warnings yet: ${warnings.join('; ')}`);
const fr = await setup('fr');
check(fr.length === 0, `tampered fr: ${fr.length} items`);
check(warnings.length === 1 && /emoji search keywords not loaded/.test(warnings[0]), `tampered fr: ${warnings.join('; ')}`);
check(top('headstone')[0] === '🪦', 'tampered fr: official names still work');
console.log(`tampered fr: [] (${warnings[0]})`);

console.warn = warn;
server.close();
console.log(`EMOJI INDEX PASS (${checks} checks)`);
