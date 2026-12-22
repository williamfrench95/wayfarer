'use strict';

const { spawn: nodeSpawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { isObject } = require('../shared/validate.cjs');
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 30000;
const label = value => typeof value === 'string' && value.trim() !== '' && value.length <= 200;
const count = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const fraction = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function normalizeAgyQuota(value, at = Date.now()) {
  const unknown = { status: 'unknown', at, groups: [] };
  if (!isObject(value) || value.status !== 'SUCCESS' || value.command?.name !== 'usage') return unknown;
  const source = value.command.data?.groups;
  if (!Array.isArray(source) || !source.length || source.length > 30) return unknown;
  const groups = [];
  for (const group of source) {
    if (!isObject(group) || !label(group.name) || !Array.isArray(group.buckets) || !group.buckets.length || group.buckets.length > 50) return unknown;
    const buckets = [];
    for (const bucket of group.buckets) {
      if (!isObject(bucket) || !label(bucket.id) || !label(bucket.name) || !label(bucket.window) || !fraction(bucket.remaining_fraction)) return unknown;
      const resetsAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      if (!Number.isFinite(resetsAt) || resetsAt <= 0) return unknown;
      const remainingPercent = bucket.remaining_fraction * 100;
      buckets.push({ id: bucket.id, name: bucket.name, window: bucket.window, remainingPercent, usedPercent: 100 - remainingPercent, resetsAt });
    }
    groups.push({ name: group.name, buckets });
  }
  return { status: 'observed', at, groups };
}

// Dedicated telemetry is trusted only for its identity, never for derived counts.
function normalizeAgyUsage(value, id = value?.conversation_id) {
  if (!isObject(value) || value.command || !label(id) || !isObject(value.usage)) return null;
  if (value.status !== undefined && value.status !== 'SUCCESS') return null;
  const usage = value.usage;
  const fields = { input: 'input_tokens', output: 'output_tokens', cached: 'cache_read_tokens', total: 'total_tokens', thinking: 'thinking_tokens' };
  const row = { id, model: label(value.model) ? value.model : 'AGY reported usage' };
  let reported = false;
  for (const [key, field] of Object.entries(fields)) {
    const raw = usage[field];
    if (raw !== undefined && raw !== null && !count(raw)) return null;
    row[key] = count(raw) ? raw : null;
    reported ||= row[key] !== null;
  }
  return reported ? row : null;
}

/** Fixed control command: no prompt, model selection, shell or inference. */
function readAgyQuota({ home = os.homedir(), platform = process.platform, spawn = nodeSpawn,
  timeoutMs = MAX_TIMEOUT_MS, maxOutputBytes = MAX_OUTPUT_BYTES, now = Date.now } = {}) {
  const unavailable = () => ({ status: 'unavailable', at: now(), groups: [] });
  if (platform !== 'win32' || !path.win32.isAbsolute(home)) return Promise.resolve(unavailable());
  const executable = path.win32.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  const timeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(MAX_TIMEOUT_MS, timeoutMs)) : MAX_TIMEOUT_MS;
  const limit = Number.isFinite(maxOutputBytes) ? Math.max(1, Math.min(MAX_OUTPUT_BYTES, maxOutputBytes)) : MAX_OUTPUT_BYTES;
  return new Promise(resolve => {
    let child, timer, done = false, bytes = 0;
    const chunks = [];
    const finish = (value, kill = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (kill) { try { child?.kill(); } catch {} }
      resolve(value);
    };
    try {
      child = spawn(executable, ['--print', '/usage', '--output-format', 'json', '--print-timeout', '30s'],
        { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      timer = setTimeout(() => finish(unavailable(), true), timeout);
      child.on('error', () => finish(unavailable(), true));
      const receive = (data, stdout) => {
        if (done) return;
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        bytes += chunk.length;
        if (bytes > limit) return finish(unavailable(), true);
        if (stdout) chunks.push(chunk);
      };
      child.stdout.on('data', data => receive(data, true));
      child.stderr.on('data', data => receive(data, false));
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => finish(unavailable(), true));
      child.on('close', code => {
        if (done) return;
        if (code !== 0) return finish(unavailable());
        try { finish(normalizeAgyQuota(JSON.parse(Buffer.concat(chunks).toString('utf8')), now())); }
        catch { finish(unavailable()); }
      });
      child.stdin.end();
    } catch { finish(unavailable(), true); }
  });
}

module.exports = { readAgyQuota, normalizeAgyQuota, normalizeAgyUsage };
