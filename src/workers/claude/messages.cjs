'use strict';
// Reduces each SDK stream message into the per-run state. One handler per
// message type; `processMessage` only routes, so a new message type is a new
// handler rather than another branch in a long function.

const { isObject } = require('../../shared/validate.cjs');
const { ERROR_LIMIT, TEXT_LIMIT } = require('./limits.cjs');
const { assistantText, cleanText, contentBlocks, safeOnText, streamDeltaText } = require('./text.cjs');
const { CREDITS_SUMMARY, RATE_LIMIT_REJECTED, normalizeProviderUsage, normalizeUsage } = require('./usage.cjs');
const { isPlanningMcpTool } = require('./tools.cjs');
const { toolOperationSummary } = require('./trajectory.cjs');
const { trackStreamEvent, trackToolResults } = require('./tool-tracking.cjs');
const { modelFromResult } = require('./results.cjs');

async function handleInit(message, state) {
  await state.captureSession?.(message.session_id ?? message.sessionId);
  if (typeof message.model === 'string' && message.model) state.model = state.model || message.model;
}

function handleStreamEvent(message, state, onText) {
  trackStreamEvent(message, state);
  const text = streamDeltaText(message);
  if (text) {
    state.sawStreamEvent = true;
    state.streamText = (state.streamText + text).slice(0, TEXT_LIMIT);
    safeOnText(onText, text);
  }
}

/**
 * Report one `tool_use` block of a completed assistant message. A tool not yet
 * seen is reported once by id; a tool the stream already announced gets one
 * grounded metadata update carrying the short operation label, never a second
 * call and never a fabricated completion. The matching `end` always comes from
 * the real user `tool_result`.
 */
function reportToolUse(block, state) {
  const tool = { name: block.name, id: block.id };
  const key = typeof tool.id === 'string' && tool.id ? tool.id : null;
  const alreadySeen = key !== null && state.toolsSeen.has(key);
  if (key) {
    state.toolsSeen.add(tool.id);
    state.toolById.set(tool.id, tool);
  }
  const summary = state.nativeProfile ? null : toolOperationSummary(block.name, block);
  const toolModel = isPlanningMcpTool(tool.name) ? null : state.model;
  if (!alreadySeen) {
    state.trajectory.event('tool', { model: toolModel, tool: { ...tool, status: 'start' }, summary });
    if (key && summary) state.toolSummarySeen.add(key);
    return;
  }
  // A grounded metadata update: same tool id, no start/end transition.
  if (summary && key && !state.toolSummarySeen.has(key)) {
    state.toolSummarySeen.add(key);
    state.trajectory.event('tool', { model: toolModel, tool, summary });
  }
}

/** The completed assistant message is where a tool's full input is known (a streaming block start often arrives with `input: {}`). */
function reportAssistantTools(message, state) {
  if (!state.trajectory?.enabled) return;
  if (!state.sawStreamFrame) state.trajectory.event('thinking', { model: state.model });
  for (const block of contentBlocks(message)) {
    if (!block || block.type !== 'tool_use') continue;
    reportToolUse(block, state);
  }
}

function handleAssistant(message, state, onText) {
  const text = assistantText(message);
  if (text) {
    state.assistantTexts.push(text.slice(0, TEXT_LIMIT));
    if (!state.sawStreamEvent) safeOnText(onText, text);
  }
  const model = message?.message?.model || message?.model;
  if (typeof model === 'string' && model) state.model = model;
  const usage = normalizeUsage(message?.message?.usage || message?.usage);
  if (usage) state.assistantUsage = usage;
  if (message.is_error === true || message.error) {
    state.error = cleanText(message.error?.message || message.error || message.result, ERROR_LIMIT);
  }
  reportAssistantTools(message, state);
}

function handleRateLimitEvent(message, state) {
  const info = isObject(message.rate_limit_info) ? message.rate_limit_info : {};
  const status = String(info.status ?? message.status ?? '');
  // A rejected status is a quota failure, but an `allowed` / `allowed_warning` status is the SDK
  // telling us the turn is still being served. Keep the flag live rather than sticky: a later
  // allowance clears an earlier rejection so a subsequent successful result is not failed.
  state.quota = RATE_LIMIT_REJECTED.test(status);
  // Per-turn billing evidence: a normalized `running` activity event carrying the bounded
  // `providerUsage` record. The paid-credit label is surfaced ONLY when the SDK explicitly says
  // credits are in use; the metadata itself is published on every event so the cockpit can keep
  // the latest status even when the row later scrolls out of the activity ring.
  const providerUsage = normalizeProviderUsage(info);
  if (providerUsage && state.trajectory?.enabled) {
    state.trajectory.event('running', {
      model: state.model,
      providerUsage,
      summary: providerUsage.usageMode === 'credits' ? CREDITS_SUMMARY : null,
    });
  }
}

async function handleResult(message, state) {
  state.result = message;
  await state.captureSession?.(message.session_id ?? message.sessionId);
  if (typeof message.result === 'string') {
    state.resultText = message.result.slice(0, TEXT_LIMIT);
    // One entry per native round. A steered run can settle several rounds, and
    // the SDK may merge several queued messages into one of them.
    state.resultTexts.push(state.resultText);
  }
  state.resultUsage = normalizeUsage(message.usage) || state.resultUsage;
  const model = modelFromResult(message);
  if (model && !state.model) state.model = model;
  if (message.subtype === 'error_max_budget_usd') state.quota = true;
  if (message.is_error === true || String(message.subtype || '').startsWith('error')) {
    state.resultError = cleanText(
      [message.result, message.error?.message, Array.isArray(message.errors) ? message.errors.join(' ') : '']
        .filter(Boolean).join(' '),
      ERROR_LIMIT,
    );
  }
}

function handleError(message, state) {
  state.error = cleanText(message.error?.message || message.message || message.error || 'Claude SDK error', ERROR_LIMIT);
}

async function processMessage(message, state, onText) {
  if (!isObject(message)) return;
  // Liveness tick before this message's own phase. A quiet stretch between SDK
  // messages (a long tool run, a slow turn) still publishes a bounded
  // `running` heartbeat, and because it is driven by arriving frames rather
  // than a timer it can never keep the run alive.
  state.trajectory?.heartbeat?.(state.model);

  switch (message.type) {
    case 'system':
      if (message.subtype === 'init') await handleInit(message, state);
      return;
    case 'stream_event':
      handleStreamEvent(message, state, onText);
      return;
    case 'user':
      // The SDK delivers a tool's real completion as a user message carrying a
      // `tool_result` block. This is the completion signal, not `content_block_stop`.
      trackToolResults(message, state);
      return;
    case 'assistant':
      handleAssistant(message, state, onText);
      return;
    case 'rate_limit_event':
      handleRateLimitEvent(message, state);
      return;
    case 'result':
      await handleResult(message, state);
      return;
    case 'error':
      handleError(message, state);
      return;
    default:
  }
}

module.exports = { processMessage };
