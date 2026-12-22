'use strict';

const { scrubSecrets } = require('../../shared/redaction.cjs');
const relayModule = require('../cockpit-relay.cjs');
const { ChatError } = require('../core/errors.cjs');
const { MAX_ACTIVE, TEXT_LIMIT } = require('../core/limits.cjs');
const { requestIdentityOf, requestReceiptOf, textOf } = require('../core/values.cjs');

const UNUSABLE_SETTINGS = ['provider_unavailable', 'model_unavailable', 'provider_unknown', 'effort_unknown'];

/**
 * Start the recipient's turn for one relayed message. Only recipient-owned provider/model/effort are
 * reused, and relay never sets allowEdits. Settings that no longer work fall back to auto.
 */
async function startRelayedTurn(session, record, planningPort, { planner, starter }) {
  // Legacy sessions may have an assistant's requested settings but no saved preference yet.
  const last = [...session.messages].reverse().find(message => message.role === 'assistant' && message.requested);
  const settings = session.relaySettings || last?.requested || {};
  const base = { text: record.text, mode: session.mode || 'plan', clientRequestId: record.id };
  let body = { ...base, provider: settings.provider || 'auto', model: settings.model || null, effort: settings.effort || null };
  let planned;
  try { planned = await planner.plan(body); } catch (error) {
    if (!UNUSABLE_SETTINGS.includes(error.code)) throw error;
    body = { ...base, provider: 'auto' };
    planned = await planner.plan(body);
  }
  record.expectedIdentity = requestIdentityOf({ text: textOf(body.text, TEXT_LIMIT), requested: planned.requested,
    model: planned.model, effort: planned.effort, mode: planned.mode, allowEdits: planned.allowEdits });
  try { return await starter.start(session, body, { planningPort, relay: record }); }
  catch (error) { if (error instanceof ChatError) error.relayDefinite = true; throw error; }
}

/** Messages between main chats, delivered as ordinary turns of the recipient. */
function createChatRelay({ sessions, live, planner, starter }) {
  return relayModule.createRelay({
    state: sessions.state,
    persist: () => sessions.save(),
    closed: () => live.closing,
    scrub: scrubSecrets,
    busy: session => !!session.activeTurn || live.running.size >= MAX_ACTIVE,
    receiptFor: (session, id) => {
      const accepted = session ? requestReceiptOf(session, id) : null;
      const record = sessions.state.relay.find(entry => entry.id === id);
      // A coincidental/malicious clientRequestId collision is not proof of relay delivery.
      return accepted && record?.expectedIdentity === accepted.identity ? accepted : null;
    },
    start: (session, record, planningPort) => startRelayedTurn(session, record, planningPort, { planner, starter }),
  });
}

module.exports = { createChatRelay };
