'use strict';

// Turning the last outcome of a turn into its stored assistant message.

const crypto = require('node:crypto');
const { publicAttemptEntry } = require('../core/activity.cjs');
const { validateSteeringPositions } = require('../core/steering-records.cjs');

const finishTurn = (session, turn, outcome, provider, model) => {
  // A failed interactive turn with no partial text must not persist a blank assistant bubble: the
  // sanitized diagnostic is the fallback content. Genuine partial text always wins, a cancelled
  // turn keeps the empty content it always had, and the fallback message is flagged synthetic so
  // the error notice stays out of the provider conversation the next turn replays.
  const cancelled = outcome.kind === 'cancelled' || outcome.status === 'cancelled';
  const streamed = !outcome.text && !cancelled && typeof turn.partialText === 'string' ? turn.partialText : '';
  const fallback = !outcome.text && !streamed && outcome.diagnostic && !cancelled && outcome.partial !== true
    ? outcome.diagnostic.message : '';
  const emptyNotice = provider === 'deepseek' && !cancelled && !outcome.text && !streamed && !fallback
    ? 'Direct DeepSeek returned no text. This text-only provider has no tool runtime; select Codex/Claude or DSH for agent work.' : '';
  const message = { id: crypto.randomUUID(), role: 'assistant', turnId: turn.id, content: outcome.text || streamed || fallback || emptyNotice,
    createdAt: Date.now(), provider, model, requested: { provider: turn.requestedProvider, model: turn.requestedModel },
    routing: turn.routingReason || null,
    trajectory: turn.trajectory.map(publicAttemptEntry) };
  validateSteeringPositions(session, turn.id, message.content);
  if (fallback || emptyNotice) message.synthetic = true;
  // A Plan/Build turn keeps its mode on the stored message; a legacy turn has no such field.
  if (turn.mode) { message.mode = turn.mode; message.projectId = session.projectId || null; }
  session.messages.push(message);

  turn.status = outcome.status;
};

module.exports = { finishTurn };
