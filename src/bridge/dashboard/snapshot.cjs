'use strict';

const { VERSION } = require('../version.cjs');

const SAMPLE_INTERVAL_MS = 2000;
const SAMPLE_LIMIT = 120;
// A request this quiet is shown as stalled and may be reset from the console.
const STALL_MS = 5 * 60 * 1000;

const isStalled = row => Date.now() - row.lastByte >= STALL_MS;
const isRate = value => Number.isFinite(value) && value >= 0;

/** Price each provider's tokens at the configured USD rates per million, or null without a rate. */
function estimateCosts(usageByProvider, rates) {
  return Object.entries(usageByProvider).map(([provider, usage]) => {
    const rate = rates[provider];
    const priced = !!rate && isRate(rate.input) && isRate(rate.output);
    return { provider, ...usage,
      estimatedUsd: priced ? (usage.input * rate.input + usage.output * rate.output) / 1e6 : null };
  });
}

/** Compose what `/dashboard/api/snapshot` publishes, and sample the traffic history it charts. */
function createSnapshot({ stats, ledger, worktrees, resources, chat, options, busy, sockets }) {
  const born = Date.now();
  const history = [];
  const { totals } = ledger;
  const sampler = setInterval(() => {
    history.push({ at: Date.now(), requests: stats.requests, input: totals.input, output: totals.output, active: stats.active });
    if (history.length > SAMPLE_LIMIT) history.shift();
  }, SAMPLE_INTERVAL_MS);
  sampler.unref();

  function read() {
    const chatBusy = !!chat?.isBusy();
    return {
      at: Date.now(), since: born, version: VERSION, stats, totals,
      costs: estimateCosts(ledger.usageByProvider, options.rates || {}), history,
      socketCount: sockets.size, pendingRequests: busy() + (chatBusy ? 1 : 0),
      chatBusy, dispatchPolicy: chat?.policySnapshot?.() || null,
      active: [...ledger.active.values()].map(({ controller, ...row }) => ({ ...row, stalled: isStalled(row) })),
      recent: ledger.recent, events: ledger.events,
      ...worktrees.snapshot(),
      resources: resources.current(), restartSupported: options.restartSupported === true,
      coverage: 'Bridge requests only. Local Claude, Codex and AGY records are scanned separately; index coverage and timestamps are shown.',
    };
  }
  return { read, stop: () => clearInterval(sampler) };
}

module.exports = { createSnapshot, isStalled };
