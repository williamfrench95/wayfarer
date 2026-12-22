'use strict';
// Compaction diagnostics for the selective bridge. Pure, dependency-free and
// side-effect free: every export is a function of its arguments, and no export
// rewrites a request body, moves a request between providers or buffers a
// response beyond a fixed budget.
//
// Ground truth this encodes (tools/compaction/REPORT.md in the audit worktree):
//   * Codex `core\src\compact_remote_v2.rs` counts compaction output items in
//     the response stream and fails with "remote compaction v2 expected exactly
//     one compaction output item, got N output items" when N != 1.
//   * Codex marks the request with `x-codex-turn-metadata`, whose
//     `request_kind` is one of review|compact|memory_consolidation|turn|
//     prewarm|memory|thread_spawn, and it uses the dedicated
//     `/responses/compact` endpoint.
//   * The compaction output item is a `ResponseItem` whose tag is one of
//     `compaction`, `compaction_trigger`, `context_compaction`,
//     `compaction_summary`.
//
// Why there is no routing override here:
//   * Only the official Codex backend is evidence-verified to emit that item.
//   * Routing a vendor turn's compaction to the Codex backend would send the
//     vendor model name to Codex (the native model is unknown), and the opaque
//     item that comes back has no proven continuation on the vendor provider.
//   * So `nativeOverride` is refused as a configuration instead of being
//     implemented speculatively.
//
// Confirmed 2026-09-15 against openai/codex `core/src/compact_remote_v2.rs`
// (main branch): the check is unconditional across every provider and model,
// and it rides the ordinary streaming call the client already uses for a
// ordinary turn (`client_session.stream(...)`) with a compiled prompt asking
// for exactly one `ResponseItem::Compaction` item back — there is no separate
// request_kind header or dedicated path in that code path, so this bridge's
// existing `/responses/compact` provider guard (below, `endpoint_not_supported
// _by_provider`) does not cover it: the request looks like an ordinary
// `/responses` call and is forwarded to DeepSeek like any other. DeepSeek
// answers normally (its own output items, none tagged `Compaction`, because it
// has no notion of that OpenAI-only wire type), and Codex's own client-side
// counter throws `remote compaction v2 expected exactly one compaction output
// item, got 0 from N output items` — a client-side failure this bridge cannot
// see coming or intercept; there is no hook between "DeepSeek answered 200"
// and Codex's own parsing of that answer.
//
// The only lever this project has is `catalog/codex-models.json`: Codex
// decides when to trigger this compaction from the model's declared
// `context_window` (at `effective_context_window_percent`), so an
// artificially small declared window (deepseek-flash was capped at 262144
// instead of its real 1,048,576 per api-docs.deepseek.com/quick_start/pricing)
// makes this crash roughly 4x more frequent than the real 1M-token context
// warrants. Declaring the true window does not make Codex's compaction work
// against DeepSeek — nothing can, short of an OpenAI-shaped compaction reply —
// it only pushes the trigger point out to where it actually belongs. The same
// crash is reachable, less often, on any non-OpenAI route once the real
// window fills, including the model = agent facades (claude-code, dsh,
// agy-research in cockpit-model-agents.cjs), which are equally unable to
// produce a `ResponseItem::Compaction`. There is no safe recovery inside the
// same Codex thread once this fires: per the prior operational guidance
// (docs/PLAN.md's inherited Orchestration policy), never retry the same
// worker on this exact error — treat it like a dead thread, recover whatever
// work was already verified, and continue in a fresh thread or hand the rest
// to DSH (which runs its own tool loop, never Codex's compaction machinery).

/** ResponseItem tags Codex accepts as "a compaction output item". */
const COMPACTION_ITEM_TYPES = Object.freeze([
  'compaction',
  'compaction_trigger',
  'context_compaction',
  'compaction_summary'
]);

/** `request_kind` values carried by x-codex-turn-metadata. */
const CODEX_REQUEST_KINDS = Object.freeze([
  'review', 'compact', 'memory_consolidation', 'turn', 'prewarm', 'memory', 'thread_spawn'
]);

const CODEX_TURN_METADATA_HEADER = 'x-codex-turn-metadata';

/** Literal prefix of Claude's client-side compaction instruction. */
const CLAUDE_COMPACTION_PROMPT_MARKER =
  'Your task is to create a detailed summary of the conversation so far';

/**
 * Providers with evidence that they emit the Codex compaction output item.
 * This is a label for what is known, never a routing permission: nothing here
 * moves a request to another provider.
 */
const NATIVE_COMPACTION_PROVIDERS = Object.freeze(['openai']);

/** Default observer budget. Bounded on purpose; oversized frames are dropped. */
const DEFAULT_MAX_OBSERVED_BYTES = 262144;

/**
 * Policy keys that would change request routing or shape. All of them are
 * unsupported, so the bridge refuses the configuration instead of shipping a
 * behavior with no proof behind it.
 */
const UNSUPPORTED_POLICY_KEYS = Object.freeze([
  'nativeOverride',
  'nativeProvider',
  'nativeModel',
  'continuationProven',
  'compactionEffort',
  'maxOutputTokens',
  'shapeClaude'
]);

/** The only accepted policy: observe and pass through, never reroute or reshape. */
const DEFAULT_POLICY = Object.freeze({ nativeOverride: false });

class CompactionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'CompactionError';
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Configuration gate
// ---------------------------------------------------------------------------

/**
 * Accept only the pass-through default. Any attempt to enable a native override
 * (or any other routing/shaping knob) is refused here, at bridge construction,
 * with a typed reason - never silently ignored and never partially applied.
 */
function normalizePolicy(policy) {
  if (policy === undefined || policy === null) return DEFAULT_POLICY;
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new CompactionError(500, 'compaction_policy_invalid', 'compactionPolicy must be an object.');
  }
  const offending = UNSUPPORTED_POLICY_KEYS.filter(key => {
    const value = policy[key];
    return value !== undefined && value !== null && value !== false;
  });
  if (offending.length) {
    throw new CompactionError(501, 'compaction_override_unsupported',
      'Unsupported compaction configuration (' + offending.join(', ') + '). This bridge forwards compaction '
      + 'requests unchanged: only the Codex backend is verified to emit the compaction output item, a vendor '
      + 'model must never be sent to it, and an opaque compacted payload has no proven continuation on a vendor '
      + 'provider. Remove the option to run the pass-through default.');
  }
  return DEFAULT_POLICY;
}

// ---------------------------------------------------------------------------
// Classification - a dedicated endpoint decision, never a prompt guess
// ---------------------------------------------------------------------------

function parseTurnMetadata(headers) {
  const raw = headers ? headers[CODEX_TURN_METADATA_HEADER] : null;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function lastClaudeUserText(body) {
  if (!body || !Array.isArray(body.messages)) return '';
  for (let i = body.messages.length - 1; i >= 0; i--) {
    const message = body.messages[i];
    if (!message || message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content
      .filter(part => part && part.type === 'text')
      .map(part => part.text || '')
      .join('\n');
  }
  return '';
}

/**
 * Decide whether a request is a compaction request, and under which protocol.
 * Signals are structural (path, protocol header, protocol marker), never a
 * heuristic read of free-form prompt text.
 */
function classifyCompaction(request) {
  const { method = 'POST', path = '', headers = {}, body = null } = request || {};
  const suffix = String(path).replace(/^\/v1(?=\/)/, '').replace(/\?.*$/, '');
  const none = { isCompaction: false, client: null, protocol: null, requestKind: null, signal: null };
  if (method !== 'POST') return none;

  if (suffix === '/responses/compact') {
    return { isCompaction: true, client: 'codex', protocol: 'responses_compact', requestKind: 'compact', signal: 'path' };
  }

  const metadata = parseTurnMetadata(headers);
  if (metadata && CODEX_REQUEST_KINDS.includes(metadata.request_kind)) {
    if (metadata.request_kind === 'compact') {
      return {
        isCompaction: true,
        client: 'codex',
        protocol: 'responses_compaction_v2',
        requestKind: 'compact',
        signal: 'turn_metadata'
      };
    }
    return Object.assign({}, none, { requestKind: metadata.request_kind });
  }

  if (suffix === '/messages' && lastClaudeUserText(body).trimStart().startsWith(CLAUDE_COMPACTION_PROMPT_MARKER)) {
    return { isCompaction: true, client: 'claude', protocol: 'client_side_summary', requestKind: 'compact', signal: 'prompt_marker' };
  }
  return none;
}

/**
 * Describe what will happen to a compaction request. The answer is always the
 * unchanged route and the unchanged body; `nativeContract` reports only whether
 * that provider is evidence-verified to emit the compaction output item, and
 * the response observer records what actually arrived.
 */
function planCompaction(classification, route) {
  const model = route && route.model === undefined ? null : (route ? route.model : null);
  if (!classification || !classification.isCompaction) {
    return { action: 'not_compaction', provider: route ? route.provider : null, model, nativeContract: false,
      observable: false, reason: 'not a compaction request' };
  }
  if (classification.client === 'claude') {
    // Claude summarizes with an ordinary completion whose final user turn opens
    // with its own marker: there is no output-item contract to diagnose, so no
    // compaction observer is attached and no Codex failure is implied.
    return { action: 'passthrough', provider: route.provider, model, nativeContract: false, observable: false,
      reason: 'Claude compaction is client side and has no compaction output-item contract' };
  }
  const nativeContract = NATIVE_COMPACTION_PROVIDERS.includes(route.provider);
  return {
    action: 'passthrough',
    provider: route.provider,
    model,
    nativeContract,
    observable: true,
    reason: nativeContract
      ? 'the upstream provider is evidence-verified to emit the compaction output item'
      : route.provider + ' is not verified to emit the compaction output item; the request is forwarded '
        + 'unchanged and the response is diagnosed'
  };
}

// ---------------------------------------------------------------------------
// Response observation - byte preserving, bounded, content free
// ---------------------------------------------------------------------------

function isCompactionItem(item) {
  return !!item && typeof item === 'object' && COMPACTION_ITEM_TYPES.includes(item.type);
}

function diagnose(audit, plan) {
  if (audit.opaque) {
    return { ok: null, observed: false, code: 'compaction_not_observed',
      message: 'The response body was compressed or not an event stream, so compaction output items could not be observed.' };
  }
  if (audit.truncated) {
    return { ok: null, observed: false, code: 'compaction_not_observed',
      message: 'The response exceeded the observer budget, so compaction output items were only partially observed.' };
  }
  if (audit.failed) {
    return { ok: false, observed: true, code: 'compaction_response_failed',
      message: 'Upstream reported response.failed during compaction.' };
  }
  if (audit.compactionItems === 0) {
    if (!audit.completed) {
      return { ok: false, observed: true, code: 'compaction_stream_incomplete',
        message: 'Upstream closed before response.completed during compaction.' };
    }
    return { ok: false, observed: true, code: 'compaction_output_missing',
      message: 'Upstream (' + ((plan && plan.provider) || 'unknown') + ') returned ' + audit.outputItems
        + ' output items and no compaction output item; that provider does not implement the compaction output-item contract.' };
  }
  if (audit.compactionItems > 1) {
    return { ok: false, observed: true, code: 'compaction_output_ambiguous',
      message: 'Upstream emitted ' + audit.compactionItems + ' compaction output items; exactly one is required.' };
  }
  // Exactly one compaction item: the contract is satisfied only when the stream
  // also ended with response.completed and never reported response.failed.
  if (!audit.completed) {
    return { ok: false, observed: true, code: 'compaction_stream_incomplete',
      message: 'Upstream sent a compaction output item but closed before response.completed.' };
  }
  return { ok: true, observed: true, code: null, message: null };
}

/**
 * Build the pass-through observer stage plus its final report. The Transform
 * hands every byte to the next stage untouched; only event frames are counted,
 * within a fixed byte budget, and no frame content is ever logged.
 */
function createCompactionObserver(settings) {
  const config = settings || {};
  const plan = config.plan || null;
  const contentType = typeof config.contentType === 'string' ? config.contentType : '';
  const contentEncoding = typeof config.contentEncoding === 'string' ? config.contentEncoding : null;
  const budget = Number.isSafeInteger(config.maxBytes) && config.maxBytes > 0 ? config.maxBytes : DEFAULT_MAX_OBSERVED_BYTES;
  const { Transform } = require('node:stream');
  const { StringDecoder } = require('node:string_decoder');
  const opaque = (contentEncoding !== null && contentEncoding !== 'identity') || !/text\/event-stream/i.test(contentType);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let truncated = false;
  let bytes = 0;
  let compactionItems = 0;
  let outputItems = 0;
  let completed = false;
  let failed = false;

  const consume = frame => {
    const payload = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim()).join('');
    if (!payload || payload === '[DONE]') return;
    let event;
    try { event = JSON.parse(payload); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'response.completed') completed = true;
    if (event.type === 'response.failed') failed = true;
    if (event.type === 'response.output_item.done' && event.item) {
      outputItems++;
      if (isCompactionItem(event.item)) compactionItems++;
      return;
    }
    // Some deployments only send the terminal event; trust it only when no item streamed.
    if (event.type === 'response.completed' && event.response && Array.isArray(event.response.output) && outputItems === 0) {
      for (const entry of event.response.output) {
        outputItems++;
        if (isCompactionItem(entry)) compactionItems++;
      }
    }
  };

  const drain = () => {
    for (;;) {
      const boundary = pending.search(/\r?\n\r?\n/);
      if (boundary < 0) return;
      const width = pending.slice(boundary).startsWith('\r\n') ? 4 : 2;
      consume(pending.slice(0, boundary));
      pending = pending.slice(boundary + width);
    }
  };

  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (!opaque) {
        pending += decoder.write(chunk);
        drain();
        // Bound memory by abandoning the oversized frame in flight; the bytes
        // still reach the client and the report says the observation is partial.
        if (pending.length > budget) { pending = ''; truncated = true; }
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (!opaque && !truncated) {
        pending += decoder.end();
        if (pending.trim()) consume(pending);
      }
      pending = '';
      callback();
    }
  });

  return {
    transform,
    finish() {
      const audit = Object.freeze({
        bytes,
        opaque,
        truncated,
        compactionItems,
        outputItems,
        completed,
        failed,
        satisfiesCodexV2: !opaque && !truncated && !failed && completed && compactionItems === 1
      });
      return Object.freeze({ audit, diagnosis: Object.freeze(diagnose(audit, plan)) });
    }
  };
}

module.exports = {
  COMPACTION_ITEM_TYPES,
  CODEX_REQUEST_KINDS,
  CODEX_TURN_METADATA_HEADER,
  CLAUDE_COMPACTION_PROMPT_MARKER,
  NATIVE_COMPACTION_PROVIDERS,
  DEFAULT_MAX_OBSERVED_BYTES,
  UNSUPPORTED_POLICY_KEYS,
  DEFAULT_POLICY,
  CompactionError,
  normalizePolicy,
  classifyCompaction,
  planCompaction,
  isCompactionItem,
  createCompactionObserver
};
