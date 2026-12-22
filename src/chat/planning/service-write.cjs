'use strict';

const { assertServiceScope } = require('../../bridge/wayfarer-boundary.cjs');
const { ChatError } = require('../core/errors.cjs');
const { buildInteraction, trimInteractions } = require('../core/interactions.cjs');
const {
  SERVICE_APPROVAL_DETAIL_LIMITS, SERVICE_APPROVAL_TEXT_LIMIT, SERVICE_WRITE_JOURNAL_LIMIT, TEXT_LIMIT,
} = require('../core/limits.cjs');
const {
  describeServiceWrite, describeServiceWriteDetails, persistenceNote, serviceCanonicalDigest,
  serviceJournalFind, serviceJournalOf,
} = require('../core/service-journal.cjs');
const {
  PLANNING_SERVICE_TIMEOUT_MS, SERVICE_WRITE, raceWorker, recordPlanningDelegation,
} = require('./tools.cjs');

/** A duplicate id is never replayed: a completed action returns its cached result, an in-flight
 *  or unknown one is reported honestly without a second write, and a refusal stays a refusal. */
function replayOf(existing, value, cap) {
  if (existing.status === 'completed') {
    recordPlanningDelegation(cap, null, existing.provider || value.service, null, 'end', SERVICE_WRITE);
    return { text: existing.resultText || 'The service write already completed.',
      isError: existing.isError === true };
  }
  recordPlanningDelegation(cap, null, value.service, null,
    existing.status === 'refused' ? 'error' : 'unknown', SERVICE_WRITE);
  return { text: existing.status === 'refused'
    ? (existing.resultText || 'The service write was not performed.')
    : 'This service write is already in progress or its outcome is unknown; it may have been'
      + ' applied - check the remote state before retrying. It is never replayed automatically.',
    isError: true };
}

/** Turn the raced worker result into the journal patch, the delegation kind and the reply text.
 *  Anything ambiguous (abort, throw, malformed result) is recorded as unknown, never as failed. */
function classifyOutcome(result, aborted, value) {
  const output = result && typeof result === 'object' ? result : {};
  const status = output.status;
  const outcomeUnknown = aborted || output.outcomeUnknown === true || result === null;
  const ok = !outcomeUnknown && output.isError !== true && typeof status === 'number'
    && status >= 200 && status < 300 && typeof output.text === 'string';
  const provider = typeof output.provider === 'string' && output.provider ? output.provider : value.service;
  const kind = outcomeUnknown ? 'unknown' : ok ? null
    : (typeof output.kind === 'string' && output.kind ? output.kind
      : typeof status === 'number' ? `http_${status}` : 'error');
  const text = ok ? output.text.slice(0, TEXT_LIMIT)
    : outcomeUnknown
      ? `The service write outcome is unknown (${kind || 'unknown'}); it may have been applied -`
        + ' check the remote state before retrying. It was not retried.'
      : `The service write did not complete (${kind || 'error'}); nothing was applied.`;
  return { ok, outcomeUnknown, provider, text,
    patch: { status: outcomeUnknown ? 'unknown' : ok ? 'completed' : 'refused',
      provider, isError: !ok, httpStatus: typeof status === 'number' ? status : null,
      outcomeUnknown, resultText: text },
    delegation: ok ? 'end' : outcomeUnknown ? 'unknown' : 'error' };
}

/** The approval wait may have outlived the turn, or the shim/env may have asked for a mode the
 *  live capability never authorized. */
function capabilityIsLive(ledger, cap) {
  const live = ledger.capabilities.get(cap.token);
  return !(live !== cap || cap.revoked || cap.closed || cap.mode !== 'build' || cap.reviewRole === true
    || (cap.session && cap.session.relation === 'subagent') || (cap.signal && cap.signal.aborted));
}

class ServiceWrites {
  constructor({ sessions, live, installationContext, ledger, services, children }) {
    this.sessions = sessions;
    this.live = live;
    this.installationContext = installationContext;
    this.ledger = ledger;
    this.services = services;
    this.children = children;
  }

  // --- Durable service-write journal, explicit approval and gated execution -------------------
  // The journal is the parent's own idempotency record. It is persisted to the session BEFORE any
  // approval, credential read or network call, keyed by the operationId plus a canonical form of the
  // exact arguments. A duplicate id is never replayed; a changed-argument reuse is refused outright.
  canonicalServiceArgs(value) {
    return serviceCanonicalDigest(value);
  }

  /** Persist one journal record first. A full journal refuses honestly: an idempotency record is
   *  never silently evicted, because that would let the same operationId execute a second time. */
  async append(session, entry) {
    const list = serviceJournalOf(session);
    if (list.length >= SERVICE_WRITE_JOURNAL_LIMIT) {
      throw new ChatError(409, 'service_journal_full',
        'The service-write journal is full; no new write starts until a new chat is opened.');
    }
    list.push(entry);
    await this.sessions.save();
    return entry;
  }

  /**
   * Apply a terminal status to the in-memory entry and persist it. A failed persist is reported
   * honestly (the caller must not claim a durably recorded result): the durable `executing` record
   * already on disk still guarantees the write is never replayed after a crash.
   */
  async update(entry, patch) {
    Object.assign(entry, patch);
    try {
      await this.sessions.save();
      entry.persisted = true;
      return true;
    } catch (error) {
      entry.persisted = false;
      entry.persistError = this.sessions.storeCode(error);
      this.sessions.lastError = error;
      return false;
    }
  }

  /**
   * Present one concrete approval through the persisted interaction broker and wait for the user's
   * decision. The request is durable before it is published, and the wait is bounded only by the
   * caller's own signal (the parent turn's deadline) - never by the short service-call timer.
   */
  async awaitApproval(session, cap, call, request) {
    const record = buildInteraction(session.id, cap.turnId, cap.provider,
      { kind: 'approval', action: request.action, message: request.message, details: request.details },
      { detailLimits: SERVICE_APPROVAL_DETAIL_LIMITS });
    session.interactions.push(record);
    trimInteractions(session);
    this.live.publishing.add(record.id);
    try {
      await this.sessions.save();
    } catch (error) {
      this.live.publishing.delete(record.id);
      session.interactions = session.interactions.filter(candidate => candidate !== record);
      throw new ChatError(500, this.sessions.fault() || 'store_unavailable',
        'The service-write approval could not be persisted.');
    }
    this.live.publishing.delete(record.id);
    return await new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        this.live.waiters.delete(record.id);
        call.signal.removeEventListener('abort', abort);
        resolve(value && typeof value.decision === 'string' ? value.decision : 'cancel');
      };
      const abort = () => {
        if (settled) return;
        // The parent aborted (cancel or turn deadline) while the approval was open: no write runs,
        // and the record is marked cancelled honestly instead of left looking alive.
        if (record.status === 'pending') {
          record.status = 'cancelled';
          record.answer = { decision: 'cancel' };
          record.resolvedAt = Date.now();
          this.sessions.save().catch(() => {});
        }
        finish('cancel');
      };
      this.live.waiters.set(record.id, { sessionId: session.id, turnId: cap.turnId, resolve: finish });
      if (call.signal.aborted) abort();
      else call.signal.addEventListener('abort', abort, { once: true });
    });
  }

  /**
   * Run one authorized Build mutation. The live capability, its mode and the caller's top-level,
   * non-reviewer position are re-checked here (never trusted from the adapter, shim or env), the
   * exact action is approved by the user first, the durable journal is written before any credential
   * or network work, and an ambiguous outcome is recorded as unknown so it is never replayed.
   */
  async run(args, cap, call) {
    const value = this.#validate(args);
    const session = cap.session;
    const canonical = this.canonicalServiceArgs(value);
    const existing = serviceJournalFind(session, value.operationId);
    if (existing) {
      if (existing.canonical !== canonical) {
        throw new ChatError(409, 'service_operation_conflict',
          'This operationId was already used for a different action; use a new operationId.');
      }
      return replayOf(existing, value, cap);
    }
    const entry = { operationId: value.operationId, canonical, service: value.service,
      operation: value.operation, status: 'executing', provider: null, resultText: null,
      isError: false, httpStatus: null, outcomeUnknown: false, createdAt: Date.now(), completedAt: null };
    await this.append(session, entry);
    // A mutation is a potential side effect from here on. The parent records the tool row BEFORE the
    // approval, so a later model failure cannot let a quota reroute or a native-resume retry re-run
    // this turn and duplicate the mutation.
    recordPlanningDelegation(cap, null, value.service, null, 'start', SERVICE_WRITE);

    const approval = await this.awaitApproval(session, cap, call, {
      action: `Authorize ${value.operation} on ${value.service}`,
      message: describeServiceWrite(value),
      details: describeServiceWriteDetails(value) });
    if (approval !== 'allow') {
      return await this.#refuse(entry, cap, value, 'cancelled', approval === 'cancel'
        ? 'The user cancelled this service write; nothing was sent.'
        : 'The user denied this service write; nothing was sent.');
    }
    // Re-check the LIVE capability immediately before executing.
    if (!capabilityIsLive(this.ledger, cap)) {
      return await this.#refuse(entry, cap, value, 'error',
        'The service-write authorization is no longer live; nothing was sent.');
    }
    const { result, aborted } = await this.#execute(value, call);
    const outcome = classifyOutcome(result, aborted, value);
    const persisted = await this.update(entry, { ...outcome.patch, completedAt: Date.now() });
    recordPlanningDelegation(cap, null, outcome.provider, null, outcome.delegation, SERVICE_WRITE);
    return { text: outcome.text + persistenceNote(persisted), isError: !outcome.ok };
  }

  #validate(args) {
    const validated = this.services.validateServiceWriteArgs(args);
    if (!validated || validated.ok !== true || !validated.value) {
      const error = validated && validated.error ? validated.error : null;
      throw new ChatError(400, 'planning_' + (error ? error.code : 'invalid_arguments'),
        error ? String(error.message) : 'Invalid service write arguments.');
    }
    const value = validated.value;
    if (this.installationContext) {
      try { assertServiceScope(this.installationContext, { ...value, write: true }); }
      catch { throw new ChatError(403, 'service_scope_denied', 'This service target is outside the selected workspace authorization.'); }
    }
    // The approval must show the exact write, so the payload-bearing fields are capped to the
    // approval bound and refused here - before any journal, approval or credential work - rather
    // than presenting a truncated preview as if it were the whole write.
    for (const key of ['body', 'commit_message']) {
      if (typeof value[key] === 'string' && value[key].length > SERVICE_APPROVAL_TEXT_LIMIT) {
        throw new ChatError(400, 'planning_service_write_payload_too_large',
          `${key} must be at most ${SERVICE_APPROVAL_TEXT_LIMIT} characters so the approval shows the exact write.`);
      }
    }
    return value;
  }

  async #refuse(entry, cap, value, delegation, resultText) {
    const persisted = await this.update(entry, { status: 'refused', completedAt: Date.now(), isError: true,
      resultText });
    recordPlanningDelegation(cap, null, value.service, null, delegation, SERVICE_WRITE);
    return { text: entry.resultText + persistenceNote(persisted), isError: true };
  }

  /** Only after approval does the short service-call timer start; the approval wait was bounded
   *  by the parent turn's own 30-minute deadline. */
  async #execute(value, call) {
    const serviceCall = this.children.callSignal(call.signal, PLANNING_SERVICE_TIMEOUT_MS);
    let result = null;
    let aborted = false;
    try {
      const raced = await raceWorker(
        Promise.resolve(this.services.runServiceWrite({ arguments: value, signal: serviceCall.signal, approved: true,
          installationContext: this.installationContext })),
        serviceCall);
      if (raced && raced.__aborted) aborted = true; else result = raced;
    } catch {
      result = null;
    } finally {
      serviceCall.release();
    }
    return { result, aborted };
  }
}

module.exports = { ServiceWrites };
