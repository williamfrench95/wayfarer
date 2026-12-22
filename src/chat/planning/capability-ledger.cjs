'use strict';

const crypto = require('node:crypto');
const { MODE, planningModeOf } = require('../../shared/planning-tools.cjs');
const { ChatError } = require('../core/errors.cjs');
const {
  PLANNING_CONCURRENCY, PLANNING_SERVICE_MAX, PLANNING_TOKEN_BYTES, REVIEW_MAX_DELEGATIONS,
} = require('../core/limits.cjs');

class CapabilityLedger {
  capabilities = new Map();
  budgets = new Map();

  constructor({ nativeProfile, nativeBudget, sessions }) {
    this.nativeProfile = nativeProfile;
    this.nativeBudget = nativeBudget;
    this.sessions = sessions;
  }

  budgetFor(turnId) {
    let budget = this.budgets.get(turnId);
    if (!budget) { budget = { turnId, used: 0, serviceUsed: 0, active: 0, observedCostUsd: 0, reservedUsd: 0, pauseReason: null }; this.budgets.set(turnId, budget); }
    return budget;
  }

  issue(session, turn, provider, url, signal, onDelegated, extra) {
    const token = crypto.randomBytes(PLANNING_TOKEN_BYTES).toString('base64url');
    // The live capability's own mode is the parent's decision, never the adapter's or the shim's:
    // only a top-level Build turn that owns the mutation helper is minted as `build`.
    const options = extra && typeof extra === 'object' ? extra : {};
    // The mode is the parent's own trusted computation (`planningScopeFor`), never a model-supplied
    // value: `review` is accepted only because the caller already established top-level Claude
    // review eligibility, and anything else falls back to the read-only Plan scope.
    const capabilityMode = planningModeOf(options.mode);
    const capController = new AbortController();
    const cap = { token, url, session, turnId: turn.id, provider, signal: capController.signal, parentSignal: signal,
      execution: turn.execution || null,
      abort: () => capController.abort(), onDelegated,
      mode: capabilityMode, reviewRole: options.reviewRole === true,
      native: this.nativeProfile && !session.relation && options.reviewRole !== true && capabilityMode !== MODE.review,
      reviewBudget: capabilityMode === MODE.review ? { used: 0 } : null,
      budget: this.budgetFor(turn.id), closed: false, revoked: false, onParentAbort: null };
    if (signal) {
      cap.onParentAbort = () => this.revoke(cap);
      if (signal.aborted) cap.onParentAbort();
      else signal.addEventListener('abort', cap.onParentAbort, { once: true });
    }
    if (cap.revoked) return null;
    this.capabilities.set(token, cap);
    return cap;
  }

  revoke(cap) {
    if (!cap || cap.revoked) return;
    cap.revoked = true;
    cap.closed = true;
    this.capabilities.delete(cap.token);
    if (cap.parentSignal && cap.onParentAbort) cap.parentSignal.removeEventListener('abort', cap.onParentAbort);
    cap.abort?.();
    cap.onParentAbort = null;
  }

  /**
   * Mint the subordinate, review-scope capability a persisted Claude reviewer child may use for its
   * two read-only helpers. It is issued in exactly one place — while a parent-owned claude_review is
   * running — and it deliberately shares the ROOT turn's delegation budget and concurrency ceiling,
   * so a reviewer can never open an unbounded helper budget of its own. Its signal is relayed from
   * the parent turn's abort and is also aborted when the review settles, so a parent cancel or a
   * review timeout kills the helper calls too. The URL is the parent's own route; the mode is fixed
   * here and is never taken from a tool argument.
   */
  issueReviewHelper(parentCap, childSession, onDelegated) {
    if (!parentCap || parentCap.revoked || !childSession) return null;
    const controller = new AbortController();
    const parentSignal = parentCap.signal;
    const relay = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener('abort', relay, { once: true });
    } else {
      controller.abort(); // a capability with no live parent turn is never issued
    }
    const cap = { token: crypto.randomBytes(PLANNING_TOKEN_BYTES).toString('base64url'),
      url: parentCap.url, session: childSession, turnId: parentCap.turnId, provider: parentCap.provider,
      signal: controller.signal, onDelegated, mode: MODE.review, reviewRole: false,
      budget: parentCap.budget, native: parentCap.native, rootSession: parentCap.rootSession || parentCap.session, reviewBudget: { used: 1 }, closed: false, revoked: false, onParentAbort: null,
      abort: () => controller.abort(),
      releaseParentAbort: () => { if (parentSignal) parentSignal.removeEventListener('abort', relay); } };
    if (controller.signal.aborted) { cap.releaseParentAbort(); return null; }
    this.capabilities.set(cap.token, cap);
    return cap;
  }

  /** Revoke a review-helper capability and abort any helper call still in flight. */
  revokeReviewHelper(cap) {
    if (!cap) return;
    cap.releaseParentAbort();
    cap.abort();
    this.revoke(cap);
  }

  /** True while this exact capability may still act: issued, not revoked and not aborted. */
  isLive(cap) {
    return this.capabilities.get(cap.token) === cap && !cap.revoked && !cap.signal?.aborted;
  }

  spendServiceCall(cap, message = 'Read/service request budget exhausted.') {
    this.#assertServiceBudget(cap, message);
    cap.budget.serviceUsed += 1;
  }

  /**
   * Take one slot for a tool call, or refuse it. Service calls and worker delegations have separate
   * allowances. Returns the cost reservation of a native worker call, or null.
   */
  admit(cap, { isServiceCall }) {
    const { budget } = cap;
    if (isServiceCall) this.#assertServiceBudget(cap, 'Read/service request budget exhausted.');
    if (budget.active >= PLANNING_CONCURRENCY) {
      throw new ChatError(429, 'planning_busy', 'At most two planning delegations may run at once.');
    }
    budget.active += 1;
    if (isServiceCall) budget.serviceUsed += 1;
    else {
      budget.used += 1;
      if (cap.reviewBudget) cap.reviewBudget.used += 1;
    }
    const reservation = cap.native && !isServiceCall ? this.#reserve(budget) : null;
    this.recordWorkerBudget(cap);
    return reservation;
  }

  /** The reservation of a second attempt, or null (and a paused budget) when it cannot be afforded. */
  reserveRetry(cap) {
    if (!cap.native) return null;
    if (this.#canReserve(cap.budget)) return this.#reserve(cap.budget);
    cap.budget.pauseReason = 'spending';
    this.recordWorkerBudget(cap);
    return null;
  }

  #assertServiceBudget(cap, message) {
    if (cap.budget.serviceUsed >= PLANNING_SERVICE_MAX) throw new ChatError(429, 'planning_service_budget', message);
  }

  /** Why no further worker call fits this turn's budget, or null. */
  pauseReasonFor(cap) {
    if (cap.reviewBudget && cap.reviewBudget.used >= REVIEW_MAX_DELEGATIONS) {
      throw new ChatError(429, 'planning_budget', 'This read-only reviewer has used its four-call allowance.');
    }
    if (cap.budget.used >= this.nativeBudget.maxRequests) return 'requests';
    return cap.native && !this.#canReserve(cap.budget) ? 'spending' : null;
  }

  /** Record the pause on a native turn, then refuse the call. */
  async pause(cap, reason) {
    if (cap.native) {
      cap.budget.pauseReason = reason;
      this.recordWorkerBudget(cap);
      await this.sessions.save();
    }
    throw new ChatError(429, 'planning_budget', 'Worker budget paused (' + reason
      + '). Continue explicitly in a new user turn; no task was replayed.');
  }

  #canReserve({ observedCostUsd, reservedUsd }) {
    return observedCostUsd + reservedUsd + this.nativeBudget.reserveUsd <= this.nativeBudget.maxCostUsd;
  }

  #reserve(budget) {
    budget.reservedUsd += this.nativeBudget.reserveUsd;
    return { amount: this.nativeBudget.reserveUsd };
  }

  recordWorkerBudget(cap) {
    if (!cap.native) return;
    const root = cap.rootSession || cap.session;
    // A late bill belongs to its original turn; it must not replace a newer turn's counters.
    const rootTurnId = cap.budget.turnId || cap.turnId;
    if (root.activeTurn && root.activeTurn.id !== rootTurnId) return;
    if (root.workerBudget?.turnId && root.workerBudget.turnId !== rootTurnId) return;
    root.workerBudget = { state: cap.budget.pauseReason ? 'paused' : 'active', turnId: rootTurnId,
      used: cap.budget.used, maxRequests: this.nativeBudget.maxRequests, maxCostUsd: this.nativeBudget.maxCostUsd,
      observedCostUsd: cap.budget.observedCostUsd, reservedUsd: cap.budget.reservedUsd,
      reason: cap.budget.pauseReason };
  }

  chargeWorkerCost(cap, output, reservation) {
    if (!cap.native || !reservation || reservation.reported) return;
    reservation.reported = true;
    const cost = output?.costUsd ?? output?.total_cost_usd;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      cap.budget.reservedUsd = Math.max(0, cap.budget.reservedUsd - reservation.amount);
      cap.budget.observedCostUsd += cost;
    }
    this.recordWorkerBudget(cap); // Unknown cost remains an explicit admission reservation.
    this.sessions.checkpointProgress();
  }
}

module.exports = { CapabilityLedger };
