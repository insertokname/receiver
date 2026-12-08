// SPDX-License-Identifier: AGPL-3.0-only
//
// Signal's localized emoji search data (emoji-index-<locale>.json: keywords
// and popularity for every emoji), which Desktop downloads at runtime
// (app/OptionalResourceService.main.ts). The web build ships it as static
// files instead: every emoji-index-* entry of build/optional-resources.json
// is downloaded from Signal's update server (TLS 1.3, Signal's CA from
// config/default.json as the only root) and checked against the SHA-512
// digest and size pinned there. A file that does not match fails the build.
//
// Verified files are kept in a cache (default web/dist/optional-resources/,
// one file per digest), so later builds don't download them again; cached
// files are checked again on every build.
//
//   node scripts/emoji-index.mjs [--cache DIR]   (renderer/build.mjs calls
//                                                 prepareEmojiIndex)

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = join(HERE, '../..');
const DEFAULT_CACHE = join(REPO, 'web/dist/optional-resources');
const NAME = /^emoji-index-([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)\.json$/;
const URL_PREFIX = 'https://updates2.signal.org/static/';
const CONCURRENCY = 8;
const ATTEMPTS = 3;
const TIMEOUT_MS = 60_000;

function download(url, ca) {
  return new Promise((resolve, reject) => {
    const request = get(url, { ca, minVersion: 'TLSv1.3', timeout: TIMEOUT_MS }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`${url}: HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error(`${url}: no answer in ${TIMEOUT_MS / 1000} s`)));
    request.on('error', reject);
  });
}

function check(name, decl, body) {
  const digest = createHash('sha512').update(body).digest('base64');
  if (digest !== decl.digest || body.length !== decl.size) {
    throw new Error(
      `${name}: does not match build/optional-resources.json ` +
        `(sha512 ${digest}, ${body.length} bytes; expected ${decl.digest}, ${decl.size} bytes)`
    );
  }
}

/**
 * Downloads (or takes from the cache) and verifies every emoji-index file.
 * Returns them by locale: the cached file and its SRI digest.
 */
export async function prepareEmojiIndex({ cacheDir = DEFAULT_CACHE, log = console.log } = {}) {
  const declarations = JSON.parse(await readFile(join(REPO, 'build/optional-resources.json'), 'utf8'));
  const config = JSON.parse(await readFile(join(REPO, 'config/default.json'), 'utf8'));
  const ca = config.certificateAuthority;
  if (typeof ca !== 'string' || !ca.includes('BEGIN CERTIFICATE')) {
    throw new Error('config/default.json: no certificateAuthority');
  }

  const entries = [];
  for (const [name, decl] of Object.entries(declarations)) {
    if (!name.startsWith('emoji-index-')) continue;
    const match = NAME.exec(name);
    if (!match) throw new Error(`build/optional-resources.json: unexpected name ${name}`);
    if (typeof decl.url !== 'string' || !decl.url.startsWith(URL_PREFIX)) {
      throw new Error(`build/optional-resources.json: ${name}: unexpected URL ${decl.url}`);
    }
    if (typeof decl.digest !== 'string' || !Number.isSafeInteger(decl.size)) {
      throw new Error(`build/optional-resources.json: ${name}: no digest or size`);
    }
    const hex = Buffer.from(decl.digest, 'base64').toString('hex');
    if (hex.length !== 128) throw new Error(`build/optional-resources.json: ${name}: not a SHA-512 digest`);
    entries.push({ name, locale: match[1], decl, file: join(cacheDir, `${name.slice(0, -5)}-${hex.slice(0, 32)}.json`) });
  }
  if (!entries.some(e => e.locale === 'en')) throw new Error('build/optional-resources.json: no English emoji index');

  await mkdir(cacheDir, { recursive: true });
  const wanted = new Set(entries.map(e => e.file));
  for (const old of await readdir(cacheDir)) {
    if (old.startsWith('emoji-index-') && !wanted.has(join(cacheDir, old))) await rm(join(cacheDir, old), { force: true });
  }

  let downloaded = 0;
  let bytes = 0;
  const queue = [...entries];
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const { name, decl, file } = entry;
      let body;
      try {
        body = await readFile(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (body) {
        try {
          check(name, decl, body);
        } catch (error) {
          throw new Error(`${error.message}; cached copy ${file} is damaged, delete it to download it again`);
        }
      } else {
        for (let attempt = 1; ; attempt += 1) {
          try {
            body = await download(decl.url, ca);
            break;
          } catch (error) {
            if (attempt >= ATTEMPTS) throw error;
            log(`emoji index: ${name}: ${error.message}, retrying`);
            await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
          }
        }
        check(name, decl, body);
        await writeFile(`${file}.partial`, body);
        await rename(`${file}.partial`, file);
        downloaded += 1;
      }
      bytes += body.length;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  log(
    `emoji index: ${entries.length} locales verified (${(bytes / 1e6).toFixed(1)} MB, ` +
      `${downloaded} downloaded, ${entries.length - downloaded} from ${cacheDir})`
  );

  return Object.fromEntries(
    entries
      .sort((a, b) => (a.locale < b.locale ? -1 : 1))
      .map(({ locale, decl, file }) => [locale, { file, integrity: `sha512-${decl.digest}` }])
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { cache: { type: 'string' } } });
  await prepareEmojiIndex({ cacheDir: values.cache });
}
