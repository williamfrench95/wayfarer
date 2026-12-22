'use strict';

const crypto = require('node:crypto');
const { BridgeError, describeFailure, isClientCancellation, sendError } = require('./errors.cjs');
const { readJsonBody } = require('./request.cjs');

const MAX_ACTIVE = 16;

/**
 * State shared by every exchange on one server. `stats` is published as is by /health and the
 * dashboard; `pendingBodies` counts uploads that are not yet admitted, so a restart waits for them.
 */
function createProxyState(log) {
  return {
    log,
    stats: {
      requests: 0, active: 0, completed: 0, failed: 0, cancelled: 0,
      routes: { openai: 0, deepseek: 0, agent: 0, anthropic: 0 },
    },
    controllers: new Set(),
    closing: false,
    pendingBodies: 0,
    dashboard: null,
  };
}

/**
 * One request from arrival to settlement. It owns the deadline, cancellation and accounting, so
 * each route only decides what to serve. An exchange that was admitted settles exactly once.
 */
class Exchange {
  constructor(state, req, res, deadlineMs) {
    this.state = state;
    this.req = req;
    this.res = res;
    this.id = crypto.randomUUID();
    this.started = Date.now();
    this.provider = null;
    this.endpoint = undefined;
    this.admitted = false;
    this.upstreamFailed = false;
    this.controller = new AbortController();
    this.deadline = setTimeout(() => this.abort('deadline_timeout'), deadlineMs);
    // A response that closed because the upstream broke is a failure, not a cancellation.
    this.onDisconnect = () => { if (!res.writableFinished && !this.upstreamFailed) this.abort('client_cancelled'); };
    res.on('close', this.onDisconnect);
    req.on('aborted', this.onDisconnect);
  }

  get signal() { return this.controller.signal; }

  abort(reason) {
    if (!this.signal.aborted) this.controller.abort(reason);
  }

  log(event, fields) {
    this.state.log({ event, id: this.id, ...fields });
  }

  elapsed() {
    return Date.now() - this.started;
  }

  assertOpen() {
    if (this.state.closing) throw new BridgeError(503, 'shutting_down', 'The bridge is shutting down.');
  }

  assertCapacity() {
    this.assertOpen();
    if (this.state.stats.active >= MAX_ACTIVE) throw new BridgeError(429, 'bridge_busy', 'Bridge concurrency limit reached.');
  }

  async readBody(limit) {
    this.state.pendingBodies++;
    try { return await readJsonBody(this.req, limit); }
    finally { this.state.pendingBodies--; }
  }

  /** Start counting this exchange against a provider. */
  admit(provider, model, endpoint) {
    const { stats, controllers, dashboard } = this.state;
    this.provider = provider;
    this.admitted = true;
    stats.requests++;
    stats.active++;
    controllers.add(this.controller);
    dashboard.start(this.id, provider, model, endpoint, this.controller);
  }

  countRoute(provider) {
    const { routes } = this.state.stats;
    routes[provider] = (routes[provider] || 0) + 1;
  }

  /** Count an answer the client received in full, which may itself carry an error status. */
  settle(status, failureCode = null) {
    this.state.stats[failureCode ? 'failed' : 'completed']++;
    this.state.dashboard.finish(this.id, failureCode ? 'failed' : 'completed', failureCode, status);
  }

  /** Account for a thrown error and answer the client if it is still there. */
  fail(error) {
    const { stats, dashboard } = this.state;
    const { reason } = this.signal;
    if (isClientCancellation(error, reason)) {
      if (this.admitted) stats.cancelled++;
      dashboard.finish(this.id, 'cancelled', reason, null);
      this.log('cancelled', { provider: this.provider, endpoint: this.endpoint, code: reason, durationMs: this.elapsed() });
      return;
    }
    if (this.admitted) stats.failed++;
    const failure = describeFailure(error, reason);
    dashboard.finish(this.id, 'failed', reason || failure.code, failure.status);
    this.log('failed', { provider: this.provider, endpoint: this.endpoint, status: failure.status, code: failure.code,
      transportCode: typeof error.code === 'string' ? error.code : null, durationMs: this.elapsed() });
    sendError(this.res, failure);
  }

  release() {
    clearTimeout(this.deadline);
    this.res.off('close', this.onDisconnect);
    this.req.off('aborted', this.onDisconnect);
    this.state.controllers.delete(this.controller);
    if (this.admitted) this.state.stats.active--;
  }
}

module.exports = { Exchange, createProxyState };
