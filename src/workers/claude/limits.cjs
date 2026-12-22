'use strict';
// Size and enumeration limits for adapter input, plus the SDK permission-mode
// mapping. Centralised so every validator and the facade agree on one number.

// The cockpit speaks `plan`/`build`; the SDK speaks `plan`/`default`. `default`
// stays accepted as a caller alias so the older cockpit UI keeps working.
const MODE_TO_PERMISSION = Object.freeze({ plan: 'plan', build: 'default', default: 'default' });
const ALLOWED_MODES = new Set(Object.keys(MODE_TO_PERMISSION));
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const PROMPT_LIMIT = 256 * 1024;
const TEXT_LIMIT = 64 * 1024;
const ERROR_LIMIT = 2048;

// Active-run steering bounds. A steering message is chat-sized input admitted
// into the live stream, so it is deliberately much smaller than PROMPT_LIMIT.
const STEER_TEXT_LIMIT = 8000;
const STEER_ID_LIMIT = 128;

// Teardown bound for the owned SDK iterator. A `return()` that never settles
// (an iterable parked on a pending await) must not park an already-decided turn.
const ITERATOR_CLOSE_FALLBACK_MS = 2000;

module.exports = {
  MODE_TO_PERMISSION, ALLOWED_MODES, ALLOWED_EFFORTS, PROMPT_LIMIT, TEXT_LIMIT, ERROR_LIMIT, STEER_TEXT_LIMIT,
  STEER_ID_LIMIT, ITERATOR_CLOSE_FALLBACK_MS,
};
