// The one mutable view state every module renders from.

import { pendingJournal } from '../delivery/pending-records.js';
import { KEY_PROJECT, KEY_SESSION } from './constants.js';
import { recall } from './storage.js';

export const state = {
  capabilities: null,
  sessions: [],
  expandedSessions: Object.create(null),
  readPositions: Object.create(null),
  restorePosition: null,
  projects: [],
  activeProject: recall(KEY_PROJECT) || null,
  activeId: recall(KEY_SESSION) || null,
  session: null,
  pending: [],
  pendingHint: false,
  answerDrafts: {},
  interactionErrors: {},
  statusOverride: null,
  turn: null,
  partial: '',
  query: '',
  mode: 'plan',
  sending: false,
  submitting: {},
  /* Steering and normal-message submissions are kept per conversation so a
     switch, a reload or a retry after a network failure can never cross two
     conversations' requests or create a second write under a fresh id. Both
     maps are restored from the bounded browser journal at boot. */
  steering: pendingJournal.steering,
  pendingSend: pendingJournal.sends,
  /* Bumped whenever the conversation the reader is looking at changes, so an
     in-flight write can tell whether it still owns the view it started from. */
  viewGen: 0,
  authStale: false,
  unavailable: false,
  projectsSupported: false,
  lastError: '',
  lastEffective: null,
  listSeq: 0,
  openSeq: 0,
  listTimer: null,
  sessionTimer: null,
  listBusy: false,
  sessionBusy: false,
  openAbort: null,
  pollAbort: null,
  draftTimer: null,
  tickTimer: null,
  /* The selected trajectory and the native handoff are both per conversation;
     syncSessionScoped() clears them when the active id changes. */
  trajectoryFocus: null,
  /* The live-activity readout during a running turn: whether the reader
     expanded the bounded history, which reported-detail rows are open, and
     how far the history was scrolled. All three are keyed by turn id and kept
     on state, so a poll's rebuild restores exactly the reader's own view. */
  liveOpen: {},
  liveRowOpen: {},
  liveScroll: {},
  /* Which Context trajectory steps a reader has expanded, keyed by focus and
     step, so a live pane refresh does not fold them back up. */
  trajectorySteps: {},
  /* The one open rail row menu and the item focused inside it. Both survive
     the renderSessions() rebuild a poll or a search keystroke triggers. */
  rowMenuId: null,
  rowMenuFocus: 0,
  /* The inline project chooser inside that row menu, keyed by the session it
     is moving. It is menu-local: closing the menu forgets it. */
  rowMoveOpen: null,
  /* One in-flight project move at a time, so a double press cannot PATCH the
     same conversation twice. */
  moveBusy: false,
  handoff: {},
  handoffCopied: {},
  handoffError: {},
  handoffBusy: false,
  reclaimBusy: false,
  reclaimError: '',
  /* Subagent chats: the child list, the one child transcript shown inline,
     and the bounded delegate composer. All of it is per conversation. */
  children: null,
  childrenAt: 0,
  childrenBusy: false,
  childrenError: '',
  childrenUnsupported: false,
  childDetailId: null,
  childDetail: null,
  childPartial: '',
  childPending: [],
  childAbort: null,
  childBusy: false,
  childError: '',
  delegateText: '',
  delegateProvider: 'deepseek',
  delegating: false,
  delegateError: '',
  delegateNotice: '',
  /* Native history library: the rail view, the provider filter, and the one
     read-only transcript the reader shows. None of it is written to storage
     beyond the view, the provider and the selected reference. */
  view: 'wayfarer',
  nativeProvider: 'codex',
  /* Genuine sourceKinds filtering is a backend decision; this is only the
     reader's request to include internal sessions, Codex only and off by
     default. No title is ever inspected to decide what is internal. */
  nativeIncludeInternal: false,
  sideOpen: false,
  helpOpen: false,
  /* The bridge's next-turn history preview rides the detail envelope. It is
     kept with the conversation id it arrived for, so switching conversations
     can never show one conversation's counts under another. */
  contextPreview: null,
  nativeSessions: [],
  nativeNextCursor: null,
  nativeSource: '',
  nativeAvailable: true,
  nativeError: '',
  nativeBusy: false,
  nativeLoaded: false,
  nativeSeq: 0,
  nativeAbort: null,
  nativeDetailProvider: null,
  nativeDetailId: null,
  nativeDetail: null,
  nativeDetailSource: '',
  nativeDetailTruncated: false,
  nativeDetailError: '',
  nativeDetailBusy: false,
  nativeDetailSeq: 0,
  nativeDetailAbort: null,
  /* Memory inspector. The drawer is read-only until the operator opens it or
     presses Refresh, and read-only until one of the write controls is
     pressed: no timer, no boot call and no turn ever writes here. `sent` is
     kept with the conversation id it arrived for, so switching conversations
     can never show one conversation's turn report under another. */
  memoryOpen: false,
  memoryBusy: false,
  memorySeq: 0,
  memoryAt: 0,
  memoryNotice: '',
  memoryError: '',
  memoryUnavailable: false,
  memoryDraftError: '',
  memorySent: null,
  memoryRecords: null,
  memoryProposals: null,
  /* The ledger publishes a forgotten count, not a forgotten list, so this is
     the count /snapshot reported; null means "not read yet". */
  memoryForgottenTotal: null,
  /* Per action: the exact route this build did not answer, or the refusal it
     returned. Kept apart from the data so a section can say what happened
     instead of showing a stale list as if it were fresh. */
  memoryGap: {},
  memoryIssue: {},
  /* A new question announces itself exactly once: interactionCard is a pure
     render, so the dock keeps a plain record of which pending ids it has already
     shown and drops the record for anything no longer pending. */
  pendingSeen: {}
};
