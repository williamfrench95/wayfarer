'use strict';

// Re-validating stored sessions and projects on every load. A hand-edited or older store is
// normalized field by field; nothing in it is trusted because it was once written here.

const { CONTEXT_MESSAGE_LIMIT } = require('../cockpit-child-chats.cjs');
const { trimInteractions } = require('../core/interactions.cjs');
const {
  DEFAULT_TITLE, MODES, PROJECT_LIMIT, PROJECT_NAME_LIMIT, STEER_RECEIPT_LIMIT, STEER_TEXT_LIMIT, TITLE_LIMIT,
} = require('../core/limits.cjs');
const { nativeHandlesOf } = require('../core/native-handles.cjs');
const { normalizeServiceJournal } = require('../core/service-journal.cjs');
const {
  STEERING_STATUSES, STEER_ID_RE, normalizeSteeringMessage, validateSteeringPositions,
} = require('../core/steering-records.cjs');
const { isUuid, normalizeRequestReceipts, textOf } = require('../core/values.cjs');
const { workerBudgetOf, workerJobOf } = require('../core/worker-jobs.cjs');

const INTERACTION_STATUSES = ['pending', 'resolved', 'interrupted', 'cancelled'];

/** The stored receipts whose id, turn, delivery state and text are all usable, bounded. */
function normalizeSteerings(value) {
  return (Array.isArray(value) ? value : [])
    .filter(record => record && typeof record.id === 'string' && STEER_ID_RE.test(record.id)
      && isUuid(record.turnId) && typeof record.text === 'string'
      && STEERING_STATUSES.includes(record.status))
    .map(record => ({ id: record.id, turnId: record.turnId,
      provider: typeof record.provider === 'string' && record.provider ? record.provider.slice(0, 40) : null,
      text: record.text.slice(0, STEER_TEXT_LIMIT), status: record.status,
      createdAt: Number(record.createdAt) || Date.now(),
      deliveredAt: Number.isFinite(record.deliveredAt) && record.deliveredAt > 0 ? record.deliveredAt : null,
      reason: typeof record.reason === 'string' && record.reason ? record.reason.slice(0, 60) : null }))
    .slice(-STEER_RECEIPT_LIMIT);
}

/** A steering position is only kept when it still matches the answer of the turn it names. */
function validateSteeringAnchors(session) {
  for (const message of session.messages) normalizeSteeringMessage(message);
  // Match the originating turn, never infer an answer from its array position.
  for (const message of session.messages) {
    if (message.role === 'assistant' && message.turnId)
      validateSteeringPositions(session, message.turnId, message.content);
  }
  if (session.activeTurn) validateSteeringPositions(session, session.activeTurn.id, session.activeTurn.partialText);
}

function normalizeSession(session, worktree) {
  session.messages = session.messages.filter(message => message && isUuid(message.id));
  session.job = workerJobOf(session.job, session.id, worktree);
  session.workerBudget = workerBudgetOf(session.workerBudget);
  session.activeTurn = session.activeTurn || null;
  session.updatedAt = Number(session.updatedAt) || Date.now();
  session.title = typeof session.title === 'string' && session.title ? session.title.slice(0, TITLE_LIMIT) : DEFAULT_TITLE;
  // The version-1 JSON store stays the same file: a legacy session simply has no mode/project
  // and therefore keeps exactly the API shape it had before those fields existed.
  session.mode = MODES.has(session.mode) ? session.mode : null;
  session.projectId = isUuid(session.projectId) ? session.projectId : null;
  session.parentSessionId = isUuid(session.parentSessionId) ? session.parentSessionId : null;
  // A child chat records its one-level link. The relation is re-validated on every load,
  // so a hand-edited store cannot smuggle in a nested child or an unknown relation.
  session.relation = session.relation === 'subagent' ? 'subagent' : null;
  // A stored count can never exceed the planner's clone ceiling nor the messages actually kept.
  session.contextMessageCount = Number.isInteger(session.contextMessageCount) && session.contextMessageCount >= 0
    ? Math.min(session.contextMessageCount, CONTEXT_MESSAGE_LIMIT, session.messages.length) : null;
  session.archived = session.archived === true;
  session.pinned = session.pinned === true;
  // A malformed id, a non-UUID watermark or a foreign provider key is dropped rather than trusted.
  session.nativeSessions = nativeHandlesOf(session.nativeSessions);
  // Ownership defaults to the dashboard for every legacy record and is only ever `external`
  // when a handoff was deliberately persisted.
  session.nativeControl = session.nativeControl === 'external' ? 'external' : 'dashboard';
  session.interactions = (Array.isArray(session.interactions) ? session.interactions : []).filter(interaction =>
    interaction && isUuid(interaction.id) && Array.isArray(interaction.questions)
    && INTERACTION_STATUSES.includes(interaction.status));
  trimInteractions(session);
  // An in-flight write from a crashed process is recovered as outcome-unknown so it is never replayed.
  session.serviceWrites = normalizeServiceJournal(session.serviceWrites);
  // An accepted id stays a durable receipt across a restart, so a lost-ack replay never becomes a new turn.
  session.requestReceipts = normalizeRequestReceipts(session.requestReceipts);
  session.steerings = normalizeSteerings(session.steerings);
  validateSteeringAnchors(session);
  return session;
}

function normalizeProject(project) {
  project.name = textOf(project.name, PROJECT_NAME_LIMIT) || 'Untitled project';
  project.createdAt = Number(project.createdAt) || Date.now();
  project.updatedAt = Number(project.updatedAt) || project.createdAt;
  return project;
}

/** The in-memory state for one stored file. `stored` is what readChatStore returned. */
function normalizeStoredState(stored, worktree) {
  return {
    version: 1,
    sessions: stored.sessions
      .filter(session => session && isUuid(session.id) && Array.isArray(session.messages))
      .map(session => normalizeSession(session, worktree)),
    projects: stored.projects
      .filter(project => project && isUuid(project.id) && typeof project.name === 'string')
      .slice(0, PROJECT_LIMIT).map(normalizeProject),
    ...(Object.hasOwn(stored, 'relay') ? { relay: stored.relay } : {}),
    relayFault: stored.relayFault === true,
  };
}

module.exports = { normalizeStoredState };
