'use strict';
/**
 * Local resource collector (worker thread).
 *
 * Reads local Codex/Claude transcript files and the bridge's own reported
 * usage, then emits normalized metrics only. Prompt text, raw provider
 * payloads, and credentials never reach snapshots or persisted state.
 *
 * Network access is limited to the two user-approved account endpoints, at
 * most once every five minutes, with the last normalized observation cached
 * under the private runtime state directory. No redirects are followed. AGY
 * quota uses its bounded, noninteractive CLI /usage control in the same slot.
 */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { parentPort, workerData } = require('node:worker_threads');
const { normalizeCodexEvent, normalizeClaudeMessage, normalizeClaudeQuota, normalizeClaudeExtraUsage } = require('./resource-parsers.cjs');
const { PRICING, deepseekUsage, priceUsage } = require('./resource-costs.cjs');
// The cockpit Claude adapter owns the control-only usage probe (reusing its SDK
// loader). Only the bounded helper is used here; the worker owns no SDK code.
const { readClaudeRateLimits } = require('../workers/cockpit-claude-interactive.cjs');

const { readAgyQuota, normalizeAgyQuota, normalizeAgyUsage } = require('./resource-agy.cjs');
let agyUsageProbe = readAgyQuota;
let agyQuota = { status: 'unknown', at: Date.now(), groups: [] };

const runtime = {
  home: (workerData && workerData.home) || '',
  stateRoot: (workerData && workerData.stateRoot) || '',
  accountChecks: Boolean(workerData && workerData.accountChecks),
  dshTelemetry: '',
};

// Claude CLI usage probe. Injectable for tests; the production path resolves the
// installed executable and calls the adapter helper. Nothing else is read from
// the environment: the CLI's own login is the only credential source.
let claudeUsageProbe = null;
let claudeExecutableOverride = null;

const sevenDays = 7 * 86400000;
// Real AGY/Codex usage sits seven or more levels down inside MCP-wrapped tool
// output: output[] -> block.text -> envelope.content[] -> item.text -> usage.
const MAX_NESTED_DEPTH = 12;
const LINE_MAX_BYTES = 4194304;
const TEXT_MAX_BYTES = 2097152;
const TAIL_BYTES = 2097152;
const LIVE_READ_BYTES = 2097152;
const BACKFILL_CHUNK_BYTES = 1048576;
const BACKFILL_MAX_BYTES = 16777216;
const SCAN_LIVE_BUDGET = 16777216;
const SCAN_BACKFILL_BUDGET = 8388608;
const PRIME_MAX_PER_SCAN = 8;
const DISCOVERY_INTERVAL_MS = 30000;
const MAX_FILES = 2000;
const USAGE_STATE_FILE = 'bridge-usage.json';
const USAGE_STATE_MAX_BYTES = 2097152;
const USAGE_MAX_RECORDS = 5000;

// DSH worker telemetry (sibling worktree). Metadata only: the reader never
// keeps a prompt, response, log line, path or credential from these files.
const DSH_SCHEMA = 'dsh.telemetry/v1';
const DSH_PROVIDER_REQUEST = 'provider_request';
const DSH_TELEMETRY_FILE = 'dsh_telemetry.jsonl';
const DSH_TAIL_BYTES = 1048576;
const DSH_MAX_LINES = 10000;

const ACCOUNT_ENDPOINTS = Object.freeze({
  claudeUsage: 'https://api.anthropic.com/api/oauth/usage',
  deepseekBalance: 'https://api.deepseek.com/user/balance',
});
const ACCOUNT_ENDPOINT_URLS = new Set(Object.values(ACCOUNT_ENDPOINTS));

const files = new Map();
const claude = new Map();
const codex = new Map();
const limits = new Map();
const deepseek = new Map();
const agy = new Map();
let discoveryAt = 0;
let scanning = false;
let bytesRead = 0;
let backfillBytes = 0;
let skippedLines = 0;
let balance = { status: 'authorization_required', at: null };
let quota = { status: 'unavailable', source: 'No local quota record yet', at: null, windows: {}, extraUsage: null };
let quotaCaptureMtime = 0;
const usageState = { loaded: 0, savedAt: null };
const dsh = { status: 'waiting', readAt: 0, size: 0, scanned: 0, recorded: 0, skipped: 0, basisSkipped: 0, unknownCacheSkipped: 0, cacheWriteReported: 0, lastAt: null };
let dshCarry = '';

function post(message) {
  if (parentPort) parentPort.postMessage(message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stampMs(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function boundedSet(map, key, value, max = 50000) {
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}

function upsertLimit(limit, at, source) {
  if (!limit || !limit.id || (!limit.primary && !limit.secondary)) return;
  const existing = limits.get(limit.id);
  if (!existing || at >= existing.at) limits.set(limit.id, { ...limit, at, source });
}

/* ------------------------------------------------------------------ *
 * Normalized usage records (bridge + Claude MCP), persisted privately
 * ------------------------------------------------------------------ */

function usageStatePath() {
  return runtime.stateRoot ? path.join(runtime.stateRoot, USAGE_STATE_FILE) : null;
}

function storedUsageRow(record) {
  return {
    id: record.id,
    at: record.at,
    source: record.source,
    model: record.model,
    input: record.input,
    output: record.output,
    cached: record.cached,
    uncached: record.uncached,
    total: record.total,
  };
}

function normalizeStoredUsage(row) {
  if (!isRecord(row)) return null;
  const id = typeof row.id === 'string' && row.id.trim() !== '' && row.id.length <= 200 ? row.id : null;
  const at = typeof row.at === 'number' && Number.isSafeInteger(row.at) && row.at > 0 ? row.at : null;
  const model = typeof row.model === 'string' && row.model.trim() !== '' && row.model.length <= 100 ? row.model : null;
  const input = safeInteger(row.input);
  const output = safeInteger(row.output);
  if (id === null || at === null || model === null || input === null || output === null) return null;
  let cached = row.cached === null || row.cached === undefined ? null : safeInteger(row.cached);
  if (cached !== null && cached > input) cached = null;
  const uncached = cached === null ? null : input - cached;
  const storedUncached = row.uncached === null || row.uncached === undefined ? null : safeInteger(row.uncached);
  if (storedUncached !== null && storedUncached !== uncached) return null;
  const source = typeof row.source === 'string' && row.source.length <= 64 ? row.source : 'Local';
  return { id, at, source, model, input, output, cached, uncached, total: input + output };
}

async function loadUsageState() {
  const file = usageStatePath();
  if (!file) return 0;
  let text;
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size > USAGE_STATE_MAX_BYTES) return 0;
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return 0;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 0;
  }
  const rows = Array.isArray(parsed && parsed.records) ? parsed.records : [];
  const cutoff = Date.now() - sevenDays;
  const dedup = new Map();
  for (const row of rows.slice(0, USAGE_MAX_RECORDS * 2)) {
    const record = normalizeStoredUsage(row);
    if (!record || record.at < cutoff) continue;
    const existing = dedup.get(record.id);
    if (!existing || record.at >= existing.at) dedup.set(record.id, record);
  }
  let loaded = 0;
  for (const [id, record] of dedup) {
    const existing = deepseek.get(id);
    if (!existing || record.at >= existing.at) {
      deepseek.set(id, { ...record, price: priceUsage(record, record.at) });
      loaded++;
    }
  }
  for (const row of (Array.isArray(parsed && parsed.agyRecords) ? parsed.agyRecords : []).slice(0, USAGE_MAX_RECORDS)) {
    if (!isRecord(row)) continue;
    agyUsageRecord(row.id, { model: row.model, usage: {
      input_tokens: row.input, output_tokens: row.output, cache_read_tokens: row.cached,
      total_tokens: row.total, thinking_tokens: row.thinking,
    } }, row.at, false);
  }
  usageState.loaded = loaded;
  return loaded;
}

async function writeUsageState() {
  const file = usageStatePath();
  if (!file) return false;
  const cutoff = Date.now() - sevenDays;
  const records = [];
  let size = 100; // Envelope and array punctuation.
  for (const record of [...deepseek.values()].sort((a, b) => b.at - a.at)) {
    if (record.at < cutoff || records.length >= USAGE_MAX_RECORDS) continue;
    const row = storedUsageRow(record);
    const line = JSON.stringify(row);
    const bytes = Buffer.byteLength(line) + 1;
    if (size + bytes > USAGE_STATE_MAX_BYTES) break;
    records.push(row);
    size += bytes;
  }
  const agyRecords = [];
  for (const row of [...agy.values()].filter(row => row.at >= cutoff).sort((a, b) => b.at - a.at).slice(0, USAGE_MAX_RECORDS)) {
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size + bytes > USAGE_STATE_MAX_BYTES) break;
    agyRecords.push(row);
    size += bytes;
  }
  const payload = JSON.stringify({ version: 1, at: Date.now(), records, agyRecords });
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    await fs.promises.mkdir(runtime.stateRoot, { recursive: true });
    await fs.promises.writeFile(temporary, payload, { mode: 0o600 });
    await fs.promises.rename(temporary, file);
  } catch {
    try {
      await fs.promises.rm(temporary, { force: true });
    } catch {}
    return false;
  }
  usageState.savedAt = Date.now();
  return true;
}

let persistTimer = null;
let persistRunning = false;
let persistDirty = false;

let persistPromise = null;
function flushUsageState() {
  if (persistPromise) return persistPromise;
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistRunning = true;
  persistPromise = (async () => {
    let ok = true;
    // Yield once so the shared promise exists even when there is nothing dirty.
    await Promise.resolve();
    try {
      while (persistDirty) {
        persistDirty = false;
        ok = (await writeUsageState()) && ok;
      }
      return ok;
    } finally {
      persistRunning = false;
      persistPromise = null;
      if (persistDirty) scheduleUsagePersist();
    }
  })();
  return persistPromise;
}

function scheduleUsagePersist() {
  persistDirty = true;
  if (persistTimer || persistRunning) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushUsageState();
  }, 250);
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
}

function usageRecord(id, value, at, source) {
  const usage = deepseekUsage(value);
  if (!usage || typeof id !== 'string' || id === '' || !Number.isFinite(at) || at < Date.now() - sevenDays) return null;
  const existing = deepseek.get(id);
  if (existing && at < existing.at) return existing;
  const record = { id, at, source, ...usage, price: priceUsage(usage, at) };
  boundedSet(deepseek, id, record);
  scheduleUsagePersist();
  return record;
}

function agyUsageRecord(id, value, at, persist = true) {
  if (typeof id !== 'string' || !id.trim()) return null;
  if (!Number.isSafeInteger(at) || at <= 0 || at < Date.now() - sevenDays) return null;
  const normalized = normalizeAgyUsage(value, id);
  if (!normalized) return null;
  const existing = agy.get(id);
  if (existing && at < existing.at) return existing;
  const row = { ...normalized, at };
  if (row.model === 'AGY reported usage' && existing) row.model = existing.model;
  boundedSet(agy, id, row, USAGE_MAX_RECORDS);
  if (persist) scheduleUsagePersist();
  return row;
}

function ingestUsage(message) {
  if (!isRecord(message)) return null;
  if (message.provider === 'agy') return agyUsageRecord(message.id, message.value, message.at);
  return usageRecord('bridge:' + message.id, message.value, message.at, 'Bridge');
}

/* ------------------------------------------------------------------ *
 * DSH worker telemetry (sibling `.handoff-runtime/dsh-worker`)
 *
 * Reads only `provider_request` events from the sibling worker's append-only
 * JSONL and normalizes them into the same usage record store as the bridge
 * and Claude MCP results, so the Operations console's DeepSeek spend covers the DSH
 * source too. Aggregate `run_start`/`run_end` lines are ignored: the
 * per-request lines are the only ones carrying disjoint per-step usage.
 * ------------------------------------------------------------------ */

/** The sibling DSH worktree, derived from this file's own location. */
function dshRootFromRuntime() {
  // Telemetry belongs to this installation's explicit state, never a sibling
  // development checkout. An unconfigured collector has nothing to inspect.
  return runtime.stateRoot ? path.join(runtime.stateRoot, 'dsh-worker') : null;
}

function dshTelemetryPath() {
  if (runtime.dshTelemetry) return runtime.dshTelemetry;
  const root = dshRootFromRuntime();
  return root ? path.join(root, DSH_TELEMETRY_FILE) : null;
}

/**
 * Normalize one telemetry line into a usage-record input, or a skip marker.
 *
 * dsh's `tokens.input` is already UNCACHED input (disjoint from
 * `cache_read`), while the bridge/DeepSeek convention here wants the total
 * prompt with the cached subset broken out. So the total is
 * `input + cache_read`, `cached` is the cache-read subset, and the billed
 * uncached remainder is `input` — never subtracted a second time.
 *
 * A missing `cache_read` makes that total unknowable: the uncached remainder
 * is not the prompt total, so the line comes back as `{ skip }` and is never
 * normalized into a record. `cache_creation` has no line on the verified rate
 * card and is never folded into the priced buckets; a missing figure stays
 * unknown, never 0.
 *
 * Returns null when the row is not a well-formed DSH provider_request.
 */
function dshEventUsage(row) {
  if (!isRecord(row) || row.schema !== DSH_SCHEMA || row.event !== DSH_PROVIDER_REQUEST) return null;
  // Only `incremental` is one request's own consumption. A `cumulative` line is
  // the run's running total: adding it as another request would double-count it
  // against the requests it already includes, so it is skipped and counted.
  if (row.usage_basis !== 'incremental') return null;
  if (typeof row.run_id !== 'string' || row.run_id === '' || row.run_id.length > 200) return null;
  if (typeof row.request_id !== 'string' || row.request_id === '' || row.request_id.length > 200) return null;
  if (typeof row.model !== 'string' || !/^deepseek[-/]/.test(row.model) || row.model.length > 100) return null;
  const at = stampMs(row.ts);
  if (at === null) return null;
  const tokens = isRecord(row.tokens) ? row.tokens : {};
  const uncached = safeInteger(tokens.input);
  const output = safeInteger(tokens.output);
  // A total with any unknown term is unknown: no record is invented.
  if (uncached === null || output === null) return null;
  const cached = safeInteger(tokens.cache_read);
  // Unknown cache: `uncached` is not a total, so no record is manufactured.
  if (cached === null) return { skip: 'unknown_cache' };
  const usage = { prompt_tokens: uncached + cached, prompt_cache_hit_tokens: cached, completion_tokens: output };
  const id = 'dsh:' + row.run_id + ':' + row.request_id;
  // The persisted store only keeps ids it can round-trip; a longer composed id
  // would silently vanish on reload, so skip it rather than record a phantom.
  if (id.length > 200) return null;
  return {
    id,
    at,
    cacheWrite: safeInteger(tokens.cache_creation) !== null,
    value: { model: row.model, usage },
  };
}

/** Bounded tail read of the telemetry file; stable dedup lives in usageRecord. */
async function collectDsh() {
  const file = dshTelemetryPath();
  if (!file) return;
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch (error) {
    dsh.status = error && error.code === 'ENOENT' ? 'waiting' : 'unreadable';
    dsh.readAt = 0;
    dsh.size = 0;
    dshCarry = '';
    return;
  }
  if (!stat.isFile()) {
    dsh.status = 'unreadable';
    return;
  }
  let start = dsh.readAt;
  if (stat.size < start) {
    dshCarry = '';
    start = 0;
  }
  if (stat.size - start > DSH_TAIL_BYTES) start = stat.size - DSH_TAIL_BYTES;
  // A window that does not begin where the last read ended starts mid-line:
  // any carried tail and the partial head line are dropped, not parsed.
  const truncated = start !== dsh.readAt;
  if (truncated) dshCarry = '';
  dsh.size = stat.size;
  if (stat.size <= start) {
    dsh.status = 'ok';
    return;
  }
  const length = stat.size - start;
  let read = 0;
  const buffer = Buffer.allocUnsafe(length);
  let handle = null;
  try {
    handle = await fs.promises.open(file, 'r');
    ({ bytesRead: read } = await handle.read(buffer, 0, length, start));
    dsh.readAt = start + read;
  } catch {
    dsh.status = 'unreadable';
    return;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  dsh.status = 'ok';
  const text = dshCarry + buffer.subarray(0, read).toString('utf8');
  const lines = text.split('\n');
  dshCarry = lines.pop() || '';
  if (truncated && lines.length > 0) lines.shift();
  if (dshCarry.length > LINE_MAX_BYTES) dshCarry = '';
  let index = 0;
  for (const line of lines) {
    if (index++ >= DSH_MAX_LINES) break;
    if (line.trim() === '') continue;
    dsh.scanned++;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      dsh.skipped++;
      continue;
    }
    if (isRecord(row) && row.schema === DSH_SCHEMA && row.event === DSH_PROVIDER_REQUEST && row.usage_basis !== 'incremental') {
      dsh.basisSkipped++;
      dsh.skipped++;
      continue;
    }
    const event = dshEventUsage(row);
    if (!event) {
      dsh.skipped++;
      continue;
    }
    if (event.skip) {
      dsh.unknownCacheSkipped++;
      dsh.skipped++;
      continue;
    }
    if (event.cacheWrite) dsh.cacheWriteReported++;
    if (usageRecord(event.id, event.value, event.at, 'DSH')) {
      dsh.recorded++;
      dsh.lastAt = dsh.lastAt === null ? event.at : Math.max(dsh.lastAt, event.at);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Transcript ingestion
 * ------------------------------------------------------------------ */

function ingest(raw, file) {
  if (raw.length > LINE_MAX_BYTES) {
    skippedLines++;
    return;
  }
  if (
    !raw.includes('rateLimits') &&
    !raw.includes('conversation_id') &&
    !raw.includes('token_count') &&
    !raw.includes('"assistant"') &&
    !raw.includes('tool_result') &&
    !raw.includes('rate_limits') &&
    !raw.includes('turn_context')
  ) {
    return;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return;
  }
  const at = stampMs(record.timestamp);
  if (at === null || at < Date.now() - sevenDays) return;

  if (file.kind === 'codex') {
    if (record.payload && ['function_call_output', 'custom_tool_call_output'].includes(record.payload.type)) {
      collectAgy(record.payload.output, at);
      collectCodex(record.payload.output, at);
    }
    if (record.type === 'turn_context' && typeof (record.payload && record.payload.model) === 'string') {
      file.model = record.payload.model.slice(0, 100);
    }
    const normalized = normalizeCodexEvent(record);
    if (normalized.limit && (normalized.limit.primary || normalized.limit.secondary)) {
      upsertLimit(normalized.limit, at, 'Codex session event');
    }
    if (normalized.usage) {
      const existing = codex.get(file.id);
      if (!existing || at >= existing.at) {
        boundedSet(codex, file.id, { id: file.id, model: file.model || 'Model not recorded in scan', at, ...normalized.usage }, 2000);
      }
    }
    return;
  }

  const message = normalizeClaudeMessage(record);
  if (message && !message.model.startsWith('<')) {
    const existing = claude.get(message.id);
    if (!existing || at >= existing.at) boundedSet(claude, message.id, message);
  }
  const rateLimits = record.rate_limits || (record.message && record.message.rate_limits);
  if (rateLimits) {
    const windows = normalizeClaudeQuota(rateLimits, at);
    if (Object.values(windows).some(Boolean) && (!quota.at || at >= quota.at)) {
      // Credits eligibility travels beside the windows, never mixed into them: the UI must be able
      // to tell plan credits apart from real overage, and this metadata never enables billing.
      quota = { status: 'observed', source: 'Local Claude runtime', at, windows, extraUsage: normalizeClaudeExtraUsage(rateLimits.extra_usage) };
    }
  }
  const blocks = record.message && record.message.content;
  if (!Array.isArray(blocks)) return;
  let index = 0;
  for (const block of blocks) {
    if (!block || block.type !== 'tool_result' || !block.tool_use_id) continue;
    const content = typeof block.content === 'string' ? [{ text: block.content }] : block.content;
    collectAgy(content, at);
    const found = findDeepseekUsage(content);
    if (found) usageRecord('mcp:' + block.tool_use_id + ':' + index, found, at, 'Claude MCP');
    index++;
  }
}

/** Bounded recursive search for the first `{model, usage}` bridge result. */
function findDeepseekUsage(value, depth = 0) {
  if (depth > MAX_NESTED_DEPTH || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.length > TEXT_MAX_BYTES || !value.includes('usage')) return null;
    try {
      return findDeepseekUsage(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) {
      const found = findDeepseekUsage(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  if (deepseekUsage(value)) return value;
  for (const key of ['text', 'content', 'output', 'result']) {
    if (value[key] === null || value[key] === undefined) continue;
    const found = findDeepseekUsage(value[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Walk nested tool output looking for Codex account rate-limit snapshots.
 * The snapshot path is deeper than the old depth-6 guard allowed, so real
 * `rateLimitsByLimitId` observations were previously dropped.
 */
function collectCodex(value, at, depth = 0) {
  if (depth > MAX_NESTED_DEPTH || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.length > TEXT_MAX_BYTES || !value.includes('rateLimits')) return;
    try {
      collectCodex(JSON.parse(value), at, depth + 1);
    } catch {}
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) collectCodex(item, at, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  ingestCodexAccountSnapshot(value, at);
  for (const key of ['text', 'content', 'output']) {
    if (value[key] === null || value[key] === undefined) continue;
    collectCodex(value[key], at, depth + 1);
  }
}

function ingestCodexAccountSnapshot(value, at) {
  if (isRecord(value.rateLimitsByLimitId)) {
    for (const [key, row] of Object.entries(value.rateLimitsByLimitId).slice(0, 20)) {
      const limit = normalizeCodexLimitRecord(row, key);
      if (limit) upsertLimit(limit, at, 'Codex account snapshot recorded in local session');
    }
    return;
  }
  if (isRecord(value.rateLimits)) {
    const limit = normalizeCodexLimitRecord(value.rateLimits, 'codex');
    if (limit) upsertLimit(limit, at, 'Codex account snapshot recorded in local session');
  }
}

function normalizeCodexLimitRecord(row, fallbackId) {
  const source = isRecord(row) ? row : {};
  const normalized = normalizeCodexEvent({
    type: 'event_msg',
    payload: {
      type: 'rate_limits',
      limit_id: source.limitId || source.limit_id || fallbackId,
      limit_name: source.limitName || source.limit_name || null,
      primary: source.primary,
      secondary: source.secondary,
    },
  });
  return normalized.limit && (normalized.limit.primary || normalized.limit.secondary) ? normalized.limit : null;
}

/** Walk nested tool output looking for AGY `conversation_id` usage records. */
function collectAgy(value, at, depth = 0, budget = { nodes: 0, bytes: 0 }) {
  if (++budget.nodes > 2000 || depth > MAX_NESTED_DEPTH || value === null || value === undefined) return;
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value);
    if (budget.bytes > LINE_MAX_BYTES || value.length > TEXT_MAX_BYTES || !value.includes('conversation_id')) return;
    try { collectAgy(JSON.parse(value), at, depth + 1, budget); } catch {}
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) collectAgy(item, at, depth + 1, budget);
    return;
  }
  if (!isRecord(value)) return;
  // A provider envelope is a leaf: never mine its inference text for counters.
  if ('conversation_id' in value || 'command' in value) {
    if (value.status === 'SUCCESS') agyUsageRecord(value.conversation_id, value, at);
    return;
  }
  for (const key of ['text', 'content', 'output', 'stdout', 'structuredContent']) {
    if (value[key] !== null && value[key] !== undefined) collectAgy(value[key], at, depth + 1, budget);
  }
}

/* ------------------------------------------------------------------ *
 * Bounded progressive file scan (live appends first)
 * ------------------------------------------------------------------ */

async function discover(root, kind, depth = 0, out = []) {
  if (depth > 5 || out.length > 4000) return out;
  let entries;
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await discover(full, kind, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      let stat;
      try {
        stat = await fs.promises.stat(full);
      } catch {
        continue;
      }
      if (stat.mtimeMs > Date.now() - sevenDays) {
        out.push({ path: full, kind, mtime: stat.mtimeMs, size: stat.size, id: entry.name.replace('.jsonl', '') });
      }
    }
  }
  return out;
}

async function refreshDiscoveryIfDue(now) {
  if (discoveryAt && now - discoveryAt < DISCOVERY_INTERVAL_MS) return;
  const all = [
    ...(await discover(path.join(runtime.home, '.codex', 'sessions'), 'codex')),
    ...(await discover(path.join(runtime.home, '.claude', 'projects'), 'claude')),
  ];
  all.sort((a, b) => b.mtime - a.mtime);
  for (const info of all.slice(0, MAX_FILES)) {
    const existing = files.get(info.path);
    if (existing) {
      existing.mtime = info.mtime;
      existing.size = info.size;
    } else {
      files.set(info.path, {
        ...info,
        offset: 0,
        partial: Buffer.alloc(0),
        needsPrime: true,
        primed: false,
        backfillEnd: 0,
        backfillFloor: 0,
        model: null,
      });
    }
  }
  discoveryAt = now;
}

function ingestLine(buffer, file) {
  if (buffer.length === 0) return;
  if (buffer.length > LINE_MAX_BYTES) {
    skippedLines++;
    return;
  }
  ingest(buffer.toString('utf8'), file);
}

async function primeFile(file, budget, stat) {
  file.size = stat.size;
  file.mtime = stat.mtimeMs;
  const start = Math.max(0, stat.size - Math.min(budget, TAIL_BYTES));
  let bytes = 0;
  if (stat.size > start) {
    const handle = await fs.promises.open(file.path, 'r');
    try {
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      const read = await handle.read(buffer, 0, length, start);
      bytes = read.bytesRead;
      bytesRead += bytes;
      const data = buffer.subarray(0, bytes);
      let position = 0;
      if (start > 0) {
        const firstBreak = data.indexOf(10);
        if (firstBreak < 0) {
          // The tail chunk is a single over-long line fragment; its head was
          // cut off, so it cannot be resumed safely.
          file.partial = Buffer.alloc(0);
          file.needsPrime = false;
          file.primed = true;
          file.offset = start + bytes;
          file.backfillEnd = start;
          file.backfillFloor = Math.max(0, start - BACKFILL_MAX_BYTES);
          return bytes;
        }
        position = firstBreak + 1;
      }
      let lineEnd;
      while (position < data.length && (lineEnd = data.indexOf(10, position)) >= 0) {
        ingestLine(data.subarray(position, lineEnd), file);
        position = lineEnd + 1;
      }
      file.partial = Buffer.from(data.subarray(position));
      if (file.partial.length > LINE_MAX_BYTES) {
        file.partial = Buffer.alloc(0);
        skippedLines++;
      }
    } finally {
      await handle.close();
    }
  } else {
    file.partial = Buffer.alloc(0);
  }
  file.offset = start + bytes;
  file.needsPrime = false;
  file.primed = true;
  file.backfillEnd = start;
  file.backfillFloor = Math.max(0, start - BACKFILL_MAX_BYTES);
  return bytes;
}

async function readLive(file, budget, stat) {
  file.size = stat.size;
  file.mtime = stat.mtimeMs;
  if (stat.size < file.offset) {
    file.offset = 0;
    file.partial = Buffer.alloc(0);
  }
  const length = Math.min(stat.size - file.offset, budget, LIVE_READ_BYTES);
  if (length <= 0) return 0;
  const handle = await fs.promises.open(file.path, 'r');
  let data = null;
  try {
    const buffer = Buffer.alloc(length);
    const read = await handle.read(buffer, 0, length, file.offset);
    if (read.bytesRead > 0) data = buffer.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
  if (data === null) return 0;
  file.offset += data.length;
  bytesRead += data.length;
  const all = Buffer.concat([file.partial, data]);
  let position = 0;
  let lineEnd;
  while ((lineEnd = all.indexOf(10, position)) >= 0) {
    ingestLine(all.subarray(position, lineEnd), file);
    position = lineEnd + 1;
  }
  file.partial = Buffer.from(all.subarray(position));
  if (file.partial.length > LINE_MAX_BYTES) {
    file.partial = Buffer.alloc(0);
    skippedLines++;
  }
  return data.length;
}

async function readBackfill(file, budget) {
  const end = file.backfillEnd;
  if (end <= file.backfillFloor) return 0;
  const length = Math.min(end - file.backfillFloor, budget, BACKFILL_CHUNK_BYTES);
  if (length <= 0) return 0;
  const start = end - length;
  const handle = await fs.promises.open(file.path, 'r');
  let data = null;
  try {
    const buffer = Buffer.alloc(length);
    const read = await handle.read(buffer, 0, length, start);
    if (read.bytesRead > 0) data = buffer.subarray(0, read.bytesRead);
  } finally {
    await handle.close();
  }
  file.backfillEnd = start;
  if (data === null) return 0;
  bytesRead += data.length;
  backfillBytes += data.length;
  let position = 0;
  if (start > 0) {
    const firstBreak = data.indexOf(10);
    if (firstBreak < 0) return data.length;
    position = firstBreak + 1;
  }
  let stop = data.length;
  if (data[data.length - 1] !== 10) {
    const lastBreak = data.lastIndexOf(10);
    if (lastBreak < 0) return data.length;
    stop = lastBreak + 1;
  }
  let lineEnd;
  while (position < stop && (lineEnd = data.indexOf(10, position)) >= 0 && lineEnd < stop) {
    ingestLine(data.subarray(position, lineEnd), file);
    position = lineEnd + 1;
  }
  return data.length;
}

async function livePass() {
  const ordered = [...files.values()].sort((a, b) => b.mtime - a.mtime);
  let budget = SCAN_LIVE_BUDGET;
  let primes = 0;
  for (const file of ordered) {
    if (budget <= 0) break;
    let stat;
    try {
      stat = await fs.promises.stat(file.path);
    } catch (error) {
      if (error && error.code === 'ENOENT') files.delete(file.path);
      continue;
    }
    file.size = stat.size;
    file.mtime = stat.mtimeMs;
    if (file.needsPrime) {
      if (primes >= PRIME_MAX_PER_SCAN) continue;
      primes++;
      budget -= await primeFile(file, Math.min(budget, TAIL_BYTES), stat);
    } else if (stat.size > file.offset) {
      budget -= await readLive(file, budget, stat);
    }
  }
}

async function backfillPass() {
  const pending = [...files.values()].filter((file) => file.backfillEnd > file.backfillFloor).sort((a, b) => b.mtime - a.mtime);
  let budget = SCAN_BACKFILL_BUDGET;
  for (const file of pending) {
    if (budget <= 0) break;
    budget -= await readBackfill(file, budget);
  }
}

function prune() {
  const cutoff = Date.now() - sevenDays;
  for (const [key, value] of claude) if (value.at < cutoff) claude.delete(key);
  for (const [key, value] of deepseek) if (value.at < cutoff) deepseek.delete(key);
  for (const [key, value] of agy) if (value.at < cutoff) agy.delete(key);
  for (const [key, file] of files) if (file.mtime < cutoff) files.delete(key);
}

async function loadLocalQuotaCapture() {
  try {
    const file = path.join(runtime.stateRoot, 'claude-quota.json');
    const stat = await fs.promises.stat(file);
    if (stat.size < 65536 && stat.mtimeMs > quotaCaptureMtime) {
      quotaCaptureMtime = stat.mtimeMs;
      const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      const payload = value.rate_limits || value;
      const windows = normalizeClaudeQuota(payload, stat.mtimeMs);
      if (Object.values(windows).some(Boolean)) {
        quota = { status: 'observed', source: 'Local Claude quota capture', at: stat.mtimeMs, windows, extraUsage: normalizeClaudeExtraUsage(payload.extra_usage) };
      }
    }
  } catch {}
}

function aggregate(rows) {
  const models = new Map();
  for (const row of rows) {
    let value = models.get(row.model);
    if (!value) {
      value = { model: row.model, input: 0, cached: 0, cacheWrite: 0, output: 0, total: 0, requests: 0, lastAt: 0 };
      models.set(row.model, value);
    }
    for (const key of ['input', 'output', 'total']) {
      if (!Number.isFinite(row[key])) value[key] = null;
      else if (value[key] !== null) value[key] += row[key];
    }
    for (const key of ['cached', 'cacheWrite']) {
      const part = row[key];
      if (!Number.isFinite(part)) value[key] = null;
      else if (value[key] !== null) value[key] += part;
    }
    value.requests++;
    value.lastAt = Math.max(value.lastAt, row.at);
  }
  return [...models.values()].sort((a, b) => b.lastAt - a.lastAt);
}

function snapshot() {
  const ds = [...deepseek.values()];
  const priced = ds.filter((row) => row.price);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const sessions = [...codex.values()].sort((a, b) => b.at - a.at);
  const all = [...files.values()];
  return {
    at: Date.now(),
    index: {
      files: files.size,
      pendingFiles: all.filter((file) => file.needsPrime || file.size > file.offset).length,
      backlogFiles: all.filter((file) => file.backfillEnd > file.backfillFloor).length,
      primedFiles: all.filter((file) => file.primed).length,
      bytesRead,
      backfillBytes,
      skippedLines,
      scope: 'Local logs modified within 7 days; bounded progressive indexing, live appends first, tail-anchored backfill',
    },
    codex: {
      limits: [...limits.values()].sort((a, b) => (a.id === 'codex' ? -1 : b.id === 'codex' ? 1 : b.at - a.at)),
      sessions: sessions.slice(0, 30),
      models: aggregate(sessions),
      source: 'Per-session cumulative counters; model is latest observed for that session',
    },
    claude: {
      quota,
      models: aggregate([...claude.values()]),
      today: aggregate([...claude.values()].filter((row) => row.at >= today.getTime())),
      messages: claude.size,
      source: 'Unique assistant message IDs in local Claude transcripts',
    },
    deepseek: {
      balance,
      pricing: PRICING,
      models: aggregate(ds),
      requests: ds.length,
      pricedRequests: priced.length,
      unpricedRequests: ds.length - priced.length,
      estimatedUsd: priced.reduce((total, row) => total + row.price.usd, 0),
      recent: ds.sort((a, b) => b.at - a.at).slice(0, 40),
      persisted: { loaded: usageState.loaded, savedAt: usageState.savedAt, file: USAGE_STATE_FILE },
      source: 'Bridge usage + recorded Claude MCP results; normalized counters persisted in private runtime state; current-rate estimate, not an invoice',
    },
    dsh: {
      telemetry: DSH_TELEMETRY_FILE,
      status: dsh.status,
      // Distinct requests held in the record store; a restatement or a re-read
      // of the same tail never inflates this, unlike `observations`.
      providerRequests: ds.reduce((total, row) => total + (row.source === 'DSH' ? 1 : 0), 0),
      observations: dsh.recorded,
      skippedLines: dsh.skipped,
      scannedLines: dsh.scanned,
      basisSkipped: dsh.basisSkipped,
      unknownCacheSkipped: dsh.unknownCacheSkipped,
      cacheWriteReported: dsh.cacheWriteReported,
      lastAt: dsh.lastAt,
      source: 'DSH worker provider_request telemetry; input = uncached + cache_read, cached = cache_read subset; cache_creation reported but unpriced',
    },
    agy: {
      calls: agy.size,
      models: aggregate([...agy.values()]),
      recent: [...agy.values()].sort((a, b) => b.at - a.at).slice(0, 20),
      quota: agyQuota,
      source: 'Actual AGY tool-result usage in Codex logs; total kept as reported, cache never added again, unreported cache stays null',
    },
    errors: [],
  };
}

async function scan() {
  if (scanning) return null;
  scanning = true;
  try {
    await refreshDiscoveryIfDue(Date.now());
    await livePass();
    await backfillPass();
    await collectDsh();
    prune();
    await loadLocalQuotaCapture();
    const value = snapshot();
    post(value);
    return value;
  } catch {
    const error = { error: 'Local usage scan unavailable', at: Date.now() };
    post(error);
    return error;
  } finally {
    scanning = false;
  }
}

/* ------------------------------------------------------------------ *
 * Account observations (whitelisted endpoints, 5-minute floor)
 * ------------------------------------------------------------------ */

let lastAccountAttempt = 0;
let accountBusy = false;

function existsFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the installed Claude CLI executable path, or null.
 *
 * A PATH scan first (the same lookup the cockpit uses), then the portable
 * home-relative install the CLI documents for Windows. The path is only ever
 * handed to the SDK as `pathToClaudeCodeExecutable`; it is never echoed into a
 * snapshot. The resolver never reaches outside the OS user's own PATH/HOME.
 */
function findClaudeExecutable() {
  if (claudeExecutableOverride) return claudeExecutableOverride;
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of ['claude', 'claude.exe', 'claude.cmd']) {
      const candidate = path.join(dir, name);
      if (existsFile(candidate)) return candidate;
    }
  }
  if (runtime.home) {
    const fallback = path.join(runtime.home, '.local', 'bin', 'claude.exe');
    if (existsFile(fallback)) return fallback;
  }
  return null;
}

/**
 * Ask the Claude CLI's own usage control for the plan rate limits. The helper
 * is bounded, control-only and never sends a prompt or model request. Returns a
 * `{ ok, code }` result; it never throws into the account slot.
 */
async function probeClaudeQuota() {
  const executable = findClaudeExecutable();
  if (!executable) return { ok: false, code: 'cli_not_found' };
  const probe = claudeUsageProbe || readClaudeRateLimits;
  return probe({ executable });
}

function jsonGet(url, headers) {
  return new Promise((resolve, reject) => {
    if (!ACCOUNT_ENDPOINT_URLS.has(url)) {
      reject(new Error('Endpoint not allowed'));
      return;
    }
    const request = https.get(url, { headers, timeout: 10000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(Object.assign(new Error('HTTP ' + response.statusCode), { status: response.statusCode }));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) response.destroy(new Error('Response too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Invalid response'));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('Timeout')));
    request.on('error', reject);
  });
}

async function accountChecks() {
  if (!runtime.accountChecks || accountBusy || Date.now() - lastAccountAttempt < 300000) return;
  accountBusy = true;
  lastAccountAttempt = Date.now();
  try {
    await Promise.allSettled([
      (async () => {
        try {
          const observed = await agyUsageProbe({ home: runtime.home || undefined });
          agyQuota = observed.status === 'observed' ? observed : {
            ...agyQuota, status: observed.status === 'unknown' ? 'unknown' : 'unavailable',
            at: agyQuota.groups.length ? agyQuota.at : Date.now(),
          };
        } catch {
          agyQuota = { ...agyQuota, status: 'unavailable', at: agyQuota.groups.length ? agyQuota.at : Date.now() };
        }
      })(),
      (async () => {
        try {
          const raw = JSON.parse(await fs.promises.readFile(path.join(runtime.home, '.claude', '.credentials.json'), 'utf8'));
          const oauth = isRecord(raw.claudeAiOauth) ? raw.claudeAiOauth : {};
          const token = oauth.accessToken;
          const expiresAt = typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null;
          // The native CLI owns OAuth refresh. When the stored access token is
          // already expired a direct endpoint request would only 401/429, so this
          // slot asks the CLI's own usage control instead. Exactly one Claude
          // attempt happens per slot either way, and a failed probe is never
          // followed by a second (401/429) attempt inside the same slot.
          if (expiresAt !== null && expiresAt <= Date.now()) {
            const probe = await probeClaudeQuota();
            if (probe && probe.ok && probe.rateLimitsAvailable && isRecord(probe.rateLimits)) {
              const windows = normalizeClaudeQuota(probe.rateLimits);
              // A response the parser cannot turn into a real window is reported
              // honestly rather than observed with an empty window set.
              if (Object.values(windows).some(Boolean)) {
                quota = {
                  status: 'observed',
                  source: 'Claude CLI usage control (SDK)',
                  at: Date.now(),
                  windows,
                  extraUsage: normalizeClaudeExtraUsage(probe.rateLimits.extra_usage),
                };
              } else {
                quota = { ...quota, status: 'unavailable', error: 'Claude login expired; CLI usage probe returned no windows', attemptAt: Date.now() };
              }
            } else {
              quota = {
                ...quota,
                status: 'unavailable',
                error: 'Claude login expired; CLI usage probe ' + (probe && probe.code ? probe.code : 'unavailable'),
                attemptAt: Date.now(),
              };
            }
            return;
          }
          if (typeof token !== 'string') throw new Error('Login unavailable');
          const response = await jsonGet(ACCOUNT_ENDPOINTS.claudeUsage, {
            Authorization: 'Bearer ' + token,
            'anthropic-beta': 'oauth-2025-04-20',
            Accept: 'application/json',
          });
          const windows = normalizeClaudeQuota(response);
          quota = {
            status: 'observed',
            source: 'Claude account usage endpoint (undocumented)',
            at: Date.now(),
            windows,
            extraUsage: normalizeClaudeExtraUsage(response.extra_usage),
          };
        } catch (error) {
          quota = { ...quota, status: 'unavailable', error: error.status ? 'HTTP ' + error.status : 'Account read unavailable', attemptAt: Date.now() };
        }
      })(),
      (async () => {
        try {
          const key = process.env.DEEPSEEK_API_KEY;
          if (!key) throw new Error('Key unavailable');
          const body = await jsonGet(ACCOUNT_ENDPOINTS.deepseekBalance, { Authorization: 'Bearer ' + key, Accept: 'application/json' });
          const number = (value) =>
            typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
              ? Number(value)
              : typeof value === 'number' && Number.isFinite(value)
                ? value
                : null;
          balance = {
            status: 'observed',
            at: Date.now(),
            available: body.is_available === true,
            accounts: (body.balance_infos || [])
              .filter((account) => ['USD', 'CNY'].includes(account.currency))
              .map((account) => ({
                currency: account.currency,
                total: number(account.total_balance),
                granted: number(account.granted_balance),
                toppedUp: number(account.topped_up_balance),
              })),
          };
        } catch (error) {
          balance = { ...balance, status: 'unavailable', error: error.status ? 'HTTP ' + error.status : 'Account read unavailable', attemptAt: Date.now() };
        }
      })(),
    ]);
    // Only normalized observations are cached; never credentials or raw bodies.
    const cache = path.join(runtime.stateRoot, 'account-observations.json');
    await fs.promises.mkdir(runtime.stateRoot, { recursive: true });
    let previous = {};
    try {
      if ((await fs.promises.stat(cache)).size > USAGE_STATE_MAX_BYTES) return;
      const parsed = JSON.parse(await fs.promises.readFile(cache, 'utf8'));
      if (!isRecord(parsed)) return;
      previous = parsed;
    } catch (error) {
      // Preserve an unreadable existing cache rather than discard its other keys.
      if (error.code !== 'ENOENT') return;
    }
    await fs.promises.writeFile(cache, JSON.stringify({ ...previous, lastAccountAttempt, quota, balance, agyQuota }));
  } catch {
    // In-memory observations remain usable when the private cache is unwritable.
  } finally {
    accountBusy = false;
    post(snapshot());
  }
}

function restoreAgyQuota(value) {
  if (!isRecord(value) || !['observed', 'unavailable', 'unknown'].includes(value.status) || !Number.isSafeInteger(value.at) || value.at <= 0 || !Array.isArray(value.groups) || value.groups.length > 30) return null;
  if (!value.groups.length) return value.status === 'observed' ? null : { status: value.status, at: value.at, groups: [] };
  try {
    const raw = { status: 'SUCCESS', command: { name: 'usage', data: { groups: value.groups.map(group => ({
      name: group.name, buckets: group.buckets.map(bucket => {
        if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.usedPercent) || Math.abs(bucket.usedPercent + bucket.remainingPercent - 100) > 1e-8 || !Number.isSafeInteger(bucket.resetsAt) || bucket.resetsAt <= 0) throw new Error('Invalid quota');
        return { id: bucket.id, name: bucket.name, window: bucket.window, remaining_fraction: bucket.remainingPercent / 100, reset_time: new Date(bucket.resetsAt).toISOString() };
      }),
    })) } } };
    const normalized = normalizeAgyQuota(raw, value.at);
    return normalized.status === 'observed' ? { ...normalized, status: value.status } : null;
  } catch { return null; }
}

async function startAccounts() {
  try {
    const file = path.join(runtime.stateRoot, 'account-observations.json');
    if ((await fs.promises.stat(file)).size > USAGE_STATE_MAX_BYTES) throw new Error('Cache too large');
    const cached = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    lastAccountAttempt = Number(cached.lastAccountAttempt) || 0;
    if (isRecord(cached.quota)) quota = cached.quota;
    if (isRecord(cached.balance)) balance = cached.balance;
    const restored = restoreAgyQuota(cached.agyQuota);
    if (restored) agyQuota = restored;
  } catch {}
  await accountChecks();
  post(snapshot());
}

/* ------------------------------------------------------------------ *
 * Worker bootstrap
 * ------------------------------------------------------------------ */

async function start() {
  await loadUsageState();
  await scan();
  void startAccounts().catch(() => {});
  const timer = setInterval(() => {
    scan();
    accountChecks();
  }, 5000);
  if (typeof timer.unref === 'function') timer.unref();
}

if (parentPort) {
  parentPort.on('message', (message) => {
    if (!isRecord(message)) return;
    if (message.type === 'refresh') {
      scan();
      accountChecks();
    } else if (message.type === 'quota') {
      const normalized = normalizeCodexEvent({
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: { type: 'token_count', rate_limits: message.value },
      });
      if (normalized.limit) upsertLimit(normalized.limit, Date.now(), 'Live OpenAI response headers');
    } else if (message.type === 'usage') {
      ingestUsage(message);
      post(snapshot());
    }
  });
  void start();
}

module.exports = {
  ingest,
  collectAgy,
  collectCodex,
  usageRecord,
  ingestUsage,
  collectDsh,
  accountChecks,
  snapshot,
  scan,
  loadUsageState,
  flushUsageState,
  normalizeAgyUsage,
  __test: {
    setPaths(next) {
      if (next && typeof next.home === 'string') runtime.home = next.home;
      if (next && typeof next.stateRoot === 'string') runtime.stateRoot = next.stateRoot;
      if (next && typeof next.dshTelemetry === 'string') runtime.dshTelemetry = next.dshTelemetry;
      if (next && typeof next.accountChecks === 'boolean') runtime.accountChecks = next.accountChecks;
      if (next && 'agyUsageProbe' in next) agyUsageProbe = typeof next.agyUsageProbe === 'function' ? next.agyUsageProbe : readAgyQuota;
      if (next && 'claudeUsageProbe' in next) {
        claudeUsageProbe = typeof next.claudeUsageProbe === 'function' ? next.claudeUsageProbe : null;
      }
      if (next && 'claudeExecutable' in next) {
        claudeExecutableOverride = typeof next.claudeExecutable === 'string' && next.claudeExecutable ? next.claudeExecutable : null;
      }
    },
    startAccounts,
    restoreAgyQuota,
    findClaudeExecutable,
    dshEventUsage,
    dshTelemetryPath,
    reset() {
      files.clear();
      claude.clear();
      codex.clear();
      limits.clear();
      deepseek.clear();
      agy.clear();
      agyQuota = { status: 'unknown', at: Date.now(), groups: [] };
      discoveryAt = 0;
      scanning = false;
      bytesRead = 0;
      backfillBytes = 0;
      skippedLines = 0;
      quotaCaptureMtime = 0;
      balance = { status: 'authorization_required', at: null };
      quota = { status: 'unavailable', source: 'No local quota record yet', at: null, windows: {}, extraUsage: null };
      usageState.loaded = 0;
      usageState.savedAt = null;
      lastAccountAttempt = 0;
      accountBusy = false;
      dshCarry = '';
      Object.assign(dsh, { status: 'waiting', readAt: 0, size: 0, scanned: 0, recorded: 0, skipped: 0, basisSkipped: 0, unknownCacheSkipped: 0, cacheWriteReported: 0, lastAt: null });
    },
    accountState() {
      return { lastAccountAttempt, accountBusy };
    },
    state() {
      return { files, claude, codex, limits, deepseek, agy, quota, balance, usageState: { ...usageState }, dsh: { ...dsh } };
    },
    aggregate,
  },
};
