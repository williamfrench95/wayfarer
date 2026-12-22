'use strict';
const { TEXT_CAP } = require('./limits.cjs');
const { TEXT_ITEM_TYPES } = require('./protocol.cjs');
const { asText } = require('./strings.cjs');

/**
 * The assistant text of one turn, bounded to TEXT_CAP bytes in total.
 *
 * Streamed text is remembered per item so the same message is never emitted twice: deltas win,
 * and a completed item only contributes when no delta for that item was seen. Plan-mode plan
 * bodies arrive as `item/plan/delta` and as an `item/completed` item of type `plan`.
 */
class OutputText {
  #items = new Map();
  #order = [];
  #bytes = 0;
  #truncated = false;

  /** @param {?function(string): *} onText optional sink; a broken sink never breaks the turn. */
  constructor({ onText }) {
    this.onText = onText;
  }

  get truncated() {
    return this.#truncated;
  }

  /** One `item/agentMessage/delta` or `item/plan/delta` chunk. */
  delta(itemId, chunk) {
    if (!chunk) return;
    const entry = this.#entryFor(itemId);
    entry.streamed = true;
    this.#append(entry, chunk);
    this.#stream(chunk);
  }

  /** A completed item contributes its text only when it never streamed. */
  completed(item) {
    if (!TEXT_ITEM_TYPES.has(item.type)) return;
    const entry = this.#entryFor(item.id);
    if (entry.streamed) return;
    const text = asText(item.text);
    if (!text) return;
    this.#append(entry, text);
    this.#stream(text);
  }

  text() {
    return this.#order
      .map(key => this.#items.get(key))
      .filter(entry => entry && entry.text)
      .map(entry => entry.text)
      .join('\n\n');
  }

  #entryFor(itemId) {
    const key = String(itemId);
    let entry = this.#items.get(key);
    if (!entry) {
      entry = { text: '', streamed: false };
      this.#items.set(key, entry);
      this.#order.push(key);
    }
    return entry;
  }

  #append(entry, chunk) {
    if (this.#bytes >= TEXT_CAP) {
      this.#truncated = true;
      return;
    }
    const room = TEXT_CAP - this.#bytes;
    const slice = Buffer.byteLength(chunk, 'utf8') > room ? chunk.slice(0, room) : chunk;
    entry.text += slice;
    this.#bytes += Buffer.byteLength(slice, 'utf8');
    if (slice.length !== chunk.length) this.#truncated = true;
  }

  #stream(chunk) {
    if (!this.onText) return;
    try {
      Promise.resolve(this.onText(chunk)).catch(() => {});
    } catch {
      /* a broken text sink must not break the turn */
    }
  }
}

module.exports = {
  OutputText,
};
