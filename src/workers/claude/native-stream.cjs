'use strict';
// The native SDK stream: obtaining an iterator from whatever the query seam
// returned, and closing it without ever parking a turn whose outcome is
// already decided.

const { ITERATOR_CLOSE_FALLBACK_MS } = require('./limits.cjs');

function openIterator(iterable) {
  const iterator = typeof iterable?.[Symbol.asyncIterator] === 'function'
    ? iterable[Symbol.asyncIterator]()
    : (typeof iterable?.[Symbol.iterator] === 'function' ? iterable[Symbol.iterator]() : null);
  if (!iterator) throw new TypeError('The Claude Agent SDK query seam did not return an async iterable.');
  return iterator;
}

/**
 * Closing the query on every exit path lets the CLI finish its work and flush
 * the session transcript before the process is torn down. Without it a durable
 * session can report its id and still be unresumable. Idempotent.
 */
class IteratorCloser {
  #iterator;
  #closed = false;

  constructor({ iterator }) {
    this.#iterator = iterator;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const iterator = this.#iterator;
    if (typeof iterator.return !== 'function') return;
    let timer = null;
    try {
      // Bounded on purpose: an abandoned or stuck iterator must not park a
      // turn whose outcome is already decided. The run loop never awaits this
      // on a path it needs to make progress on, and the caller owns the real
      // deadline.
      await Promise.race([
        Promise.resolve().then(() => iterator.return()).catch(() => {}),
        new Promise(resolve => { timer = setTimeout(resolve, ITERATOR_CLOSE_FALLBACK_MS); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

module.exports = { IteratorCloser, openIterator };
