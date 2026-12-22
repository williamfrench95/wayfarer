// Limits, storage keys and enumerations that more than one module needs.

/* The bridge caps ?limit at its own HISTORY_LIMIT of 200 and answers a larger
   value with 400 limit_invalid, which would block both open and poll. */
export const MESSAGE_RENDER_LIMIT = 200;
export const INTERACTION_LIMIT = 12;
export const QUESTION_LIMIT = 12;
export const OPTION_LIMIT = 12;
export const DRAFT_LIMIT = 8000;
export const ANSWER_TEXT_LIMIT = 200;

/* One compact chooser holds at most this many projects; the registry itself
   is never truncated, the list simply scrolls. */
export const PROJECT_MOVE_LIMIT = 40;
export const DRAFT_COUNT_LIMIT = 30;
export const REQUEST_TIMEOUT_MS = 15000;
export const POLL_BUSY_MS = 2000;
export const POLL_IDLE_MS = 6000;
export const POLL_HIDDEN_MS = 8000;
export const LIST_MS = 10000;
export const KEY_SESSION = 'wayfarer.session';
export const KEY_PROJECT = 'wayfarer.project';

/* Last worktree typed for a direct DSH turn. Remembered across sessions purely as a
   browser-local convenience (prefilled, always editable) so a repeat path is not retyped;
   the bridge itself trusts nothing about this value beyond the turn that actually names it. */
export const KEY_DSH_WORKTREE = 'wayfarer.dshWorktree';
export const KEY_DRAFTS = 'wayfarer.drafts';

/* Pending delivery journal. A submission that left this page without a
   definite outcome is remembered per conversation, so a reload or a
   navigation can never quietly turn one write into two. Bounded, and it
   carries only the idempotency id, the exact text and the target: no token,
   no transcript, no provider payload. */
export const KEY_PENDING = 'wayfarer.pending';
export const PENDING_LIMIT = 24;

/* The exact statuses the journal round-trips; anything else is dropped on
   restore rather than trusted. */
export const PENDING_STEER_STATUS = ['sending', 'waiting', 'unknown', 'accepted', 'queued', 'failed'];
export const PENDING_SEND_STATUS = ['sending', 'waiting', 'unknown', 'accepted', 'failed'];

/* Native history library. Only the view, the provider filter and the selected
   session reference are remembered; no transcript, title or message is ever
   written to browser storage. */
export const KEY_VIEW = 'wayfarer.view';
export const KEY_NATIVE_PROVIDER = 'wayfarer.nativeProvider';
export const KEY_NATIVE_REF = 'wayfarer.nativeRef';

/* The rail preference is layout only: it remembers whether this browser keeps
   the rail expanded, never a transcript, title or message. */
export const KEY_SIDE_OPEN = 'wayfarer.sideOpen';
export const NATIVE_LIMIT = 50;
export const NATIVE_PROVIDERS = ['codex', 'claude'];
export const MODES = ['plan', 'build'];

/* A permission card may carry a bounded structured payload. Its own key
   budget is generous enough that the trusted Build approval's concrete
   operation, target, refs, title, expected SHA and full PR body all render;
   the backend already bounds every one of those values. */
export const INTERACTION_FACT_LIMIT = 32;

/* The bridge accepts exactly these effort levels, and only from a manual Codex or
   Claude route. Auto is the empty value that omits the field entirely, so no route
   that cannot honour a level ever carries one. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const EFFORT_PROVIDERS = ['codex', 'claude'];

/* The dashboard memory ledger rides the conversation API's own prefix
   (cockpit-chat.cjs mounts it at {base}/memory), so one root, three GET
   segments and one POST segment per explicit verb are the whole contract.
   The bridge publishes no `sent` list route and no forgotten-row list: a
   turn's compiled-memory report travels on that conversation's activeTurn,
   and /snapshot carries the forgotten count. A backend rename is therefore
   an edit to this block and to the <meta name="wayfarer-memory"> fallback in
   wayfarer.html, and nothing else; the panel never composes a path of its
   own and never invents a route the bridge did not mount. */
export const MEMORY_META = 'wayfarer-memory';
export const MEMORY_ROOT = '/dashboard/api/chat/memory';
