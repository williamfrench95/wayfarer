'use strict';
// node --test compaction.test.cjs
// The module under test is pure: no bridge, no network, no deployment.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const C = require('../src/bridge/compaction.cjs');

const COMPACT_HEADER = { 'x-codex-turn-metadata': JSON.stringify({ request_kind: 'compact', thread_id: 't1' }) };
const TURN_HEADER = { 'x-codex-turn-metadata': JSON.stringify({ request_kind: 'turn', thread_id: 't1' }) };
const SSE = 'text/event-stream';

const sse = events => events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
const compactionItem = { type: 'context_compaction', id: 'ci_1', encrypted_content: 'opaque-value' };
const plainItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'here is the summary' }] };

async function observe(text, settings = {}, chunkSize = 64) {
  const chunks = [];
  for (let index = 0; index < text.length; index += chunkSize) chunks.push(Buffer.from(text.slice(index, index + chunkSize)));
  const observer = C.createCompactionObserver(Object.assign({ contentType: SSE }, settings));
  const seen = [];
  await pipeline(Readable.from(chunks), observer.transform,
    new Writable({ write(chunk, _encoding, callback) { seen.push(chunk); callback(); } }));
  return Object.assign({ output: Buffer.concat(seen).toString('utf8') }, observer.finish());
}

// --- classification -------------------------------------------------------

test('classifies the v2 compaction request from turn metadata', () => {
  const result = C.classifyCompaction({ method: 'POST', path: '/v1/responses', headers: COMPACT_HEADER, body: { model: 'x' } });
  assert.equal(result.isCompaction, true);
  assert.equal(result.client, 'codex');
  assert.equal(result.protocol, 'responses_compaction_v2');
  assert.equal(result.signal, 'turn_metadata');
});

test('classifies the dedicated /responses/compact endpoint from the path alone', () => {
  const result = C.classifyCompaction({ method: 'POST', path: '/v1/responses/compact', headers: {}, body: {} });
  assert.equal(result.isCompaction, true);
  assert.equal(result.protocol, 'responses_compact');
  assert.equal(result.signal, 'path');
});

test('an ordinary turn is not a compaction request', () => {
  const result = C.classifyCompaction({ method: 'POST', path: '/v1/responses', headers: TURN_HEADER, body: {} });
  assert.equal(result.isCompaction, false);
  assert.equal(result.requestKind, 'turn');
});

test('malformed turn metadata never throws and never claims compaction', () => {
  for (const raw of ['', 'not json', '[]', 'null', '{"request_kind":42}']) {
    const result = C.classifyCompaction({ method: 'POST', path: '/v1/responses', headers: { 'x-codex-turn-metadata': raw }, body: {} });
    assert.equal(result.isCompaction, false);
  }
});

test('classifies the Claude client-side compaction request by its protocol marker', () => {
  const body = { messages: [{ role: 'user', content: [{ type: 'text', text: C.CLAUDE_COMPACTION_PROMPT_MARKER + '\nand summarize.' }] }] };
  const result = C.classifyCompaction({ method: 'POST', path: '/v1/messages', headers: {}, body });
  assert.equal(result.isCompaction, true);
  assert.equal(result.client, 'claude');
  assert.equal(result.protocol, 'client_side_summary');
});

test('an ordinary Claude turn is not a compaction request', () => {
  const body = { messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize the file for me' }] }] };
  assert.equal(C.classifyCompaction({ method: 'POST', path: '/v1/messages', headers: {}, body }).isCompaction, false);
});

test('GET is never a compaction request', () => {
  assert.equal(C.classifyCompaction({ method: 'GET', path: '/responses/compact' }).isCompaction, false);
});

// --- configuration gate ---------------------------------------------------

test('the default policy is pass-through and accepts no routing knob', () => {
  for (const policy of [undefined, null, {}, { nativeOverride: false }]) {
    assert.deepEqual(C.normalizePolicy(policy), { nativeOverride: false });
  }
});

test('a native override configuration is refused instead of implemented', () => {
  for (const policy of [
    { nativeOverride: true },
    { nativeOverride: true, nativeProvider: 'openai', nativeModel: 'gpt-5.6-sol' },
    { nativeOverride: true, continuationProven: true },
    { nativeProvider: 'openai', nativeModel: 'gpt-5.6-sol' },
    { compactionEffort: 'low' },
    { maxOutputTokens: 4096 },
    { shapeClaude: true }
  ]) {
    assert.throws(() => C.normalizePolicy(policy),
      error => error instanceof C.CompactionError && error.code === 'compaction_override_unsupported',
      JSON.stringify(policy));
  }
  assert.throws(() => C.normalizePolicy('nativeOverride'), { code: 'compaction_policy_invalid' });
});

// --- planning -------------------------------------------------------------

test('a compaction request keeps its provider and model; nothing is rerouted', () => {
  const classification = C.classifyCompaction({ method: 'POST', path: '/v1/responses', headers: COMPACT_HEADER, body: {} });
  for (const route of [{ provider: 'deepseek', model: 'deepseek-flash' }, { provider: 'openai', model: 'gpt-5.6-sol' }]) {
    const plan = C.planCompaction(classification, route);
    assert.equal(plan.action, 'passthrough');
    assert.equal(plan.provider, route.provider);
    assert.equal(plan.model, route.model);
  }
  assert.equal(C.planCompaction(classification, { provider: 'deepseek', model: 'deepseek-flash' }).nativeContract, false);
  assert.equal(C.planCompaction(classification, { provider: 'openai', model: 'gpt-5.6-sol' }).nativeContract, true);
});

test('a non-compaction request is never planned as compaction', () => {
  const classification = C.classifyCompaction({ method: 'POST', path: '/v1/responses', headers: TURN_HEADER, body: {} });
  const plan = C.planCompaction(classification, { provider: 'openai', model: 'gpt-6-astra' });
  assert.equal(plan.action, 'not_compaction');
  assert.equal(plan.nativeContract, false);
});

test('Claude compaction is described as pass-through with no output-item contract', () => {
  const classification = { isCompaction: true, client: 'claude', protocol: 'client_side_summary' };
  const plan = C.planCompaction(classification, { provider: 'openai', model: 'claude-opus-5' });
  assert.equal(plan.action, 'passthrough');
  assert.equal(plan.nativeContract, false);
  assert.equal(plan.observable, false, 'no Codex output-item failure is implied for a client-side summary');
});

// --- response observation -------------------------------------------------

test('every accepted compaction item type is recognised and nothing else is', () => {
  for (const type of C.COMPACTION_ITEM_TYPES) assert.equal(C.isCompactionItem({ type }), true, type);
  assert.equal(C.isCompactionItem({ type: 'message' }), false);
  assert.equal(C.isCompactionItem(null), false);
});

test('a conforming stream satisfies the Codex contract at any chunk size', async () => {
  const stream = sse([
    { type: 'response.created', response: { id: 'r1' } },
    { type: 'response.output_item.done', item: compactionItem },
    { type: 'response.completed', response: { id: 'r1' } }
  ]);
  for (const size of [1, 7, 64, 4096]) {
    const result = await observe(stream, {}, size);
    assert.equal(result.audit.compactionItems, 1, 'chunk size ' + size);
    assert.equal(result.audit.satisfiesCodexV2, true);
    assert.equal(result.diagnosis.ok, true);
    assert.equal(result.diagnosis.code, null);
    assert.equal(result.output, stream, 'the client bytes are untouched');
  }
});

test('reproduces the reported failure: a plain assistant message yields zero compaction items', async () => {
  const stream = sse([
    { type: 'response.created', response: { id: 'r2' } },
    { type: 'response.output_item.done', item: plainItem },
    { type: 'response.completed', response: { id: 'r2' } }
  ]);
  const result = await observe(stream, { plan: { provider: 'deepseek' } }, 33);
  assert.equal(result.audit.compactionItems, 0);
  assert.equal(result.audit.outputItems, 1);
  assert.equal(result.audit.satisfiesCodexV2, false);
  assert.equal(result.diagnosis.ok, false);
  assert.equal(result.diagnosis.code, 'compaction_output_missing');
  assert.match(result.diagnosis.message, /deepseek/);
});

test('two compaction items are ambiguous and a truncated stream is inconclusive', async () => {
  const ambiguous = sse([
    { type: 'response.output_item.done', item: { type: 'compaction_summary', id: 'a' } },
    { type: 'response.output_item.done', item: { type: 'context_compaction', id: 'b' } },
    { type: 'response.completed', response: {} }
  ]);
  assert.equal((await observe(ambiguous, { plan: { provider: 'openai' } }, 21)).diagnosis.code, 'compaction_output_ambiguous');

  const truncated = sse([
    { type: 'response.created', response: { id: 'r3' } },
    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant' } },
    { type: 'response.completed', response: { id: 'r3' } }
  ]).slice(0, -20);
  const incomplete = await observe(truncated, { plan: { provider: 'deepseek' } }, 9);
  assert.equal(incomplete.audit.completed, false);
  assert.equal(incomplete.audit.compactionItems, 0);
  assert.equal(incomplete.diagnosis.code, 'compaction_stream_incomplete');
});

test('one compaction item without response.completed is not a success', async () => {
  const stream = sse([
    { type: 'response.created', response: { id: 'r4' } },
    { type: 'response.output_item.done', item: compactionItem },
    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant' } }
  ]);
  const result = await observe(stream, { plan: { provider: 'openai' } }, 17);
  assert.equal(result.audit.compactionItems, 1);
  assert.equal(result.audit.completed, false);
  assert.equal(result.audit.satisfiesCodexV2, false);
  assert.equal(result.diagnosis.ok, false);
  assert.equal(result.diagnosis.code, 'compaction_stream_incomplete');
});

test('response.failed is never reported as a successful compaction', async () => {
  const stream = sse([
    { type: 'response.output_item.done', item: compactionItem },
    { type: 'response.failed', response: { id: 'r5', error: { code: 'server_error' } } }
  ]);
  const result = await observe(stream, { plan: { provider: 'openai' } }, 23);
  assert.equal(result.audit.compactionItems, 1);
  assert.equal(result.audit.failed, true);
  assert.equal(result.audit.satisfiesCodexV2, false);
  assert.equal(result.diagnosis.ok, false);
  assert.equal(result.diagnosis.code, 'compaction_response_failed');
});

test('an oversized frame bounds memory and is reported, never hidden', async () => {
  const oversized = 'data: {"type":"response.output_item.done","item":{"type":"message","text":"' + 'a'.repeat(4096) + '"}';
  const stream = oversized + '\n\n' + sse([
    { type: 'response.output_item.done', item: compactionItem },
    { type: 'response.completed', response: {} }
  ]);
  const result = await observe(stream, { maxBytes: 256, plan: { provider: 'openai' } }, 512);
  assert.equal(result.audit.truncated, true);
  assert.equal(result.audit.satisfiesCodexV2, false);
  assert.equal(result.diagnosis.ok, null);
  assert.equal(result.diagnosis.code, 'compaction_not_observed');
  assert.equal(result.output, stream, 'a dropped frame is dropped from the observation only, never from the response');
});

test('a compressed or non-events response is passed through and reported as unobservable', async () => {
  const body = sse([{ type: 'response.output_item.done', item: compactionItem }]);
  for (const settings of [{ contentEncoding: 'gzip' }, { contentType: 'application/json' }]) {
    const result = await observe(body, Object.assign({ plan: { provider: 'openai' } }, settings));
    assert.equal(result.audit.opaque, true);
    assert.equal(result.diagnosis.ok, null);
    assert.equal(result.diagnosis.code, 'compaction_not_observed');
    assert.equal(result.output, body);
  }
});

test('the finished report carries counts and codes only, never response content', async () => {
  const secret = 'summary text that must never be logged';
  const stream = sse([
    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: secret }] } },
    { type: 'response.completed', response: {} }
  ]);
  const result = await observe(stream, { plan: { provider: 'openai' } });
  const serialized = JSON.stringify(result.audit) + JSON.stringify(result.diagnosis);
  assert.doesNotMatch(serialized, /summary text/);
  assert.doesNotMatch(serialized, /opaque-value/);
  assert.deepEqual(Object.keys(result.audit).sort(),
    ['bytes', 'compactionItems', 'completed', 'failed', 'opaque', 'outputItems', 'satisfiesCodexV2', 'truncated']);
});

test('the observer never alters the bytes it inspects, even split mid-frame', async () => {
  const stream = sse([
    { type: 'response.output_item.done', item: compactionItem },
    { type: 'response.completed', response: {} }
  ]);
  const result = await observe(stream, { plan: { provider: 'openai' } }, 3);
  assert.equal(result.output, stream);
  assert.equal(result.audit.bytes, Buffer.byteLength(stream));
});
