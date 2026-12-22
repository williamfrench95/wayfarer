'use strict';

// Every size, count and time bound the chat enforces, plus the closed sets of accepted values.

const NATIVE_HISTORY_LIMIT = 50;
const MEMORY_FILE_NAME = 'memory.sqlite';

// Memory never overruns a provider turn: the compiled envelope is capped in estimated tokens, and
// the cap is on the whole envelope, not on one section of it.
const DEFAULT_MEMORY_TOKENS = 4000;

const MEMORY_OMISSION_SAMPLE = 8;
const PREFIX = '/dashboard/api/chat';
const BODY_LIMIT = 64 * 1024;
const TEXT_LIMIT = 16 * 1024;
const PROMPT_LIMIT = 96 * 1024;

// A prompt is built from whole messages: the newest PROMPT_MESSAGE_LIMIT of them, and only those
// that fit PROMPT_LIMIT characters together with the turn's own boilerplate. Room is reserved for
// the omission notice, so the notice lives inside the same cap instead of on top of it.
const PROMPT_MESSAGE_LIMIT = 40;

const OMITTED_NOTE_ALLOWANCE = 160;
const TITLE_LIMIT = 80;
const SESSION_HISTORY_LIMITS = Object.freeze({ roots: 500, children: 5000 });
const MESSAGE_LIMIT = 10000;
const HISTORY_LIMIT = 200;
const MAX_ACTIVE = 2;
const DEFAULT_TIMEOUT_MS = 1800000;
const MIN_TIMEOUT_MS = 1800000;
const MAX_TIMEOUT_MS = 7200000;
const STDOUT_CAP = 2 * 1024 * 1024;
const STDERR_CAP = 64 * 1024;
const DEFAULT_TITLE = 'New chat';
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const PROVIDERS = new Set(['auto', 'codex', 'claude', 'deepseek', 'agy', 'dsh']);
const PLANNING_TOKEN_BYTES = 32;
const PLANNING_PROMPT_LIMIT = 8000;

// A service_write body may carry a pull-request/merge-commit message up to the sibling schema's own
// 64 KiB bound, so the loopback planning request envelope is sized to hold that plus its JSON
// overhead. The two prompt tools are still bounded far below this by their own 8000-character limit.
const PLANNING_BODY_LIMIT = 128 * 1024;

const REVIEW_MAX_DELEGATIONS = 4; // Only reviewers, including the review invocation.
const NATIVE_WORKER_BUDGET = Object.freeze({ maxRequests: 64, maxCostUsd: 25, reserveUsd: 0.25 });
const PLANNING_CONCURRENCY = 2;

// The service calls (reads and writes) have their own allowance, separate from the Flash/AGY worker
// budget above: a Build turn may legitimately make more small, cheap service calls than it makes paid
// worker delegations. Both kinds still share the same concurrency ceiling.
const PLANNING_SERVICE_MAX = 24;

// The durable per-session write journal. It is deliberately small and bounded: when it is full, a
// new write is refused honestly rather than silently evicting an uncertain (in-progress/unknown)
// record that a later retry would need to see.
const SERVICE_WRITE_JOURNAL_LIMIT = 256;

// The exact write payload a service-write approval must show. A pull-request/merge-commit message is
// bounded here (well under the sibling's 64 KiB schema bound) so the persisted approval can carry it
// in full instead of presenting an invisible 400-character preview as if it were the whole write.
const SERVICE_APPROVAL_TEXT_LIMIT = 8192;

const SERVICE_APPROVAL_DETAIL_LIMITS = Object.freeze({ depthLimit: 6,
  textLimit: SERVICE_APPROVAL_TEXT_LIMIT, arrayLimit: 24, keyLimit: 32 });

// Cockpit projects, session metadata and interactive requests are all bounded: a persisted record
// never carries raw credentials, unbounded provider text or a blanket approval scope.
const PROJECT_LIMIT = 50;

const PROJECT_NAME_LIMIT = 60;
const INTERACTION_LIMIT = 20;
const INTERACTION_TEXT_LIMIT = 400;
const QUESTION_LIMIT = 12;
const OPTION_LIMIT = 12;
const ANSWER_LIMIT = 20;
const CHOICE_LIMIT = 80;
const ANSWER_VALUE_LIMIT = 200;
const MODES = new Set(['plan', 'build']);

// Mid-turn steering: a running interactive adapter may register a live control object through its
// `onControl(control)` seam, and an authenticated same-origin request may deliver one bounded user
// message into the turn that is currently running. The text cap, the idempotency-key shape, the
// per-turn queue bound and the bounded receipt window are the cockpit's own limits; the adapter
// owns the delivery mechanics (a provider-native acknowledgement or a provider-side queue).
const STEER_TEXT_LIMIT = 8000;

const STEER_QUEUE_LIMIT = 8;
const STEER_RECEIPT_LIMIT = 32;

// The ledger's four scopes, mirrored here so the route validates a scope before an external call.
const MEMORY_SCOPES = new Set(['global_preference', 'project_fact', 'session_state', 'provider_resume']);

const MEMORY_PROPOSAL_STATUSES = new Set(['pending', 'accepted', 'rejected']);
const MEMORY_PROVIDERS = new Set(['codex', 'claude', 'deepseek', 'agy', 'dsh']);

// A durable, bounded per-session receipt journal. When it is full a NEW id is refused rather than
// evicting an accepted id, because an evicted id would replay as a brand-new provider turn.
const REQUEST_RECEIPT_LIMIT = 1000;

module.exports = {
  NATIVE_HISTORY_LIMIT, MEMORY_FILE_NAME, DEFAULT_MEMORY_TOKENS, MEMORY_OMISSION_SAMPLE, PREFIX, BODY_LIMIT,
  TEXT_LIMIT, PROMPT_LIMIT, PROMPT_MESSAGE_LIMIT, OMITTED_NOTE_ALLOWANCE, TITLE_LIMIT,
  SESSION_HISTORY_LIMITS, MESSAGE_LIMIT, HISTORY_LIMIT, MAX_ACTIVE, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS, STDOUT_CAP, STDERR_CAP, DEFAULT_TITLE, EFFORTS, PROVIDERS, MODES, PLANNING_TOKEN_BYTES,
  PLANNING_PROMPT_LIMIT, PLANNING_BODY_LIMIT, REVIEW_MAX_DELEGATIONS, NATIVE_WORKER_BUDGET,
  PLANNING_CONCURRENCY, PLANNING_SERVICE_MAX, SERVICE_WRITE_JOURNAL_LIMIT, SERVICE_APPROVAL_TEXT_LIMIT,
  SERVICE_APPROVAL_DETAIL_LIMITS, PROJECT_LIMIT, PROJECT_NAME_LIMIT, INTERACTION_LIMIT,
  INTERACTION_TEXT_LIMIT, QUESTION_LIMIT, OPTION_LIMIT, ANSWER_LIMIT, CHOICE_LIMIT, ANSWER_VALUE_LIMIT,
  STEER_TEXT_LIMIT, STEER_QUEUE_LIMIT, STEER_RECEIPT_LIMIT, REQUEST_RECEIPT_LIMIT, MEMORY_SCOPES,
  MEMORY_PROPOSAL_STATUSES, MEMORY_PROVIDERS,
};
