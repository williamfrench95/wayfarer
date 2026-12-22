'use strict';

// What the dashboard is shown of a session. Nothing here changes a session.

const { publicAttemptEntry } = require('./activity.cjs');
const { STEER_RECEIPT_LIMIT } = require('./limits.cjs');
const { nativeHandlesOf } = require('./native-handles.cjs');
const { NATIVE_CONTINUITY_NOTE } = require('./prompts.cjs');
const { steeringAnchorOf } = require('./steering-records.cjs');
const { isUuid } = require('./values.cjs');
const { workerBudgetOf, workerJobOf } = require('./worker-jobs.cjs');

const publicMessage = message => {
  const shape = { id: message.id, role: message.role, content: message.content,
    createdAt: message.createdAt, provider: message.provider || null, model: message.model || null,
    trajectory: (message.trajectory || []).map(publicAttemptEntry) };
  // A turn that ran under an explicit Plan/Build mode is labelled with it; a legacy turn stays
  // byte-for-byte the message shape it always was.
  if (message.mode) { shape.mode = message.mode; shape.projectId = message.projectId || null; }
  // A normal dashboard send may carry the client's own stable request id, so a lost-ack client can
  // reconcile the accepted message after a reload instead of sending a duplicate.
  if (message.clientRequestId) shape.clientRequestId = message.clientRequestId;
  if (message.role === 'assistant' && isUuid(message.turnId)) shape.turnId = message.turnId;
  if (message.relay) shape.relay = { ...message.relay };
  // A steering message carries its own bounded delivery metadata, so the UI can show whether a
  // mid-turn message actually reached the provider without re-reading the receipt list.
  if (message.steering) shape.steering = { id: message.steering.id, turnId: message.steering.turnId,
    status: message.steering.status, provider: message.steering.provider || null,
    ...(message.steering.reason ? { reason: message.steering.reason } : {}),
    ...(Object.hasOwn(steeringAnchorOf(message.steering), 'assistantOffset')
      ? { assistantOffset: steeringAnchorOf(message.steering).assistantOffset } : {}) };
  return shape;
};

/** The bounded public receipt for one steering attempt: the message text travels with the turn. */
const publicSteering = record => ({ id: record.id, turnId: record.turnId, status: record.status,
  provider: record.provider || null, text: record.text.slice(0, 200), createdAt: record.createdAt,
  deliveredAt: record.deliveredAt || null, ...(record.reason ? { reason: record.reason } : {}) });

const publicProject = project => ({ id: project.id, name: project.name,
  createdAt: project.createdAt, updatedAt: project.updatedAt, ...(project.execution ? { execution: project.execution } : {}) });

const publicInteraction = interaction => ({ id: interaction.id, sessionId: interaction.sessionId,
  turnId: interaction.turnId, provider: interaction.provider, kind: interaction.kind,
  nativeId: interaction.nativeId || null, status: interaction.status,
  questions: (interaction.questions || []).map(question => ({ ...question,
    options: (question.options || []).map(option => ({ ...option })) })),
  action: interaction.action || null, message: interaction.message || null,
  details: interaction.details || null, answer: interaction.answer ? { ...interaction.answer } : null,
  createdAt: interaction.createdAt, resolvedAt: interaction.resolvedAt });

// Session metadata is only ever published when the session actually carries it, so a legacy
// session keeps exactly the version-1 shape the previous UI and its tests expect.
const extendedSession = session => session.mode !== null || !!session.projectId
  || session.parentSessionId !== null || session.archived === true || session.pinned === true
  // A child chat publishes its link even when nothing else about it is extended, and the
  // recovered context size is part of that link.
  || session.relation === 'subagent' || Number.isInteger(session.contextMessageCount);

// The validated native handles (if any). A session with none keeps exactly the shape it had
// before native handles existed, so the legacy payload is unchanged.
const publicNativeSessions = session => {
  const handles = nativeHandlesOf(session.nativeSessions);
  return Object.keys(handles).length ? handles : null;
};

// Continuity metadata is descriptive only: it names the native sessions the cockpit shares with
// the provider CLI, records which controller owns the chat, and states the one-controller rule.
// No desktop URL is invented and the cockpit never launches anything itself.
const continuityFields = (session, native) => ({
  nativeControl: session.nativeControl === 'external' ? 'external' : 'dashboard',
  nativeContinuity: NATIVE_CONTINUITY_NOTE,
  ...(native ? { nativeSessions: native } : {}) });

const publicSessionSummary = session => {
  const shape = { id: session.id, title: session.title, updatedAt: session.updatedAt };
  const native = publicNativeSessions(session);
  const continuity = native || session.nativeControl === 'external' ? continuityFields(session, native) : null;
  if (!extendedSession(session)) return continuity ? { ...shape, ...continuity } : shape;
  return { ...shape, projectId: session.projectId || null, mode: session.mode || 'plan',
    archived: session.archived === true, pinned: session.pinned === true,
    parentSessionId: session.parentSessionId || null,
    ...(session.relation === 'subagent' ? { relation: 'subagent' } : {}),
    ...(Number.isInteger(session.contextMessageCount)
      ? { contextMessageCount: session.contextMessageCount } : {}),
    ...(continuity ? continuity : {}) };
};

// The Workers UI labels a child chat by the provider and model that actually answered it. Only
// this child's own run counts: the current turn first, else its newest assistant reply after the
// cloned context. The parent's provider and model are never inherited through the clone.
const childIdentityOf = session => {
  const turn = session.activeTurn;
  if (turn) {
    const trajectory = Array.isArray(turn.trajectory) ? turn.trajectory : [];
    const model = trajectory.length ? trajectory[trajectory.length - 1].model || null : null;
    if (turn.provider || model) return { provider: turn.provider || null, model };
  }
  const start = Number.isInteger(session.contextMessageCount) ? session.contextMessageCount : 0;
  const own = (Array.isArray(session.messages) ? session.messages : []).slice(start);
  for (let index = own.length - 1; index >= 0; index -= 1) {
    const message = own[index];
    if (message && message.role === 'assistant' && (message.provider || message.model)) {
      return { provider: message.provider || null, model: message.model || null };
    }
  }
  return null;
};

class SessionPresenter {
  constructor({ live, worktree }) {
    this.live = live;
    this.worktree = worktree;
  }

  /**
   * Whether the currently running turn can accept a steer, and why not when it cannot. Only a live
   * adapter control can deliver one: a turn waiting on the user is deliberately unavailable (a
   * mid-turn message could deadlock the structured request it is parked on), and a turn with no
   * registered control is reported honestly instead of offered and then refused.
   */
  steeringStateOf(turn) {
    const provider = turn.provider || null;
    if (turn.status === 'waiting_for_user') return { available: false, provider, reason: 'awaiting_user' };
    const control = this.live.controls.get(turn.id);
    return control && typeof control.steer === 'function'
      ? { available: true, provider } : { available: false, provider, reason: 'unavailable' };
  }

  publicTurn(turn) {
    if (!turn) return null;
    const shape = { id: turn.id, status: turn.status, waitingForUser: turn.status === 'waiting_for_user',
      trajectory: turn.trajectory.map(publicAttemptEntry) };
    shape.steering = this.steeringStateOf(turn);
    // Memory provenance is content-free metadata (ids, estimated tokens, refusal reasons), so it
    // can be published to the inspector without carrying any memory or transcript text.
    if (turn.memory) shape.memory = turn.memory;
    // A Plan/Build turn explains its own read-only state instead of implying an unrequested edit.
    if (turn.mode) { shape.mode = turn.mode; shape.edits = turn.edits === true; }
    if (turn.execution) shape.workspace = { id: turn.execution.workspace.id, path: turn.execution.workspace.path,
      label: turn.execution.workspace.label, revision: turn.execution.policy.revision };
    // The active turn exposes the client's own request id for reconciliation.
    if (turn.clientRequestId) shape.clientRequestId = turn.clientRequestId;
    return shape;
  }

  session(session, limit) {
    const shape = { id: session.id, title: session.title,
      ...(session.job ? { job: workerJobOf(session.job, session.id, this.worktree) } : {}),
      ...(session.workerBudget ? { workerBudget: workerBudgetOf(session.workerBudget) } : {}),
      messages: session.messages.slice(limit ? -limit : 0).map(publicMessage),
      activeTurn: this.publicTurn(session.activeTurn),
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}) };
    // Steering receipts are published only when the session actually carries them, so every other
    // session keeps its original shape.
    const steeringReceipts = Array.isArray(session.steerings) && session.steerings.length
      ? session.steerings.slice(-STEER_RECEIPT_LIMIT).map(publicSteering) : null;
    if (steeringReceipts) shape.steeringReceipts = steeringReceipts;
    const native = publicNativeSessions(session);
    const continuity = native || session.nativeControl === 'external' ? continuityFields(session, native) : null;
    if (!extendedSession(session)) return continuity ? { ...shape, ...continuity } : shape;
    return { ...shape, projectId: session.projectId || null, mode: session.mode || 'plan',
      archived: session.archived === true, pinned: session.pinned === true,
      parentSessionId: session.parentSessionId || null,
      // The link fields are published only when the session actually carries them, so every
      // other session keeps its original shape.
      ...(session.relation === 'subagent' ? { relation: 'subagent' } : {}),
      ...(Number.isInteger(session.contextMessageCount)
        ? { contextMessageCount: session.contextMessageCount } : {}),
      ...(continuity ? continuity : {}) };
  }
}

module.exports = {
  SessionPresenter, publicSteering, publicProject, publicInteraction, publicSessionSummary, childIdentityOf,
};
