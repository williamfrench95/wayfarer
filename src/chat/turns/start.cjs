'use strict';

const crypto = require('node:crypto');
const relayModule = require('../cockpit-relay.cjs');
const { ChatError } = require('../core/errors.cjs');
const {
  DEFAULT_TITLE, MAX_ACTIVE, MESSAGE_LIMIT, REQUEST_RECEIPT_LIMIT, TEXT_LIMIT, TITLE_LIMIT,
} = require('../core/limits.cjs');
const {
  isUuid, requestIdentityOf, requestReceiptBody, requestReceiptOf, textOf,
} = require('../core/values.cjs');

/** Every session value an accept is about to change, so a failed first persist restores it exactly. */
function snapshotOf(session) {
  return {
    messages: session.messages.slice(),
    title: session.title,
    updatedAt: session.updatedAt,
    mode: session.mode,
    relaySettings: session.relaySettings, relayReviewer: session.relayReviewer,
    activeTurn: session.activeTurn,
    requestReceipts: Array.isArray(session.requestReceipts) ? session.requestReceipts.slice() : null,
  };
}

/** Restore the exact pre-accept session: retained history (undoing any trim), title, updatedAt,
 *  mode, relay settings, activeTurn and the receipt journal. */
function restoreSnapshot(session, before) {
  session.messages = before.messages;
  session.title = before.title;
  session.updatedAt = before.updatedAt;
  session.mode = before.mode;
  session.relaySettings = before.relaySettings; session.relayReviewer = before.relayReviewer;
  session.activeTurn = before.activeTurn;
  if (before.requestReceipts !== null) session.requestReceipts = before.requestReceipts;
}

function buildMessage({ session, plan, context, clientRequestId, text, now }) {
  const message = { id: crypto.randomUUID(), role: 'user', content: text, createdAt: now, provider: null, model: null, trajectory: [] };
  if (clientRequestId) message.clientRequestId = clientRequestId;
  if (context.relay) message.relay = { id: context.relay.id, sourceSessionId: context.relay.sourceSessionId,
    targetSessionId: session.id, hop: context.relay.hop };
  if (plan.mode) { message.mode = plan.mode; message.projectId = session.projectId || null; }
  return message;
}

function buildTurn({ plan, context, clientRequestId, requestedModel, selectedExecution, now }) {
  const turn = { id: crypto.randomUUID(), status: 'running', provider: plan.provider, model: plan.model,
    startedAt: now, requestedProvider: plan.requested, requestedModel, mode: plan.mode,
    edits: plan.allowEdits === true, cancelled: false, partialText: '',
    routingReason: plan.routing, trajectory: [] };
  if (selectedExecution) turn.execution = selectedExecution;
  turn.reviewer = !!plan.rolePrefix;
  if (context.relay) turn.relayHop = context.relay.hop;
  if (clientRequestId) turn.clientRequestId = clientRequestId;
  return turn;
}

class TurnStarter {
  constructor({
    installationContext, projects, turnScope, live, sessions, memory, writer, planner, executor,
  }) {
    this.installationContext = installationContext;
    this.projects = projects;
    this.turnScope = turnScope;
    this.live = live;
    this.sessions = sessions;
    this.memory = memory;
    this.writer = writer;
    this.planner = planner;
    this.executor = executor;
  }

  async startLocked(session, body, context, clientRequestId) {
    this.#refuseScope(session, context);
    const plan = await this.planner.plan(body);
    const { text, identity } = this.#readRequest(session, body, plan, clientRequestId);
    if (clientRequestId) {
      const replay = this.#replayOrReserve(session, clientRequestId, identity);
      if (replay) return replay;
    }
    // The actual local port this request arrived on (or a trusted mount override) is the only
    // address the planning seam may advertise; a Host header is never consulted.
    plan.planningPort = Number.isInteger(context.planningPort) ? context.planningPort : null;
    // The session's mode is the UI's Plan/Build switch: an explicit body mode wins and is
    // remembered on the session, otherwise the turn inherits the session's own mode. A legacy
    // session with no mode and no explicit body mode keeps running exactly as it always has. The
    // session is NOT mutated here: a busy, paused or writer-refused send must never rewrite it.
    if (plan.mode === null) plan.mode = session.mode;
    if (plan.provider === 'deepseek' && plan.mode === 'build') {
      throw new ChatError(409, 'capability_unsupported',
        'Direct DeepSeek is text-only and cannot run Build. Select Codex/Claude or DSH, or switch to Plan for explicit text chat.');
    }
    const selectedExecution = this.#admit(session, plan);
    const requestedModel = plan.pinned ? plan.model : null;
    this.#applyQuotaPolicy(plan);
    this.#acquireWriter(session, plan);

    // From here the send is ACCEPTED. Snapshot every session value this accept is about to change so
    // a failed initial persistence can restore the session exactly. Only now remember an explicit mode.
    const before = snapshotOf(session);
    if (plan.mode !== null) session.mode = plan.mode;
    session.relayReviewer = !!plan.rolePrefix;
    session.relaySettings = { provider: plan.requested, model: requestedModel, effort: plan.effort };
    const now = Date.now();
    const message = buildMessage({ session, plan, context, clientRequestId, text, now });
    session.messages.push(message);

    if (session.title === DEFAULT_TITLE) session.title = text.slice(0, TITLE_LIMIT);
    session.updatedAt = now;
    const turn = buildTurn({ plan, context, clientRequestId, requestedModel, selectedExecution, now });
    session.activeTurn = turn;
    if (this.turnScope.nativeFor(session, plan)) session.workerBudget = null;
    this.live.running.add(turn);
    // The memory bundle is decided with the same fresh-prompt rule the turn itself uses, recorded
    // on the turn for the inspector. It is content-free metadata and stays off the turn entirely
    // unless this deployment opted into memory context, so a default turn is unchanged.
    turn.memory = this.memory.metadataOrNull(this.memory.bundleFor(session, plan, text, { includeRecent: true }));
    // The receipt is written into the SAME initial snapshot as the message and the turn, so it is
    // durable before the 202 and before the runner starts: a crash right after the ack leaves an
    // accepted id that a replay returns rather than re-executes.
    const receipt = clientRequestId
      ? { clientRequestId, identity, turnId: turn.id, messageId: message.id, createdAt: now } : null;
    if (receipt) session.requestReceipts.push(receipt);
    await this.#persistAccepted(session, turn, plan, before);
    this.executor.execute(session, turn, plan).catch(error => { this.sessions.lastError = error; });
    return { turnId: turn.id, sessionId: session.id,
      ...(clientRequestId ? { clientRequestId } : {}) };
  }

  #refuseScope(session, context) {
    if (this.live.closing) throw new ChatError(503, 'chat_closed', 'Chat runtime is shutting down.');
    // A chat handed off for external use accepts no dashboard turn: the deliberate reclaim is the
    // only way back, because the cockpit cannot see what the other controller did in the meantime.
    if (session.nativeControl === 'external') {
      throw new ChatError(409, 'native_external',
        'This chat is handed off for external use; reclaim it before sending from the dashboard.');
    }
    if (context.relay && !relayModule.ordinary(session))
      throw new ChatError(403, 'relay_scope', 'Recipient is no longer an ordinary main chat.');
  }

  /** The identity is the FULL normalized request with server defaults resolved: the accepted text
   *  plus the plan's requested provider, resolved model, effort, resolved mode and allowEdits. */
  #readRequest(session, body, plan, clientRequestId) {
    const mode = plan.mode === null ? (session.mode === undefined ? null : session.mode) : plan.mode;
    const text = textOf(body.text, TEXT_LIMIT);
    if (!text) throw new ChatError(400, 'text_required', 'A non-empty text field is required.');
    if (typeof body.text === 'string' && body.text.trim().length > TEXT_LIMIT) throw new ChatError(413, 'text_too_large', `Message text exceeds ${TEXT_LIMIT} characters.`);
    const identity = clientRequestId
      ? requestIdentityOf({ text, requested: plan.requested, model: plan.model,
        effort: plan.effort, mode, allowEdits: plan.allowEdits }) : null;
    return { text, identity };
  }

  /** Idempotency is resolved BEFORE the busy gate or any routing/policy execution, so a duplicate
   *  of an already-accepted send replays its receipt even while the original turn still runs.
   *  Returns the replay body, or null once the journal has room for a new receipt. */
  #replayOrReserve(session, clientRequestId, identity) {
    const existing = requestReceiptOf(session, clientRequestId);
    if (existing) {
      if (existing.identity !== identity) {
        throw new ChatError(409, 'request_id_conflict',
          'This clientRequestId already carries a different request; use a new id.');
      }
      return requestReceiptBody(session, existing, true);
    }
    const receipts = Array.isArray(session.requestReceipts)
      ? session.requestReceipts : (session.requestReceipts = []);
    if (receipts.length >= REQUEST_RECEIPT_LIMIT) {
      throw new ChatError(409, 'request_journal_full',
        'The request journal is full; start a new chat before sending more.');
    }
    return null;
  }

  /** History, busy and execution gates; returns the user's execution selection, recorded verbatim
   *  so a pressure hand-off to the worker never rewrites what the turn was asked for. */
  #admit(session, plan) {
    if (session.messages.length + 2 > MESSAGE_LIMIT) throw new ChatError(409, 'history_limit',
      `This chat has reached its ${MESSAGE_LIMIT}-message history limit. Start a new chat; existing history is preserved.`);
    if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'This session already has an active turn.');
    if (this.live.running.size >= MAX_ACTIVE) throw new ChatError(409, 'chat_busy', `At most ${MAX_ACTIVE} turns may run at once.`);
    const selectedExecution = this.projects.executionFor(session, plan.mode);
    if (this.installationContext && plan.mode === 'build' && !selectedExecution)
      throw new ChatError(409, 'project_access_required', 'Choose a project and configure its Development access before building. Project labels alone do not grant filesystem access.');
    return selectedExecution;
  }

  // Auto turns are dispatched by the pure policy alone: fresh pressure on the chosen frontier
  // hands the turn to a healthy other frontier, or to DSH when none is available, and a paused
  // job is never silently re-pointed. Manual and command-routed turns keep their provider, and
  // `plan.routed` stays the command flag so the turn loop may still re-decide a policy shift.
  #applyQuotaPolicy(plan) {
    if (plan.requested !== 'auto' || plan.allowEdits || plan.routed) return;
    const decision = this.planner.consultPolicy({ provider: plan.provider, model: plan.model });
    if (decision.action !== 'dispatch') {
      throw new ChatError(409, 'dispatch_paused', `Dispatch paused by the quota policy: ${decision.reason}.`);
    }
    if (decision.provider !== plan.provider || decision.model !== plan.model) {
      plan.routing = decision.reason;
      plan.provider = decision.provider;
      plan.model = decision.model;
    }
  }

  #acquireWriter(session, plan) {
    plan.nativeWriter = this.turnScope.nativeFor(session, plan) && plan.mode === 'build';
    if ((plan.allowEdits === true || plan.nativeWriter) && !this.writer.acquire(session.id)) {
      throw new ChatError(409, 'workspace_busy', 'Another cockpit turn holds the writer lease for this worktree.');
    }
  }

  /** The initial snapshot is awaited before the 202: a turn the runtime cannot record is never
   *  acknowledged, so a failed write cannot leave a phantom running turn behind. */
  async #persistAccepted(session, turn, plan, before) {
    try {
      await this.sessions.save();
    } catch (error) {
      this.live.running.delete(turn);
      restoreSnapshot(session, before);
      if (plan.allowEdits === true || plan.nativeWriter) this.writer.release(session.id);
      throw error;
    }
  }

  /**
   * One normal dashboard send. An optional `clientRequestId` makes it idempotent: identical repeats
   * return the original receipt (even after the turn finished or the process restarted), a changed
   * reuse is refused, and concurrent duplicates serialize on the id so only one provider turn runs.
   * A legacy send with no id keeps exactly its previous behavior.
   */
  async start(session, body, context = {}) {
    const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const clientRequestId = raw.clientRequestId === undefined || raw.clientRequestId === null
      ? null : raw.clientRequestId;
    if (clientRequestId === null) return await this.startLocked(session, raw, context, null);
    if (!isUuid(clientRequestId)) {
      throw new ChatError(400, 'client_request_id_invalid', 'clientRequestId must be a UUID.');
    }
    const key = `${session.id}:${clientRequestId}`;
    return await this.live.withRequestLock(key, () => this.startLocked(session, raw, context, clientRequestId));
  }
}

module.exports = { TurnStarter };
