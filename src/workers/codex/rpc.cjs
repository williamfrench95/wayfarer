'use strict';
// JSON-RPC over the app-server's newline-delimited stdio: line framing with hard caps, the table of
// requests still waiting for an answer, and the one-reply-per-id guard for server requests.
const { isObject } = require('../../shared/validate.cjs');
const { LINE_CAP, STDOUT_CAP } = require('./limits.cjs');
const { asText } = require('./strings.cjs');

const OVERSIZED_LINE = 'codex app-server sent an oversized protocol line';
const STDOUT_BUDGET = 'codex app-server produced more than the bounded stdout budget';

/**
 * The error handed to every RPC that a dying session can no longer answer. It is
 * tagged so `result()` reports the session-level reason (spawn failure, early
 * exit, timeout, cancel) instead of this transport-level wording.
 */
function lifecycleAbort(message) {
  const error = new Error(message);
  error.lifecycle = true;
  return error;
}

/**
 * Splits stdout into protocol lines. A line larger than LINE_CAP means a protocol we do not
 * understand, and the session-wide byte budget only stops a runaway writer; either one is reported
 * through `onFault` and ends the chunk's processing.
 */
class LineFramer {
  #buffer = '';
  #bytes = 0;

  constructor({ onLine, onFault }) {
    this.onLine = onLine;
    this.onFault = onFault;
  }

  push(chunk) {
    this.#bytes += Buffer.byteLength(chunk, 'utf8');
    if (this.#bytes > STDOUT_CAP) {
      this.onFault(STDOUT_BUDGET);
      return;
    }
    this.#buffer += chunk;
    let index = this.#buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line) {
        if (line.length > LINE_CAP) {
          this.onFault(OVERSIZED_LINE);
          return;
        }
        this.onLine(line);
      }
      index = this.#buffer.indexOf('\n');
    }
    if (this.#buffer.length > LINE_CAP) this.onFault(OVERSIZED_LINE);
  }
}

/**
 * Client side of the JSON-RPC conversation: id allocation, the pending-request table and framing of
 * outgoing messages. Incoming lines are classified here and routed to the three handlers.
 */
class RpcChannel {
  #seq = 0;
  #pending = new Map();
  #replied = new Set();

  /**
   * @param {{stdin: function(): ?object, isClosed: function(): boolean, isEnded: function(): boolean,
   *   endReason: function(): string, onReply: function(string, *): void,
   *   onRequest: function(*, string, *): void, onNotification: function(string, *): void}} deps
   *   `stdin` yields the live child's stdin or null; `isEnded`/`endReason` describe a finished or
   *   cancelled session, which can never answer a new request.
   */
  constructor({ stdin, isClosed, isEnded, endReason, onReply, onRequest, onNotification }) {
    this.stdin = stdin;
    this.isClosed = isClosed;
    this.isEnded = isEnded;
    this.endReason = endReason;
    this.onReply = onReply;
    this.onRequest = onRequest;
    this.onNotification = onNotification;
  }

  write(message) {
    const stdin = this.stdin();
    if (!stdin || stdin.destroyed || this.isClosed()) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(method, params) {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      // A session that is already over can never answer. Fail fast instead of
      // registering a promise that no lifecycle event will ever settle.
      if (this.isEnded()) {
        reject(lifecycleAbort(this.endReason()));
        return;
      }
      this.#pending.set(String(id), { method, resolve, reject });
      if (!this.write({ id, method, params })) {
        this.#pending.delete(String(id));
        reject(new Error(`could not write ${method} to codex app-server`));
      }
    });
  }

  /**
   * Reject every in-flight RPC. A session that failed, timed out, was cancelled
   * or is being torn down will never answer `initialize`, `thread/start` or
   * `turn/start`; an unsettled `await` on those promises would outlive the
   * session and exit the process with no result at all. Idempotent: the pending
   * table is cleared, and later responses are dropped rather than misfiled.
   */
  settlePending(reason) {
    if (!this.#pending.size) return;
    const error = lifecycleAbort(reason || this.endReason());
    for (const entry of this.#pending.values()) entry.reject(error);
    this.#pending.clear();
  }

  /**
   * Fire-and-forget request whose response (or failure) is not interesting. Its
   * settle callbacks are inert on purpose, so `settlePending` can never produce
   * an unhandled rejection for a promise nobody awaits.
   */
  post(method, params) {
    const id = ++this.#seq;
    this.#pending.set(String(id), { resolve: () => {}, reject: () => {} });
    this.write({ id, method, params });
  }

  /**
   * A bounded advisory request, deliberately outside any awaited chain. Its pending entry is
   * retired on reply, protocol error, teardown or `timeoutMs`, so a late reply can never affect a
   * turn. No promise is created, hence nothing can reject.
   */
  advisory(method, params, timeoutMs) {
    const id = ++this.#seq;
    const key = String(id);
    const settle = () => {
      clearTimeout(timer);
      this.#pending.delete(key);
    };
    const timer = setTimeout(settle, timeoutMs);
    timer.unref?.();
    this.#pending.set(key, { method, resolve: settle, reject: settle });
    if (!this.write({ id, method, params })) settle();
  }

  notify(method, params) {
    this.write(params === undefined ? { method } : { method, params });
  }

  reply(id, result) {
    if (this.#replied.has(String(id))) return;
    this.#replied.add(String(id));
    this.write({ id, result });
  }

  replyError(id, code, message) {
    if (this.#replied.has(String(id))) return;
    this.#replied.add(String(id));
    this.write({ id, error: { code, message } });
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(message)) return;
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && (message.result !== undefined || message.error !== undefined)) {
      this.#settleResponse(message);
      return;
    }
    if (typeof message.method !== 'string') return;
    if (hasId) this.onRequest(message.id, message.method, message.params);
    else this.onNotification(message.method, message.params);
  }

  #settleResponse(message) {
    const entry = this.#pending.get(String(message.id));
    if (!entry) return;
    this.#pending.delete(String(message.id));
    if (message.error) {
      entry.reject(new Error(asText(message.error.message) || 'codex app-server error'));
      return;
    }
    // The reply hook runs synchronously, before the awaiting microtask, so a notification that
    // shares this stdout chunk can already be attributed to a turn named by the reply.
    this.onReply(entry.method, message.result);
    entry.resolve(message.result);
  }
}

module.exports = {
  LineFramer,
  RpcChannel,
};
