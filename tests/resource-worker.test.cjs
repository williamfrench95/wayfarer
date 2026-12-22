'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const worker = require('../src/telemetry/resource-worker.cjs');
const state = worker.__test;

const AT = Date.now() - 60000;
const ISO = new Date(AT).toISOString();
const AT_SECONDS = Math.floor(AT / 1000);

function codexFile(id = 'session-a') {
  return { kind: 'codex', id, model: null };
}

function claudeFile(id = 'session-c') {
  return { kind: 'claude', id, model: null };
}

/** function_call_output.output[] -> block.text MCP envelope -> content[].text JSON. */
function wrapped(inner) {
  return {
    timestamp: ISO,
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: 'call-1',
      output: [{ type: 'text', text: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(inner) }] }) }],
    },
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'resource-worker-'));
}

test('worker: finds AGY usage nested in MCP-wrapped tool output', () => {
  state.reset();
  const agy = {
    conversation_id: 'agy-conv-1',
    status: 'SUCCESS',
    duration_seconds: 12.5,
    prompt: 'SECRET_PROMPT_TEXT',
    usage: { input_tokens: 63808, output_tokens: 3640, cache_read_tokens: 134296, total_tokens: 67448 },
  };

  worker.ingest(JSON.stringify(wrapped(agy)), codexFile());
  const snapshot = worker.snapshot();

  assert.equal(snapshot.agy.calls, 1);
  const row = snapshot.agy.recent[0];
  assert.equal(row.id, 'agy-conv-1');
  assert.equal(row.input, 63808);
  assert.equal(row.output, 3640);
  assert.equal(row.cached, 134296);
  assert.equal(row.total, 67448);
  assert.notEqual(row.total, row.input + row.cached + row.output);
  assert.ok(!JSON.stringify(snapshot).includes('SECRET_PROMPT_TEXT'));
});

test('worker: ingests camelCase Codex account snapshot with weekly window', () => {
  state.reset();
  const account = {
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        limitName: 'Codex',
        primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: AT_SECONDS },
        secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: AT_SECONDS + 3600 },
      },
    },
  };

  worker.ingest(JSON.stringify(wrapped(account)), codexFile());
  const limit = worker.snapshot().codex.limits.find((row) => row.id === 'codex');

  assert.ok(limit, 'main codex bucket ingested');
  assert.equal(limit.primary.usedPercent, 1);
  assert.equal(limit.primary.remainingPercent, 99);
  assert.equal(limit.primary.windowMinutes, 10080);
  assert.equal(limit.primary.resetsAt, AT_SECONDS * 1000);
  assert.equal(limit.secondary.usedPercent, 40);
  assert.equal(limit.secondary.remainingPercent, 60);
  assert.equal(limit.secondary.windowMinutes, 300);
});

test('worker: dedups repeated nested observations by identity', () => {
  state.reset();
  const agy = {
    conversation_id: 'agy-conv-dup',
    status: 'SUCCESS',
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  };
  const record = JSON.stringify(wrapped(agy));
  worker.ingest(record, codexFile());
  worker.ingest(record, codexFile());

  const tokenCount = JSON.stringify({
    timestamp: ISO,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, total_tokens: 105 } },
    },
  });
  worker.ingest(tokenCount, codexFile('session-dup'));
  worker.ingest(tokenCount, codexFile('session-dup'));

  const snapshot = worker.snapshot();
  assert.equal(snapshot.agy.calls, 1);
  assert.equal(snapshot.codex.sessions.filter((row) => row.id === 'session-dup').length, 1);
});

test('worker: codex session totals exclude the cached input subset', () => {
  state.reset();
  const record = JSON.stringify({
    timestamp: ISO,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 340 } },
    },
  });

  worker.ingest(record, codexFile('session-total'));
  const session = worker.snapshot().codex.sessions.find((row) => row.id === 'session-total');

  assert.equal(session.input, 1200);
  assert.equal(session.cached, 800);
  assert.equal(session.output, 340);
  assert.equal(session.total, 1540);
});

test('worker: normalizes Claude quota buckets and leaves unknown ones null', () => {
  state.reset();
  const record = JSON.stringify({
    timestamp: ISO,
    type: 'assistant',
    message: {
      id: 'msg-quota',
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
      rate_limits: {
        five_hour: { used_percentage: 10, resets_at: AT_SECONDS },
        seven_day: { utilization: 66, resets_at: AT_SECONDS + 86400 },
      },
    },
  });

  worker.ingest(record, claudeFile());
  const windows = worker.snapshot().claude.quota.windows;

  assert.deepEqual(windows.five_hour, { usedPercent: 10, remainingPercent: 90, resetsAt: AT_SECONDS * 1000 });
  assert.deepEqual(windows.seven_day, { usedPercent: 66, remainingPercent: 34, resetsAt: (AT_SECONDS + 86400) * 1000 });
  assert.equal(windows.seven_day_sonnet, null);
});

test('worker: keeps SDK model_scoped Fable data and credits metadata apart from windows', () => {
  state.reset();
  const record = JSON.stringify({
    timestamp: ISO,
    type: 'assistant',
    message: {
      id: 'msg-scoped',
      model: 'claude-fable-5-1',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
      rate_limits: {
        five_hour: { utilization: 10, resets_at: AT_SECONDS },
        seven_day: { utilization: 20, resets_at: AT_SECONDS + 86400 },
        model_scoped: [{ display_name: 'Fable', utilization: 55, resets_at: new Date(AT + 86400000).toISOString() }],
        extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1200, utilization: 24, currency: 'usd' },
      },
    },
  });

  worker.ingest(record, claudeFile());
  const q = worker.snapshot().claude.quota;

  assert.equal(q.windows.seven_day_fable.usedPercent, 55);
  assert.equal(q.windows.seven_day_fable.remainingPercent, 45);
  assert.equal(q.windows.seven_day_fable.label, 'Fable');
  // Credits eligibility travels beside the windows, normalized, and is never a quota window.
  assert.deepEqual(q.extraUsage, { isEnabled: true, utilization: 24, usedCredits: 1200, monthlyLimit: 5000, currency: 'USD' });
  assert.equal(q.windows.extra_usage, undefined);
  assert.ok(!JSON.stringify(q.windows).includes('is_enabled'));
});

test('worker: persists only normalized usage and reloads with id dedup', async () => {
  const root = tempDir();
  try {
    state.setPaths({ home: path.join(root, 'home'), stateRoot: root });
    state.reset();

    worker.usageRecord(
      'bridge:req-1',
      { model: 'deepseek-flash', usage: { input_tokens: 100, output_tokens: 50, input_tokens_details: { cached_tokens: 40 } } },
      AT,
      'Bridge',
    );
    worker.usageRecord(
      'bridge:req-1',
      { model: 'deepseek-flash', usage: { input_tokens: 200, output_tokens: 70, input_tokens_details: { cached_tokens: 50 } } },
      AT + 1000,
      'Bridge',
    );
    await worker.flushUsageState();

    const file = path.join(root, 'bridge-usage.json');
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.records.length, 1, 'deduped by id before write');
    assert.deepEqual(Object.keys(parsed.records[0]).sort(), ['at', 'cached', 'id', 'input', 'model', 'output', 'source', 'total', 'uncached'].sort());
    assert.equal(parsed.records[0].input, 200, 'newest observation wins');
    assert.equal(parsed.records[0].total, 270);
    assert.ok(!raw.includes('input_tokens_details'), 'raw usage shape is not persisted');

    // Duplicate and malformed rows must not double-count or corrupt on restart.
    parsed.records.push(
      { ...parsed.records[0], at: parsed.records[0].at - 5000, input: 50, cached: 40, uncached: 10, total: 90 },
      { id: 'bad', at: parsed.records[0].at, source: 'Bridge', model: 'deepseek-flash', input: -1, output: 1, cached: null, uncached: null, total: 0 },
    );
    fs.writeFileSync(file, JSON.stringify(parsed));

    state.reset();
    assert.equal(state.state().deepseek.size, 0);
    const loaded = await worker.loadUsageState();
    const restored = state.state().deepseek.get('bridge:req-1');

    assert.equal(loaded, 1);
    assert.equal(state.state().deepseek.size, 1);
    assert.equal(restored.input, 200);
    assert.equal(restored.cached, 50);
    assert.equal(restored.uncached, 150);
    assert.equal(restored.total, 270);
    assert.ok(restored.price);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: aggregate keeps cached and cacheWrite null when any row is unknown', () => {
  const known = { model: 'claude-sonnet-4-5', at: AT, input: 100, cached: 40, cacheWrite: 10, output: 5, total: 155 };
  const partial = { model: 'claude-sonnet-4-5', at: AT + 1000, input: 200, cached: null, output: 7, total: 207 };

  const [mixed] = state.aggregate([known, partial]);
  assert.equal(mixed.input, 300);
  assert.equal(mixed.output, 12);
  assert.equal(mixed.total, 362);
  assert.equal(mixed.cached, null, 'unknown cache read keeps the aggregate unknown');
  assert.equal(mixed.cacheWrite, null, 'absent cache write keeps the aggregate unknown');
  assert.equal(mixed.requests, 2);

  const [fullyKnown] = state.aggregate([known, { ...known, at: AT + 2000 }]);
  assert.equal(fullyKnown.cached, 80);
  assert.equal(fullyKnown.cacheWrite, 20);
  assert.equal(fullyKnown.total, 310);
});

test('worker: usageRecord ignores an older backfill for the same id', () => {
  state.reset();
  const newer = worker.usageRecord(
    'bridge:req-order',
    { model: 'deepseek-flash', usage: { input_tokens: 200, output_tokens: 70, input_tokens_details: { cached_tokens: 50 } } },
    AT + 1000,
    'Bridge',
  );
  const older = worker.usageRecord(
    'bridge:req-order',
    { model: 'deepseek-flash', usage: { input_tokens: 50, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } } },
    AT,
    'Bridge',
  );
  const stored = state.state().deepseek.get('bridge:req-order');

  assert.equal(state.state().deepseek.size, 1);
  assert.equal(older, newer, 'older observation returns the retained record');
  assert.equal(stored.input, 200);
  assert.equal(stored.cached, 50);
  assert.equal(stored.total, 270);
  assert.equal(stored.at, AT + 1000);
});

test('worker: a direct observation with an unknown cache read keeps its prompt total', () => {
  state.reset();
  // Direct API/bridge rows report `prompt_tokens` as the total the provider
  // charged for; only DSH reports an uncached-only remainder, so this stays a
  // valid total and is merely unpriced while the cached split is unknown.
  const record = worker.usageRecord(
    'bridge:req-nocache',
    { model: 'deepseek-flash', usage: { input_tokens: 100, output_tokens: 3 } },
    AT,
    'Bridge',
  );
  assert.equal(record.input, 100);
  assert.equal(record.total, 103);
  assert.equal(record.cached, null);
  assert.equal(record.uncached, null);
  assert.equal(record.price, null, 'unknown cache read stays unpriced');
  state.reset();
});

test('worker: never leaks prose into snapshot or persisted state', async () => {
  const root = tempDir();
  try {
    state.setPaths({ home: path.join(root, 'home'), stateRoot: root });
    state.reset();
    const agy = {
      conversation_id: 'agy-secret',
      status: 'SUCCESS',
      text: 'SECRET_PROMPT_TEXT',
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
    worker.ingest(JSON.stringify(wrapped(agy)), codexFile());
    worker.usageRecord(
      'bridge:req-secret',
      { model: 'deepseek-flash', usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } } },
      AT,
      'Bridge',
    );
    await worker.flushUsageState();

    assert.ok(!JSON.stringify(worker.snapshot()).includes('SECRET_PROMPT_TEXT'));
    assert.ok(!fs.readFileSync(path.join(root, 'bridge-usage.json'), 'utf8').includes('SECRET_PROMPT_TEXT'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: live appends progress while historical backlog remains', async () => {
  const root = tempDir();
  try {
    const home = path.join(root, 'home');
    const sessions = path.join(home, '.codex', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });

    const oldIso = new Date(Date.now() - 3600000).toISOString();
    const pad = 'x'.repeat(3800);
    const historicalLine =
      JSON.stringify({
        timestamp: oldIso,
        type: 'event_msg',
        pad,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      }) + '\n';
    const historicalPath = path.join(sessions, 'historical.jsonl');
    fs.writeFileSync(historicalPath, historicalLine.repeat(3200));
    const old = new Date(Date.now() - 600000);
    fs.utimesSync(historicalPath, old, old);

    const livePath = path.join(sessions, 'live.jsonl');
    const liveLine = (usage) =>
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage } } }) + '\n';
    fs.writeFileSync(livePath, liveLine({ input_tokens: 1, output_tokens: 1, total_tokens: 2 }));

    state.setPaths({ home, stateRoot: path.join(root, 'state') });
    state.reset();

    const first = await worker.scan();
    assert.equal(first.index.files, 2);
    assert.ok(first.index.backlogFiles >= 1, 'historical backfill still pending after the first scan');
    assert.equal(first.codex.sessions.find((row) => row.id === 'live').input, 1);

    fs.appendFileSync(livePath, liveLine({ input_tokens: 5, cached_input_tokens: 2, output_tokens: 3 }));
    const second = await worker.scan();
    const live = second.codex.sessions.find((row) => row.id === 'live');

    assert.equal(live.input, 5);
    assert.equal(live.cached, 2);
    assert.equal(live.output, 3);
    assert.equal(live.total, 8);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * DSH worker telemetry -> DeepSeek usage records
 * ------------------------------------------------------------------ */

const DSH_RUN = 'dshrun-0123456789abcdef0123456789abcdef';

function dshLine(overrides = {}) {
  return JSON.stringify({
    schema: 'dsh.telemetry/v1',
    event: 'provider_request',
    ts: ISO,
    run_id: DSH_RUN,
    provider: 'deepseek',
    model: 'deepseek-flash',
    request_id: 'log0.turn1.step1',
    usage_basis: 'incremental',
    status: 'ok',
    duration_ms: 1234,
    error_class: null,
    tokens: { input: 100, output: 5, cache_read: 20, cache_creation: null },
    ...overrides,
  });
}

/** Point the collector at a temp telemetry file and reset its reader state. */
function dshEnv(contents) {
  const root = tempDir();
  const file = path.join(root, 'dsh_telemetry.jsonl');
  if (contents !== undefined) fs.writeFileSync(file, contents);
  state.setPaths({ home: path.join(root, 'home'), stateRoot: root, dshTelemetry: file });
  state.reset();
  return { root, file };
}

test('dsh: disjoint tokens become total input with the cache subset broken out', () => {
  const event = state.dshEventUsage({
    schema: 'dsh.telemetry/v1',
    event: 'provider_request',
    ts: ISO,
    run_id: DSH_RUN,
    model: 'deepseek-flash',
    request_id: 'log0.turn1.step1',
    usage_basis: 'incremental',
    tokens: { input: 100, output: 5, cache_read: 20, cache_creation: null },
  });

  assert.ok(event);
  assert.equal(event.value.usage.prompt_tokens, 120, 'input already excludes the cached prefix, so total = input + cache_read');
  assert.equal(event.value.usage.prompt_cache_hit_tokens, 20);
  assert.equal(event.value.usage.completion_tokens, 5);

  state.reset();
  const record = worker.usageRecord(event.id, event.value, event.at, 'DSH');
  assert.equal(record.input, 120);
  assert.equal(record.cached, 20);
  assert.equal(record.uncached, 100, 'the priced uncached remainder is exactly dsh inputTokens');
  assert.equal(record.total, 125);
  assert.ok(record.price, 'a fully reported DSH request is priced');

  // A missing cache read leaves the prompt total unknowable: the uncached
  // remainder is not a total, so the line is skipped rather than normalized.
  const unknownCache = state.dshEventUsage({
    schema: 'dsh.telemetry/v1',
    event: 'provider_request',
    ts: ISO,
    run_id: DSH_RUN,
    model: 'deepseek-flash',
    request_id: 'log0.turn1.step2',
    usage_basis: 'incremental',
    tokens: { input: 100, output: 3, cache_read: null, cache_creation: null },
  });
  assert.equal(unknownCache.skip, 'unknown_cache');
  assert.equal(unknownCache.value, undefined, 'nothing is normalized, so no total is manufactured');
  state.reset();
});

test('dsh: an unknown cache read is skipped, never billed as an uncached total', async () => {
  const contents = dshLine({ request_id: 'log0.turn1.step2', tokens: { input: 100, output: 3, cache_read: null, cache_creation: null } }) + '\n';
  const { root } = dshEnv(contents);
  try {
    await worker.collectDsh();
    const snapshot = worker.snapshot();
    assert.equal(snapshot.dsh.providerRequests, 0, 'uncached input 100 is not a prompt total of 103');
    assert.equal(state.state().deepseek.size, 0, 'no record is invented for the unknown cache read');
    assert.equal(snapshot.dsh.unknownCacheSkipped, 1, 'the unknown cache read is counted instead of priced');
    assert.equal(snapshot.dsh.skippedLines, 1);
    assert.equal(snapshot.deepseek.estimatedUsd, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh: collectDsh dedups restatements and ignores run aggregates', async () => {
  const restated = dshLine({ tokens: { input: 200, output: 7, cache_read: 50, cache_creation: null } });
  const contents = [
    JSON.stringify({ schema: 'dsh.telemetry/v1', event: 'run_start', ts: ISO, run_id: DSH_RUN, model: 'deepseek-flash', request_id: null, tokens: { input: 999, output: 999, cache_read: 999, cache_creation: null } }),
    dshLine(),
    restated,
    dshLine({ request_id: 'log0.turn2.step1', ts: new Date(AT + 1000).toISOString(), tokens: { input: 10, output: 1, cache_read: 0, cache_creation: null } }),
    JSON.stringify({ schema: 'dsh.telemetry/v1', event: 'run_end', ts: ISO, run_id: DSH_RUN, model: 'deepseek-flash', request_id: null, tokens: { input: 210, output: 8, cache_read: 50, cache_creation: null } }),
    '',
  ].join('\n');
  const { root } = dshEnv(contents);
  try {
    await worker.collectDsh();
    const snapshot = worker.snapshot();
    const rows = state.state().deepseek;

    assert.equal(snapshot.dsh.providerRequests, 2, 'two distinct request ids; restatement replaced, aggregates ignored');
    assert.equal(rows.size, 2);
    const first = rows.get('dsh:' + DSH_RUN + ':log0.turn1.step1');
    assert.equal(first.input, 250, 'latest restatement of the same request wins');
    assert.equal(first.uncached, 200);
    assert.equal(first.output, 7);
    assert.equal(first.source, 'DSH');
    assert.equal(snapshot.deepseek.requests, 2, 'DSH rows count as DeepSeek requests');
    assert.ok(snapshot.deepseek.estimatedUsd > 0, 'DSH usage feeds the DeepSeek spend estimate');
    assert.equal(snapshot.dsh.scannedLines, 5);
    assert.equal(snapshot.dsh.skippedLines, 2, 'run_start and run_end are not provider requests');

    // Re-reading the same tail is idempotent: stable dedup, no double count.
    await worker.collectDsh();
    assert.equal(state.state().deepseek.size, 2);
    assert.equal(worker.snapshot().deepseek.requests, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh: a cumulative basis line is skipped, reported and never double-billed', async () => {
  const contents = [
    dshLine(),
    dshLine({ request_id: 'log0.turn2.step1', usage_basis: 'cumulative', tokens: { input: 300, output: 9, cache_read: 60, cache_creation: null } }),
    dshLine({ request_id: 'log0.turn3.step1', ts: new Date(AT + 1000).toISOString(), tokens: { input: 10, output: 1, cache_read: 0, cache_creation: null } }),
    '',
  ].join('\n');
  const { root } = dshEnv(contents);
  try {
    await worker.collectDsh();
    const snapshot = worker.snapshot();
    assert.equal(snapshot.dsh.providerRequests, 2, 'the run total is not billed as another request');
    assert.equal(state.state().deepseek.size, 2);
    assert.ok(!state.state().deepseek.has('dsh:' + DSH_RUN + ':log0.turn2.step1'), 'the cumulative line never becomes a record');
    assert.equal(snapshot.dsh.basisSkipped, 1, 'the unsupported basis is counted');
    assert.equal(snapshot.dsh.skippedLines, 1, 'and reported through the skip total');
    assert.equal(snapshot.dsh.scannedLines, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh: cache_creation is reported but never folded into the priced buckets', async () => {
  const contents = dshLine({ tokens: { input: 100, output: 5, cache_read: 20, cache_creation: 30 } }) + '\n';
  const { root } = dshEnv(contents);
  try {
    await worker.collectDsh();
    const row = state.state().deepseek.get('dsh:' + DSH_RUN + ':log0.turn1.step1');
    assert.equal(row.input, 120, 'cache write is not added to prompt tokens');
    assert.equal(row.cached, 20);
    assert.equal(row.uncached, 100);
    assert.equal(row.total, 125);
    assert.ok(row.price, 'the known cache hit + input price still prices');
    assert.equal(worker.snapshot().dsh.cacheWriteReported, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh: bounded tail tolerates malformed lines, missing ids and unknown tokens', async () => {
  const beyondWindow = dshLine({ request_id: 'log0.turn8.step1' });
  const huge = 'x'.repeat(1200000);
  const junk = '{not json'.padEnd(1024, 'x') + '\n';
  const contents = [
    beyondWindow,
    huge,
    'not json at all\n',
    junk,
    JSON.stringify({ schema: 'other/v1', event: 'provider_request', ts: ISO, run_id: DSH_RUN, request_id: 'log0.turn0.step0', model: 'deepseek-flash', tokens: { input: 5, output: 1 } }),
    dshLine({ request_id: null }),
    dshLine({ tokens: { input: null, output: 5, cache_read: 0, cache_creation: null } }),
    dshLine({ tokens: { input: 42, output: null, cache_read: 0, cache_creation: null } }),
    dshLine({ model: 'gpt-5.6-terra' }),
    dshLine({ ts: 'not-a-date' }),
    dshLine({ model: null }),
    dshLine({ request_id: 'log0.turn9.step9', ts: new Date(AT + 2000).toISOString(), tokens: { input: 7, output: 2, cache_read: 3, cache_creation: null } }),
    'SECRET_PROMPT_TEXT trailing junk\n',
    dshLine({ request_id: 'log0.turn10.step1' }),
    '{"schema":"dsh.telemetry/v1","event":"provider_request","ts":"' + new Date(AT + 3000).toISOString() + '","run_id":"' + DSH_RUN + '","model":"deepseek-flash","usage_basis":"incremental","request_id":"log0.turn11.step1","tokens":{"input":50,"output":4,"cache_read":5,"cache_creation":null}}',
    '',
  ].join('\n');
  const { root, file } = dshEnv(contents);
  try {
    const size = fs.statSync(file).size;
    assert.ok(size > 1048576, 'fixture exceeds the one-megabyte tail bound');
    await worker.collectDsh();
    const snapshot = worker.snapshot();
    assert.equal(snapshot.dsh.status, 'ok');
    assert.ok(snapshot.dsh.scannedLines > 0 && snapshot.dsh.skippedLines > 0);
    assert.equal(snapshot.dsh.providerRequests, 3, 'only well-formed, fully reported provider requests are recorded');
    assert.ok(!state.state().deepseek.has('dsh:' + DSH_RUN + ':log0.turn8.step1'), 'a line before the tail window is not re-billed');
    assert.ok(!JSON.stringify(snapshot).includes('SECRET_PROMPT_TEXT'));
    assert.ok(!JSON.stringify(snapshot).includes(root), 'the telemetry path never reaches the snapshot');

    // A partial trailing line is held back until its newline arrives.
    fs.appendFileSync(file, dshLine({ request_id: 'log0.turn12.step1', ts: new Date(AT + 4000).toISOString(), tokens: { input: 9, output: 1, cache_read: 1, cache_creation: null } }));
    await worker.collectDsh();
    assert.equal(worker.snapshot().dsh.providerRequests, 3, 'an incomplete line is not parsed');
    fs.appendFileSync(file, '\n');
    await worker.collectDsh();
    assert.equal(worker.snapshot().dsh.providerRequests, 4);
    assert.ok(state.state().deepseek.has('dsh:' + DSH_RUN + ':log0.turn12.step1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh: a missing telemetry file stays a non-error waiting state', async () => {
  const { root } = dshEnv();
  try {
    await worker.collectDsh();
    const snapshot = worker.snapshot();
    assert.equal(snapshot.dsh.status, 'waiting');
    assert.equal(snapshot.dsh.providerRequests, 0);
    assert.equal(state.state().deepseek.size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: account polling never runs more than once per five minutes', async () => {
  const root = tempDir();
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    state.setPaths({ home: path.join(root, 'home'), stateRoot: root, accountChecks: true });
    state.reset();

    await worker.accountChecks();
    const first = state.accountState().lastAccountAttempt;
    assert.ok(first > 0, 'the first check records its attempt time');

    await worker.accountChecks();
    assert.equal(state.accountState().lastAccountAttempt, first, 'a second check inside five minutes is a no-op');
  } finally {
    state.setPaths({ accountChecks: false });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * Claude plan quota: expired login uses the CLI usage control
 * ------------------------------------------------------------------ */

const { EventEmitter } = require('node:events');
const https = require('node:https');

/** Write a fake Claude credential file under `<home>/.claude`. */
function claudeCredentials(home, oauth) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth }));
}

/** A 401 https.get stand-in that records the URL and delivers the status to jsonGet. */
function stub401(requests) {
  const original = https.get;
  https.get = (url, options, callback) => {
    requests.push(url);
    const request = new EventEmitter();
    request.destroy = () => {};
    const response = new EventEmitter();
    response.statusCode = 401;
    response.resume = () => {};
    setImmediate(() => callback(response));
    return request;
  };
  return original;
}

test('worker: an expired Claude token uses the CLI probe instead of the 401 endpoint', async () => {
  const root = tempDir();
  const home = path.join(root, 'home');
  claudeCredentials(home, { accessToken: 'expired-token-secret', expiresAt: AT - 3600000 });
  const requests = [];
  const original = stub401(requests);
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const probes = [];
  try {
    state.setPaths({
      home, stateRoot: root, accountChecks: true, claudeExecutable: 'C:\\claude.exe',
      claudeUsageProbe: async (options) => {
        probes.push(options);
        return {
          ok: true,
          rateLimitsAvailable: true,
          rateLimits: {
            five_hour: { utilization: 12, resets_at: new Date(AT + 3600000).toISOString() },
            model_scoped: [{ display_name: 'Fable', utilization: 55, resets_at: new Date(AT + 86400000).toISOString() }],
            extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1200, utilization: 24, currency: 'usd' },
          },
        };
      },
    });
    state.reset();

    await worker.accountChecks();
    const snapshot = worker.snapshot();

    assert.equal(probes.length, 1, 'exactly one CLI probe');
    assert.equal(probes[0].executable, 'C:\\claude.exe', 'the explicit executable is supplied to the helper');
    assert.equal(requests.length, 0, 'the direct usage endpoint is never contacted');
    assert.equal(snapshot.claude.quota.status, 'observed');
    assert.match(snapshot.claude.quota.source, /CLI usage control/);
    assert.deepEqual(snapshot.claude.quota.windows.five_hour,
      { usedPercent: 12, remainingPercent: 88, resetsAt: new Date(AT + 3600000).getTime() });
    assert.equal(snapshot.claude.quota.windows.seven_day_fable.usedPercent, 55);
    assert.equal(snapshot.claude.quota.windows.seven_day_fable.label, 'Fable');
    assert.deepEqual(snapshot.claude.quota.extraUsage,
      { isEnabled: true, utilization: 24, usedCredits: 1200, monthlyLimit: 5000, currency: 'USD' });
    assert.ok(!JSON.stringify(snapshot).includes('expired-token-secret'), 'no credential reaches the snapshot');

    const first = state.accountState().lastAccountAttempt;
    await worker.accountChecks();
    assert.equal(state.accountState().lastAccountAttempt, first, 'no second attempt inside the five-minute slot');
    assert.equal(probes.length, 1, 'and no second probe');
  } finally {
    https.get = original;
    state.setPaths({ accountChecks: false, claudeUsageProbe: null, claudeExecutable: null });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: an expired token with a failed probe stays code-only and makes no second attempt', async () => {
  const root = tempDir();
  const home = path.join(root, 'home');
  claudeCredentials(home, { accessToken: 'expired-token-secret', expiresAt: AT - 1000 });
  const requests = [];
  const original = stub401(requests);
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const probes = [];
  try {
    state.setPaths({
      home, stateRoot: root, accountChecks: true, claudeExecutable: 'C:\\claude.exe',
      // A failed probe may carry raw provider prose; the collector must keep only the code.
      claudeUsageProbe: async () => {
        probes.push(1);
        return { ok: false, code: 'timeout', message: 'C:\\Users\\secret\\claude.exe said: bearer abc' };
      },
    });
    state.reset();

    await worker.accountChecks();
    const snapshot = worker.snapshot();

    assert.equal(snapshot.claude.quota.status, 'unavailable');
    assert.equal(snapshot.claude.quota.error, 'Claude login expired; CLI usage probe timeout');
    assert.equal(requests.length, 0, 'a failed probe is never followed by a 401/429 attempt');
    assert.ok(!JSON.stringify(snapshot).includes('secret'), 'raw helper prose never reaches the snapshot');
    assert.ok(!JSON.stringify(snapshot).includes('bearer'));

    const first = state.accountState().lastAccountAttempt;
    await worker.accountChecks();
    assert.equal(state.accountState().lastAccountAttempt, first);
    assert.equal(probes.length, 1, 'no immediate fallback and no retry inside the slot');
  } finally {
    https.get = original;
    state.setPaths({ accountChecks: false, claudeUsageProbe: null, claudeExecutable: null });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: a probe response with no usable window stays unavailable, never a fabricated zero', async () => {
  const root = tempDir();
  const home = path.join(root, 'home');
  claudeCredentials(home, { accessToken: 'expired-token-secret', expiresAt: AT - 1000 });
  const requests = [];
  const original = stub401(requests);
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    state.setPaths({
      home, stateRoot: root, accountChecks: true, claudeExecutable: 'C:\\claude.exe',
      claudeUsageProbe: async () => ({ ok: true, rateLimitsAvailable: true, rateLimits: { subscription_type: 'max' } }),
    });
    state.reset();

    await worker.accountChecks();
    const quota = worker.snapshot().claude.quota;
    assert.equal(quota.status, 'unavailable');
    assert.equal(quota.error, 'Claude login expired; CLI usage probe returned no windows');
    assert.equal(requests.length, 0, 'the direct endpoint is still never contacted');
    assert.deepEqual(quota.windows, {}, 'no window is invented');
  } finally {
    https.get = original;
    state.setPaths({ accountChecks: false, claudeUsageProbe: null, claudeExecutable: null });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: a live token keeps the direct reader and never falls back to the probe after a 401', async () => {
  const root = tempDir();
  const home = path.join(root, 'home');
  claudeCredentials(home, { accessToken: 'live-token-secret', expiresAt: AT + 3600000 });
  const requests = [];
  const original = stub401(requests);
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const probes = [];
  try {
    state.setPaths({
      home, stateRoot: root, accountChecks: true, claudeExecutable: 'C:\\claude.exe',
      claudeUsageProbe: async () => { probes.push(1); return { ok: true, rateLimitsAvailable: true, rateLimits: {} }; },
    });
    state.reset();

    await worker.accountChecks();
    const snapshot = worker.snapshot();

    assert.equal(requests.length, 1, 'a live token still uses the direct endpoint');
    assert.equal(requests[0], 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(probes.length, 0, 'no probe is issued for a live token');
    assert.equal(snapshot.claude.quota.status, 'unavailable');
    assert.equal(snapshot.claude.quota.error, 'HTTP 401');
    assert.ok(!JSON.stringify(snapshot).includes('live-token-secret'));
  } finally {
    https.get = original;
    state.setPaths({ accountChecks: false, claudeUsageProbe: null, claudeExecutable: null });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker: resolves the Claude CLI from PATH, then the home-relative install', () => {
  const root = tempDir();
  const savedPath = process.env.PATH;
  try {
    fs.mkdirSync(path.join(root, '.local', 'bin'), { recursive: true });
    const installed = path.join(root, '.local', 'bin', 'claude.exe');
    fs.writeFileSync(installed, '');
    state.setPaths({ home: root, claudeExecutable: null });
    process.env.PATH = '';
    assert.equal(state.findClaudeExecutable(), installed, 'falls back to ~/.local/bin/claude.exe');
  } finally {
    process.env.PATH = savedPath;
    state.setPaths({ home: '', claudeExecutable: null });
    fs.rmSync(root, { recursive: true, force: true });
  }
});


/* AGY plan observations and provider-specific reported usage. */
const { normalizeAgyQuota } = require('../src/telemetry/resource-agy.cjs');
function agyObservation(remaining = 0, at = AT) {
  return normalizeAgyQuota({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: remaining, reset_time: new Date(AT + 3600000).toISOString() },
  ] }] } } }, at);
}

test('agy: live provider usage is deduplicated, preserves actual counters, and never charged to DS', async () => {
  const root = tempDir();
  try {
    state.setPaths({ stateRoot: root, accountChecks: false });
    state.reset();
    const message = { provider: 'agy', id: 'agy-live-1', at: AT, value: { model: 'gemini-3.8-flash', usage: {
      input_tokens: 10, output_tokens: 3, cache_read_tokens: 20, total_tokens: 15, thinking_tokens: 2,
    } } };
    worker.ingestUsage(message);
    worker.ingestUsage(message);
    worker.ingestUsage({ ...message, at: AT - 1000, value: { ...message.value, usage: { input_tokens: 1 } } });
    let snapshot = worker.snapshot();
    assert.equal(snapshot.agy.calls, 1);
    assert.deepEqual(snapshot.agy.recent[0], { id: message.id, model: message.value.model, at: AT, input: 10, output: 3, cached: 20, total: 15, thinking: 2 });
    assert.equal(snapshot.deepseek.requests, 0);
    assert.equal(snapshot.deepseek.estimatedUsd, 0);
    // Explicit provider takes precedence even over a DS-looking model name.
    worker.ingestUsage({ ...message, id: 'agy-other', value: { model: 'deepseek-flash', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
    assert.equal(worker.snapshot().deepseek.requests, 0);
    // Existing untagged bridge behavior is retained.
    worker.ingestUsage({ id: 'ds-live', at: AT, value: { model: 'deepseek-flash', usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 0 } } });
    assert.equal(worker.snapshot().deepseek.requests, 1);
    await worker.flushUsageState();
    const stored = JSON.parse(fs.readFileSync(path.join(root, 'bridge-usage.json'), 'utf8'));
    assert.equal(stored.records.length, 1);
    assert.equal(stored.agyRecords.length, 2);
    state.reset();
    await worker.loadUsageState();
    worker.ingestUsage(message);
    snapshot = worker.snapshot();
    assert.equal(snapshot.agy.calls, 2, 'restart and repeated notification preserve identities');
    assert.equal(snapshot.deepseek.requests, 1);
    assert.equal(snapshot.agy.recent.find(row => row.id === message.id).total, 15);
    await worker.flushUsageState();
  } finally { state.setPaths({ stateRoot: '' }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('agy: unknown counters remain unknown; real zero is recorded and malformed counters refused', () => {
  state.reset();
  worker.ingestUsage({ provider: 'agy', id: 'partial', at: AT, value: { model: 'gemini', usage: { input_tokens: 5 } } });
  const partial = worker.snapshot().agy;
  assert.equal(partial.recent[0].output, null);
  assert.equal(partial.recent[0].total, null);
  assert.equal(partial.models[0].total, null);
  worker.ingestUsage({ provider: 'agy', id: 'zero', at: AT, value: { model: 'gemini', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
  worker.ingestUsage({ provider: 'agy', id: 'bad', at: AT, value: { model: 'gemini', usage: { input_tokens: '5', output_tokens: 0 } } });
  worker.ingestUsage({ provider: 'agy', id: 'control', at: AT, value: { command: { name: 'usage' }, usage: { input_tokens: 0, output_tokens: 0 } } });
  assert.equal(worker.snapshot().agy.calls, 2);
  assert.equal(worker.snapshot().agy.recent.find(row => row.id === 'zero').total, 0);
});

test('agy: current exec/MCP wrappers are bounded and provider output text is never mined', () => {
  state.reset();
  const inner = { status: 'SUCCESS', conversation_id: 'nested-current', model: 'gemini-3.8-flash', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } };
  const envelope = { content: [{ type: 'text', text: JSON.stringify({ stdout: JSON.stringify(inner) }) }], structuredContent: inner };
  worker.ingest(JSON.stringify(wrapped(envelope)), codexFile());
  assert.equal(worker.snapshot().agy.calls, 1);
  assert.equal(worker.snapshot().agy.recent[0].model, inner.model);
  worker.collectAgy({ ...inner, conversation_id: 'no-usage', usage: null, output: JSON.stringify({ ...inner, conversation_id: 'fake-inference' }) }, AT);
  worker.collectAgy({ prompt: inner, response: inner, arbitrary: inner }, AT);
  worker.collectAgy({ stdout: 'Here is the usage: ' + JSON.stringify({ ...inner, conversation_id: 'prose' }) }, AT);
  worker.collectAgy({ stdout: ' '.repeat(2097153) + JSON.stringify(inner) }, AT);
  let deep = { ...inner, conversation_id: 'too-deep' };
  for (let i = 0; i < 20; i++) deep = { structuredContent: deep };
  worker.collectAgy(deep, AT);
  const cyclic = {}; cyclic.output = cyclic;
  worker.collectAgy(cyclic, AT);
  assert.equal(worker.snapshot().agy.calls, 1);
});

test('agy: polling is opt-in, once per five minutes, nonblocking, and cache retains other keys', async () => {
  const root = tempDir();
  const savedKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  let release;
  let calls = 0;
  try {
    const cache = path.join(root, 'account-observations.json');
    fs.writeFileSync(cache, JSON.stringify({ unrelated: { enabled: true } }));
    state.setPaths({ home: path.join(root, 'home'), stateRoot: root, dshTelemetry: path.join(root, 'missing.jsonl'), accountChecks: false,
      agyUsageProbe: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
    state.reset();
    assert.equal(worker.snapshot().agy.quota.status, 'unknown');
    await worker.accountChecks();
    assert.equal(calls, 0);
    state.setPaths({ accountChecks: true });
    const pending = worker.accountChecks();
    assert.equal(calls, 1);
    assert.equal(state.accountState().accountBusy, true);
    const scanned = await worker.scan();
    assert.equal(scanned.agy.quota.status, 'unknown', 'scan completes while the quota child remains pending');
    await worker.accountChecks();
    assert.equal(calls, 1);
    release(agyObservation(0));
    await pending;
    const quota = worker.snapshot().agy.quota;
    assert.equal(quota.status, 'observed');
    assert.equal(quota.groups[0].buckets[0].remainingPercent, 0);
    assert.equal(worker.snapshot().agy.calls, 0, 'quota observation creates no token usage');
    await worker.accountChecks();
    assert.equal(calls, 1);
    const cached = JSON.parse(fs.readFileSync(cache, 'utf8'));
    assert.deepEqual(cached.unrelated, { enabled: true });
    assert.deepEqual(cached.agyQuota, quota);
    assert.ok(cached.quota && cached.balance, 'existing account fields remain');
    state.reset();
    await state.startAccounts();
    assert.equal(calls, 1, 'persisted attempt enforces polling floor across restarts');
    assert.deepEqual(worker.snapshot().agy.quota, quota);
    // A subsequent missing or failed read retains both the old values and timestamp.
    for (const result of ['unknown', 'unavailable', 'throw']) {
      const prior = JSON.parse(fs.readFileSync(cache, 'utf8'));
      fs.writeFileSync(cache, JSON.stringify({ ...prior, lastAccountAttempt: 0 }));
      state.reset();
      state.setPaths({ agyUsageProbe: async () => {
        if (result === 'throw') throw Error('SECRET');
        return { status: result, at: Date.now(), groups: [] };
      } });
      await state.startAccounts();
      const failed = worker.snapshot().agy.quota;
      assert.equal(failed.status, result === 'throw' ? 'unavailable' : result);
      assert.deepEqual(failed.groups, quota.groups);
      assert.equal(failed.at, quota.at, 'failure must not freshen stale observations');
    }
  } finally {
    state.setPaths({ accountChecks: false, stateRoot: '', agyUsageProbe: null });
    if (savedKey !== undefined) process.env.DEEPSEEK_API_KEY = savedKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agy: cached quota is validated before restoration', () => {
  assert.equal(state.restoreAgyQuota({ ...agyObservation(), at: '123' }), null);
  const bad = agyObservation(); bad.groups[0].buckets[0].remainingPercent = '0';
  assert.equal(state.restoreAgyQuota(bad), null);
  assert.equal(state.restoreAgyQuota({ status: 'observed', at: AT, groups: [] }), null);
});


test('agy: invalid persisted rows and missing live identity cannot corrupt usage', async () => {
  const root = tempDir();
  try {
    state.setPaths({ stateRoot: root });
    state.reset();
    const file = path.join(root, 'bridge-usage.json');
    for (const contents of ['null', JSON.stringify({ records: [], agyRecords: [null, {}, 'invalid', { id: 'bad', at: AT, input: '12' }] })]) {
      fs.writeFileSync(file, contents);
      await worker.loadUsageState();
      assert.equal(worker.snapshot().agy.calls, 0);
    }
    worker.ingestUsage({ provider: 'agy', at: AT, value: { conversation_id: 'not-the-event-id', usage: { input_tokens: 3 } } });
    assert.equal(worker.snapshot().agy.calls, 0);
    worker.ingestUsage({ provider: 'agy', id: 'shared-id', at: AT, value: { model: 'gemini-3.8-flash', usage: { input_tokens: 3 } } });
    worker.collectAgy({ status: 'SUCCESS', conversation_id: 'shared-id', usage: { input_tokens: 3 } }, AT);
    assert.equal(worker.snapshot().agy.calls, 1);
    assert.equal(worker.snapshot().agy.recent[0].model, 'gemini-3.8-flash');
    await worker.flushUsageState();
  } finally { state.setPaths({ stateRoot: '' }); fs.rmSync(root, { recursive: true, force: true }); }
});


test('usage flush waits for an in-flight save and includes counters arriving during that save', async () => {
  await worker.flushUsageState();
  const root = tempDir();
  const originalRename = fs.promises.rename;
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  try {
    state.setPaths({ stateRoot: root, accountChecks: false });
    state.reset();
    fs.promises.rename = async (...args) => {
      if (++calls === 1) { entered(); await gate; }
      return originalRename(...args);
    };
    const message = id => ({ provider: 'agy', id, at: Date.now(), value: {
      model: 'gemini-3.8-flash', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    } });
    worker.ingestUsage(message('flush-first'));
    const first = worker.flushUsageState();
    await started;
    worker.ingestUsage(message('flush-second'));
    const second = worker.flushUsageState();
    assert.equal(second, first, 'concurrent flush callers share the actual write completion');
    let settled = false;
    second.then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'flush does not report completion while rename is held');
    release();
    assert.equal(await second, true);
    assert.equal(await first, true);
    const stored = JSON.parse(fs.readFileSync(path.join(root, 'bridge-usage.json'), 'utf8'));
    assert.deepEqual(stored.agyRecords.map(row => row.id).sort(), ['flush-first', 'flush-second']);
  } finally {
    release();
    await worker.flushUsageState();
    fs.promises.rename = originalRename;
    state.setPaths({ stateRoot: '' });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
