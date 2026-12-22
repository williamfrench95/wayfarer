'use strict';

const { cleanLabel } = require('./label.cjs');
const { createUsageTap } = require('./usage-tap.cjs');

const RECENT_LIMIT = 80;
const EVENT_LIMIT = 100;

const countOrNull = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * The dashboard's bounded, in-memory view of proxied requests: which are running, how the last ones
 * ended and what they cost in tokens. It never holds a body, a header or a credential.
 */
function createRequestLedger({ maxEventBytes, onUsage }) {
  const active = new Map();
  const recent = [];
  const events = [];
  const totals = { input: 0, output: 0, metered: 0, bytes: 0 };
  const usageByProvider = {};

  function addEvent(event) {
    events.unshift({ at: Date.now(), ...event });
    events.length = Math.min(events.length, EVENT_LIMIT);
  }

  function start(id, provider, model, endpoint, controller) {
    const now = Date.now();
    active.set(id, { id, provider, model: cleanLabel(model), endpoint, started: now, lastByte: now,
      bytes: 0, input: 0, output: 0, metered: false, controller });
  }

  function tap(id, contentType, contentEncoding) {
    return createUsageTap({
      contentType, contentEncoding, maxEventBytes,
      onBytes(count) {
        totals.bytes += count;
        const row = active.get(id);
        if (row) { row.lastByte = Date.now(); row.bytes += count; }
      },
      onUsage({ input, output, cached, model, responseId }) {
        const row = active.get(id);
        if (row) Object.assign(row, { input, output, cached, metered: true, usageModel: model || row.model, responseId: responseId || id });
      },
    });
  }

  function countTokens(row) {
    totals.input += row.input;
    totals.output += row.output;
    totals.metered++;
    const provider = usageByProvider[row.provider] ||= { input: 0, output: 0 };
    provider.input += row.input;
    provider.output += row.output;
    // The other providers' usage is read from their own local records.
    if (row.provider !== 'deepseek') return;
    onUsage({ id: row.responseId, at: row.started, value: { model: row.usageModel, usage: {
      input_tokens: row.input, output_tokens: row.output, input_tokens_details: { cached_tokens: row.cached } } } });
  }

  /** Settle a request. One that was never started here, or already settled, is ignored. */
  function finish(id, outcome, code, status) {
    const row = active.get(id);
    if (!row) return;
    active.delete(id);
    if (row.metered) countTokens(row);
    const { controller, ...published } = row;
    recent.unshift({ ...published, outcome, code, status, durationMs: Date.now() - row.started });
    recent.length = Math.min(recent.length, RECENT_LIMIT);
    addEvent({ id, provider: row.provider, event: outcome, code, status, endpoint: row.endpoint });
  }

  /** Record a compaction diagnosis. Only bounded labels, flags and counts can enter the snapshot. */
  function compaction(id, report) {
    if (!report || typeof report !== 'object') return;
    addEvent({
      id, event: 'compaction', provider: cleanLabel(report.provider),
      code: cleanLabel(report.code), protocol: cleanLabel(report.protocol),
      ok: typeof report.ok === 'boolean' ? report.ok : null,
      compactionItems: countOrNull(report.compactionItems), outputItems: countOrNull(report.outputItems),
      opaque: report.opaque === true, truncated: report.truncated === true,
    });
  }

  return { active, recent, events, totals, usageByProvider, start, tap, finish, compaction };
}

module.exports = { createRequestLedger };
