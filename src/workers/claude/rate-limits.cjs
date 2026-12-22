'use strict';
// Claude plan rate-limit probe through the SDK's headless usage control.

const { scrubSecrets } = require('../../shared/redaction.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { ERROR_LIMIT } = require('./limits.cjs');
const { BLOCKED_TOOLS } = require('./tools.cjs');
const { SDK_PACKAGE, defaultQueryFn, isMissingSdkError } = require('./sdk.cjs');
const { cleanText } = require('./text.cjs');

// Read-only plan rate-limit probe. The SDK documents one control request,
// `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`, that answers the
// same structured /usage data the CLI shows. It is a control request, not a
// turn: the probe starts a headless session whose prompt iterable never yields,
// so no prompt and no model inference ever leave the process. The default
// ceiling is deliberately inside the 10-15s budget the dashboard allows.
const USAGE_CONTROL_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
const USAGE_PROBE_TIMEOUT_MS = 12000;
const USAGE_PROBE_TIMEOUT_CEILING_MS = 15000;

/**
 * An async prompt iterable that never yields a message.
 *
 * The SDK only serves control requests while streaming input is active, so a
 * control-only session still needs a prompt iterable. This one parks every
 * `next()` on a promise that only settles on `close()`, so the SDK's input pump
 * waits harmlessly and no user message, and therefore no model inference, is
 * ever sent. `close()` is idempotent.
 */
function idlePrompt() {
  let release = null;
  let closed = false;
  const iterable = {
    [Symbol.asyncIterator]() { return iterable; },
    next() {
      if (closed) return Promise.resolve({ done: true, value: undefined });
      return new Promise(resolve => { release = resolve; });
    },
    return() {
      closed = true;
      const settle = release;
      release = null;
      if (settle) settle({ done: true, value: undefined });
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  return { iterable, close: () => iterable.return() };
}

/** Clamp a probe timeout into a bounded, testable range; the default is 12s. */
function boundedProbeTimeout(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return USAGE_PROBE_TIMEOUT_MS;
  return Math.min(Math.max(1, Math.round(number)), USAGE_PROBE_TIMEOUT_CEILING_MS);
}

/**
 * Normalize the SDK usage control response without inventing a limit.
 *
 * `rate_limits_available: false` (API key, Bedrock, Vertex, missing profile
 * scope) and an absent `rate_limits` object both answer `ok: true` with
 * `rateLimitsAvailable: false` and `rateLimits: null`. That is an honest
 * "no plan limits here", never a fabricated 0% window.
 */
function normalizeUsageProbeResponse(response) {
  if (!isObject(response)) {
    return { ok: false, code: 'usage_unavailable', message: 'The Claude usage control returned no structured data.' };
  }
  const rateLimits = isObject(response.rate_limits) ? response.rate_limits : null;
  if (response.rate_limits_available !== true || rateLimits === null) {
    return { ok: true, rateLimitsAvailable: false, rateLimits: null };
  }
  return { ok: true, rateLimitsAvailable: true, rateLimits };
}

function closeQuery(target) {
  try { if (target && typeof target.close === 'function') target.close(); } catch { /* best-effort cleanup */ }
}

/** A pure control session: no tools, MCP servers, hooks, agents, settings or persistence. */
function probeOptions(executable, controller) {
  return {
    permissionMode: 'default',
    tools: [],
    allowedTools: [],
    disallowedTools: [...BLOCKED_TOOLS],
    canUseTool: () => ({ behavior: 'deny', message: 'The Claude usage probe runs no tools.' }),
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    hooks: {},
    agents: {},
    persistSession: false,
    includePartialMessages: false,
    pathToClaudeCodeExecutable: executable,
    abortController: controller,
  };
}

/**
 * Owns the probe's resources: its AbortController, the timeout ceiling, the
 * caller-abort listener and the query handle. Every failure mode is an
 * independent promise, so the whole probe, including SDK/query creation, obeys
 * one ceiling and a caller abort settles promptly even if a query
 * implementation ignores the controller.
 */
class ProbeSession {
  #externalSignal;
  #timeoutMs;
  #timer = null;
  #abortListener = null;
  #finished = false;
  #query = null;

  constructor({ externalSignal, timeoutMs }) {
    this.controller = new AbortController();
    this.#externalSignal = externalSignal;
    this.#timeoutMs = timeoutMs;
  }

  /** Rejects with `usage_probe_timeout` once the ceiling elapses. */
  startCeiling() {
    return new Promise((_, reject) => {
      this.#timer = setTimeout(() => {
        const error = new Error('Claude usage probe timed out.');
        error.code = 'usage_probe_timeout';
        reject(error);
      }, this.#timeoutMs);
      if (typeof this.#timer.unref === 'function') this.#timer.unref();
    });
  }

  /** Rejects with `usage_probe_aborted` when the caller's signal aborts. */
  watchAbort() {
    return new Promise((_, reject) => {
      if (!this.#externalSignal) return;
      this.#abortListener = () => {
        try { this.controller.abort(); } catch { /* already aborted */ }
        const error = new Error('Claude usage probe was cancelled.');
        error.code = 'usage_probe_aborted';
        reject(error);
      };
      if (this.#externalSignal.aborted) this.#abortListener();
      else this.#externalSignal.addEventListener('abort', this.#abortListener, { once: true });
    });
  }

  /**
   * A query that only finishes creating after the ceiling/abort has already
   * settled is still an owned process: close it the moment it appears.
   */
  adopt(created) {
    created.then(value => { this.#query = value; if (this.#finished) closeQuery(value); }, () => {});
  }

  /** Issue the usage control call, unless the probe already settled. */
  requestUsage(value) {
    // A query that only appeared after the ceiling/abort settled is closed by
    // `adopt`; never issue a control call on it.
    if (this.#finished) return null;
    if (!value || typeof value[USAGE_CONTROL_METHOD] !== 'function') {
      const error = new Error(`The installed ${SDK_PACKAGE} does not expose the usage control API.`);
      error.code = 'usage_probe_api_missing';
      throw error;
    }
    return value[USAGE_CONTROL_METHOD]({ skipBehaviors: true });
  }

  /** Release everything this call owns so no stray CLI process outlives it. */
  async dispose(prompt) {
    this.#finished = true;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#externalSignal && this.#abortListener) {
      this.#externalSignal.removeEventListener('abort', this.#abortListener);
    }
    closeQuery(this.#query);
    try { this.controller.abort(); } catch { /* already aborted */ }
    try { await prompt.close(); } catch { /* best-effort cleanup */ }
  }
}

/** Map a probe failure to an honest result code; never guess at a limit. */
function probeFailure(error, { timeoutMs, externalSignal, controller }) {
  if (error?.code === 'usage_probe_timeout') {
    return { ok: false, code: 'timeout', message: `The Claude usage probe exceeded ${timeoutMs} ms.` };
  }
  if (error?.code === 'usage_probe_aborted') {
    return { ok: false, code: 'aborted', message: 'Claude usage probe was cancelled.' };
  }
  if (error?.code === 'usage_probe_api_missing') {
    return {
      ok: false,
      code: 'usage_api_unavailable',
      message: `The installed ${SDK_PACKAGE} does not expose the usage control API.`,
    };
  }
  if (isMissingSdkError(error)) {
    return {
      ok: false,
      code: 'dependency_missing',
      message: scrubSecrets(cleanText(error.message || `Install ${SDK_PACKAGE}.`)),
    };
  }
  if (externalSignal?.aborted || controller.signal.aborted) {
    return { ok: false, code: 'aborted', message: 'Claude usage probe was cancelled.' };
  }
  return {
    ok: false,
    code: 'usage_probe_failed',
    // Best-effort credential scrub: a provider error can echo an Authorization
    // header or a token, and this message must never carry one onward.
    message: scrubSecrets(cleanText(error?.message || error || 'Claude usage probe failed.', ERROR_LIMIT)),
  };
}

/**
 * Read Claude plan rate limits through the SDK's headless usage control.
 *
 * This is a control-only, read-only probe — it never sends a prompt, never
 * advertises a tool/MCP server/hook/agent/setting, and never persists a session.
 * Auth is the installed CLI's own login (same OS user); no API key is read,
 * substituted or logged, and this module still never touches a credential file.
 *
 * The session and its AbortController are owned by this call and are closed and
 * aborted in `finally`, so a timeout or a caller abort cannot leave a stray
 * CLI process. Failures are reported honestly by code
 * (`executable_required`, `usage_api_unavailable`, `timeout`, `aborted`,
 * `dependency_missing`, `usage_probe_failed`) and never guessed at.
 *
 * @param {{executable?: string, queryFn?: Function, timeoutMs?: number,
 *   signal?: AbortSignal}} [input]
 * @returns {Promise<{ok: boolean, rateLimitsAvailable?: boolean,
 *   rateLimits?: object|null, code?: string, message?: string}>}
 */
async function readClaudeRateLimits(input = {}) {
  const params = isObject(input) ? input : {};
  const executable = typeof params.executable === 'string' && params.executable.trim()
    ? params.executable.trim() : null;
  if (!executable) {
    return { ok: false, code: 'executable_required', message: 'An explicit Claude CLI executable path is required.' };
  }
  if (params.signal?.aborted) {
    return { ok: false, code: 'aborted', message: 'Claude usage probe was cancelled.' };
  }
  const queryFn = typeof params.queryFn === 'function' ? params.queryFn : defaultQueryFn;
  const timeoutMs = boundedProbeTimeout(params.timeoutMs);
  const externalSignal = params.signal && typeof params.signal.addEventListener === 'function' ? params.signal : null;

  const session = new ProbeSession({ externalSignal, timeoutMs });
  const prompt = idlePrompt();
  const options = probeOptions(executable, session.controller);
  const ceiling = session.startCeiling();
  const aborted = session.watchAbort();

  try {
    const created = Promise.resolve(queryFn({ prompt: prompt.iterable, options }));
    session.adopt(created);
    const probe = created.then(value => session.requestUsage(value));
    const response = await Promise.race([probe, ceiling, aborted]);
    return normalizeUsageProbeResponse(response);
  } catch (error) {
    return probeFailure(error, { timeoutMs, externalSignal, controller: session.controller });
  } finally {
    await session.dispose(prompt);
  }
}

module.exports = {
  readClaudeRateLimits, USAGE_CONTROL_METHOD, USAGE_PROBE_TIMEOUT_MS, USAGE_PROBE_TIMEOUT_CEILING_MS,
};
