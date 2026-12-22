'use strict';

// Parsing what provider CLIs print: text, usage, model and quota signals.

const { TEXT_LIMIT } = require('./limits.cjs');

const QUOTA_SIGNAL = /quota|rate.?limit|usage limit|too many requests|\b429\b/i;
const REJECT_SIGNAL = /unauthor|authenticat|invalid api key|api key|forbidden|not permitted|permission|\b401\b|\b403\b|invalid model|model not found|unknown model|unsupported model|\b404\b/i;

function tokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const pick = keys => {
    for (const key of keys) if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) return usage[key];
    return null;
  };
  const input = pick(['input_tokens', 'prompt_tokens']);
  const output = pick(['output_tokens', 'completion_tokens']);
  if (input === null && output === null) return null;
  return { input, output, cached: pick(['cached_tokens', 'cache_read_input_tokens', 'cache_read_tokens', 'prompt_cache_hit_tokens']), total: (input ?? 0) + (output ?? 0) };
}

/**
 * The model a run really used, with an explicit precedence: the assistant message's own model
 * outranks a bare top-level model, and `modelUsage` is only a last-resort fallback when a single
 * entry is unambiguous. The real Claude CLI lists an auxiliary Haiku beside the main model in its
 * final `modelUsage`, so the first dictionary key must never silently replace the assistant model.
 */
function agyTokens(usage) {
  const normalized = tokensOf(usage);
  if (!normalized) return null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  return { ...normalized, total: count(usage.total_tokens) ?? normalized.total,
    thinking: count(usage.thinking_tokens) };
}

function agyUsageRecord(model, usage, id, at) {
  return { provider: 'agy', id, at, value: { model, conversation_id: id, usage: {
    input_tokens: usage.input, output_tokens: usage.output, cache_read_tokens: usage.cached,
    total_tokens: usage.total, thinking_tokens: usage.thinking ?? null } } };
}

function modelOf(value) {
  if (value.message && typeof value.message.model === 'string' && value.message.model) return { model: value.message.model, priority: 3 };
  if (typeof value.model === 'string' && value.model) return { model: value.model, priority: 2 };
  if (value.modelUsage && typeof value.modelUsage === 'object') {
    const keys = Object.keys(value.modelUsage);
    if (keys.length === 1 && keys[0]) return { model: keys[0], priority: 1 };
  }
  return null;
}

/**
 * A Claude `rate_limit_event` is advisory until it reports a real rejection: `allowed` and
 * `allowed_warning` (including a high seven-day or overage utilization) are informational and must
 * never fail an otherwise successful turn.
 */
const RATE_LIMIT_REJECTED = /reject|denied|deny|blocked|exceeded|exhausted|over.?limit|limit.?reached|rate.?limited|no.?quota/i;

function rateLimitRejected(value) {
  const info = value.rate_limit_info && typeof value.rate_limit_info === 'object' ? value.rate_limit_info : {};
  const status = info.status ?? value.status ?? null;
  return typeof status === 'string' && RATE_LIMIT_REJECTED.test(status);
}

/** The AGY CLI reports its answer in `response`, with `result`/`text` kept as older aliases. */
function agyText(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  for (const field of ['response', 'result', 'text']) {
    if (typeof parsed[field] === 'string' && parsed[field].trim()) return parsed[field];
  }
  return '';
}

/** AGY lists the actions its sandbox refused; a turn with denials is never reported as success. */
function agyDenied(parsed) {
  const denied = parsed && typeof parsed === 'object' ? parsed.denied_actions : null;
  if (Array.isArray(denied)) return denied.length > 0;
  if (typeof denied === 'string') return denied.trim().length > 0;
  if (denied && typeof denied === 'object') return Object.keys(denied).length > 0;
  return denied === true;
}

/** Actual assistant text only: agent messages and Claude assistant blocks. */
function messageText(value) {
  if (value.item && value.item.type === 'agent_message' && typeof value.item.text === 'string') return value.item.text;
  const content = value.message && Array.isArray(value.message.content) ? value.message.content : null;
  if (!content) return '';
  let text = '';
  for (const block of content) if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  return text;
}

/** Fold one stdout JSON event into the running attempt. Unparsable lines are ignored. */
function scan(value, acc, depth) {
  if (!value || typeof value !== 'object' || depth > 4) return;
  const kind = `${value.type || ''} ${value.subtype || ''}`;
  const responseId = value.id || value.response?.id;
  if (typeof responseId === 'string' && responseId) acc.responseId = responseId;
  // Only a genuine rate-limit rejection is a quota failure; an advisory event is informational.
  if (/rate.?limit/i.test(kind)) { if (rateLimitRejected(value)) acc.quota = true; }
  else if (/quota|usage.?limit/i.test(kind)) acc.quota = true;
  if (value.is_error === true || /error|failed|failure/i.test(kind)) {
    for (const part of [value.result, value.error?.message, typeof value.error === 'string' ? value.error : null]) {
      if (typeof part === 'string' && part) acc.error = (acc.error + ' ' + part).slice(-2048);
    }
    return;
  }
  if (typeof value.result === 'string' && value.result) acc.result = value.result.slice(0, TEXT_LIMIT);
  const text = messageText(value);
  if (text) acc.text = (acc.text + text).slice(0, TEXT_LIMIT);
  const usage = tokensOf(value.usage || value.message?.usage || value.response?.usage);
  if (usage) acc.usage = usage;
  // Only a stronger source may replace the recorded model, so the final event's modelUsage can
  // never rewrite the assistant's own model with an auxiliary entry.
  const model = modelOf(value);
  if (model && model.priority > (acc.modelPriority || 0)) { acc.model = model.model; acc.modelPriority = model.priority; }
}

function harvest(line, acc) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let value;
  try { value = JSON.parse(trimmed); } catch { return; }
  scan(value, acc, 0);
}

function classify(text, quotaFlag) {
  if (REJECT_SIGNAL.test(text)) return 'rejected';
  if (quotaFlag || QUOTA_SIGNAL.test(text)) return 'quota';
  return 'error';
}

function buildArgs(provider, plan) {
  if (provider === 'codex') return ['--ask-for-approval', 'never', 'exec', '-', '--model', plan.model,
    '--ignore-user-config', '--sandbox', plan.allowEdits ? 'workspace-write' : 'read-only', '--ephemeral', '--json'];
  const args = ['-p', '--model', plan.model, '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', '', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'];
  if (plan.effort) args.push('--effort', plan.effort);
  return args;
}

module.exports = { tokensOf, agyTokens, agyUsageRecord, agyText, agyDenied, harvest, classify, buildArgs };
