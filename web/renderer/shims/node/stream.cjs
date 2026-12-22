// SPDX-License-Identifier: AGPL-3.0-only
//
// node:stream: readable-stream, plus what it leaves out of its browser build
// and Desktop uses with the browser's WHATWG streams: Readable.toWeb(), and
// Readable.from(ReadableStream) in browsers whose ReadableStream is not
// async iterable (Safari). CommonJS: the export is a function with
// properties, which other CommonJS packages rely on.

const stream = require('readable-stream/lib/ours/browser.js');

const { Readable } = stream;

if (typeof ReadableStream === 'function' && !(Symbol.asyncIterator in ReadableStream.prototype)) {
  Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: async function* values() {
      const reader = this.getReader();
      let finished = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            finished = true;
            return;
          }
          yield value;
        }
      } catch (error) {
        finished = true;
        throw error;
      } finally {
        if (!finished) await reader.cancel();
        reader.releaseLock();
      }
    },
  });
}

/** The readable's chunks as a web stream, pulled one at a time. */
Readable.toWeb = function toWeb(readable) {
  const iterator = readable[Symbol.asyncIterator]();
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel(reason) {
        readable.destroy(reason instanceof Error ? reason : undefined);
      },
    },
    { highWaterMark: 0 }
  );
};

module.exports = stream;
