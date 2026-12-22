'use strict';
// The per-run record the stream reducers write into and `resultOf` reads
// from. It is created before any validation so an early rejection can still
// echo the caller's requested session handle and session rules.

const { createTrajectoryEmitter } = require('./trajectory.cjs');
const { captureSession } = require('./session.cjs');

function createRunState({ onTrajectory, now, resumeSessionId, sessionRules, onSession }) {
  const state = {
    text: '',
    model: null,
    assistantTexts: [],
    streamText: '',
    sawStreamEvent: false,
    assistantUsage: null,
    resultUsage: null,
    resultText: '',
    resultTexts: [],
    result: null,
    error: '',
    resultError: '',
    quota: false,
    // Trajectory bookkeeping: the emitter plus the per-run tool-use blocks seen
    // so far, keyed by stream block index, and the ids already reported, so a
    // non-partial assistant echo never repeats a tool the stream announced.
    trajectory: createTrajectoryEmitter({ onTrajectory, now }),
    sawStreamFrame: false,
    toolBlocks: new Map(),
    toolsSeen: new Set(),
    // id -> the announced tool_use block, so a user tool_result resolves the real name.
    toolById: new Map(),
    // ids whose grounded operation summary has already been published, so the
    // completed assistant message updates each tool at most once.
    toolSummarySeen: new Set(),
    // Native Claude session bookkeeping: the id discovered from the CLI plus
    // whether the caller already provided a valid one, which decides
    // new-vs-resumed and rejects a fork-on-resume.
    session: { id: null, requested: resumeSessionId, notified: false },
    sessionRules,
  };
  state.captureSession = rawId => captureSession(state, rawId, onSession);
  return state;
}

module.exports = { createRunState };
