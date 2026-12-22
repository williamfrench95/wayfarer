'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const WORKER_FILE = path.resolve(__dirname, '..', '..', 'telemetry', 'resource-worker.cjs');

const numberOrNull = value =>
  (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null);

/** One Codex quota window from its response headers, or null when it is absent or out of range. */
function quotaWindow(headers, name) {
  const field = suffix => numberOrNull(headers[`x-codex-${name}-${suffix}`]);
  const used = field('used-percent');
  if (used === null || used < 0 || used > 100) return null;
  const reset = field('reset-after-seconds');
  return {
    used_percent: used,
    window_minutes: field('window-minutes'),
    resets_at: reset === null ? null : Date.now() / 1000 + reset,
  };
}

/**
 * Own the worker thread that indexes local usage records. It runs only when the launcher names both
 * a home and a state root; without them `current()` stays at "loading" and `post` does nothing.
 */
function createResourceReader({ resourceHome, resourceStateRoot, accountChecks }) {
  const enabled = !!(resourceHome && resourceStateRoot);
  let resources = { status: 'loading' };
  const worker = enabled ? new Worker(WORKER_FILE, {
    workerData: { home: resourceHome, stateRoot: resourceStateRoot, accountChecks: accountChecks === true },
  }) : null;
  worker?.on('message', value => { resources = value.error ? { ...resources, readerError: value.error } : value; });
  worker?.on('error', () => { resources = { ...resources, readerError: 'Resource reader unavailable' }; });
  worker?.unref();

  const post = message => worker?.postMessage(message);
  return {
    enabled,
    post,
    current: () => resources,
    /** Record the quota an OpenAI response reports about its own account. */
    recordQuota(provider, headers) {
      if (provider !== 'openai') return;
      const primary = quotaWindow(headers, 'primary');
      const secondary = quotaWindow(headers, 'secondary');
      if (primary || secondary) post({ type: 'quota', value: { limit_id: 'codex', limit_name: 'Codex', primary, secondary } });
    },
    stop: () => worker?.terminate(),
  };
}

module.exports = { createResourceReader };
