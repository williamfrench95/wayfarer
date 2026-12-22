'use strict';

// Prompt boilerplate and the bounded transcript rendering. Text only: no session is read here.

const { OMITTED_NOTE_ALLOWANCE, PROMPT_LIMIT, PROMPT_MESSAGE_LIMIT } = require('./limits.cjs');

// The budget is honest about its unit: characters, never a claimed token count.
const CONTEXT_CAVEAT = 'Character budget only. The provider may compact or drop its own context '
  + 'independently of what the cockpit sends.';

const AGY_PREAMBLE = 'Public research only. Do not read local files, do not use local configuration, and do not run or delegate to other agents. Cite public sources.\n\nUser query: ';

const REVIEW_PREFIX = ['Role: read-only verification. Audit only the material provided in this conversation.',
  'This is a single turn: do not use tools, do not run commands, and do not spawn or delegate to other agents.',
  'Do not claim to have inspected any repository, file, log or environment that was not provided.',
  'Report findings, the evidence for each, and any uncertainty.'].join(' ') + '\n\n';

// The Claude review-role variant. The explicit `spawn Opus` entry path is still a routed read-only
// review, but the parent hands it the two owned read-only helpers (flash_inspect / agy_research), so
// the reviewer prefix must name exactly those two and must NOT carry a blanket "do not delegate"
// rule that contradicts the seam it was given. It keeps the independent-verdict requirement.
const REVIEW_HELPER_PREFIX = ['Role: read-only verification. Audit only the material provided in this conversation.',
  'The two provided helpers are the only exception to doing this yourself: you may call flash_inspect',
  'for a bounded read-only inspection of this worktree, and agy_research for bounded public research.',
  'They are leaf helpers: they cannot delegate, they cannot edit or run anything, and you may not ask',
  'for any other tool, agent, chat or worker. Do not claim to have inspected any repository, file, log',
  'or environment that was not provided or returned by a helper. Reach your own independent verdict',
  'from the material and the helper evidence, do not adopt a helper conclusion you cannot support, and',
  'report findings, the evidence for each, and any uncertainty.'].join(' ') + '\n\n';

// Every cockpit turn is a leaf job: the installed CLIs must never recurse into other
// agents, and an explicit review role still sees only the material already in the session.
const LEAF_PREFIX = 'Do not spawn, delegate to, or invoke any other agent, subagent or worker; complete this turn yourself.\n\n';

// A top-level turn is no longer forbidden to delegate: it owns the read-only planning tools, so it
// may hand bounded inspection or research to Flash or AGY. It must still never spawn a nested chat
// of its own or reach a provider directly. Subagent children keep the strict leaf rule above, so
// the one-level delegation rule holds: a parent may delegate, a child may not.
const DELEGATE_PREFIX = 'You own this turn. Through your provided planning tools you may hand a bounded read-only inspection to the Flash inspector (flash_inspect), public research to AGY (agy_research), one bounded read-only service lookup to service_read, a one-shot read-only Opus audit of a review packet you supply to claude_review — that reviewer may in turn request its own bounded flash_inspect and agy_research checks, but it has no shell, write, service or nested-review path — or open a finished local file inside this worktree in its desktop application with open_artifact. You also own chat_list, chat_read and chat_send for explicitly selected existing main chats only; this messaging exception never grants recipient permissions, creates chats, controls native desktop sessions, forwards replies automatically or permits polling loops. Receipts mean queue/turn delivery only; read responses with chat_read. Relay chains stop at two hops; never spawn, delegate to, or invoke any other agent, chat or worker of your own, and never ask a tool to edit, run or fetch outside its declared read-only scope. Plan mode is read-only, so if the user asks you to write, change or test code, tell them to switch this chat to Build mode for a bounded local implementation in this selected worktree. Local implementation is not permanently banned; it is simply delegated in Build mode, so never claim a permanent, whole-session ban on editing.\n\n';

// A Build turn keeps its own shell read-only, but owns the bounded local implementation helper
// (dsh_implement, which delegates the user-requested work to the verified write-capable DSH worker
// in this selected worktree) and the one gated remote mutation helper (service_write). The prefix
// allows exactly the work the user asked for and forbids an unsolicited write, so it never
// contradicts the posture with a blanket "no local changes" ban.
const BUILD_DELEGATE_PREFIX = 'You own this turn. Your own shell stays read-only: never create, modify, move or delete files yourself, and never run write-capable local commands of your own. Through your provided planning tools you may hand a bounded read-only inspection to the Flash inspector (flash_inspect), public research to AGY (agy_research), one bounded read-only service lookup to service_read, a one-shot read-only Opus audit of a review packet you supply to claude_review — that reviewer may in turn request its own bounded flash_inspect and agy_research checks, but it has no shell, write, service or nested-review path — or open a finished local file inside this worktree in its desktop application with open_artifact. You also own chat_list, chat_read and chat_send for explicitly selected existing main chats only; this messaging exception never grants recipient permissions, creates chats, controls native desktop sessions, forwards replies automatically or permits polling loops. Receipts mean queue/turn delivery only; read responses with chat_read. Relay chains stop at two hops. You also own dsh_implement, which delegates a bounded, user-requested local implementation or test task to the verified write-capable DSH worker in this selected isolated worktree, scoped to exactly the authorized task. You also own service_write, which performs the single GitHub pull-request create/update/merge or Netlify build the user explicitly requested, and which asks the user for an explicit per-action approval before anything is sent; never attempt an unsolicited, speculative or unrequested write, never retry a write whose outcome is unknown, and never spawn, delegate to, or invoke any other agent, chat or worker of your own.\n\n';

// The fixed, server-owned instruction scope prepended to every `dsh_implement` prompt. The child
// agent supplies only the task text; the worktree, the model, the timeout and this boundary all
// come from the parent. It keeps the worker inside this worktree and stops it delegating onward.
// This text must NOT contain the literal protected path names the DSH core guard matches (for
// example the runtime agent-config path). That guard rejects an entire instruction when it merely
// NAMES one of those targets, even inside a negative prohibition, so the blanket safe prefix must
// describe the protected surfaces generically. Documentation and comments may still name the
// files; only the assembled instruction text must stay free of the guarded fragments. A
// user-supplied task that names a real protected target is still passed through unchanged, so the
// core guard continues to reject it.
const DSH_IMPLEMENT_SCOPE = 'Implement only the following authorized task in this isolated worktree. Preserve unrelated work and every protected file: never touch protected runtime configuration, credentials, user configuration, or the state of a running desktop application. Do not move, create or remove anything outside this worktree, do not run `git` write commands against another checkout, do not add a new checkout or clone, do not change launcher configuration, and do not delegate to any other agent, subagent or worker. The DSH read-only/edit overlays are a policy layer, not an OS sandbox; treat this worktree as the whole allowed surface. Report exactly what you changed, the diff you produced, and the tests you ran with their results, and state honestly anything you could not complete.\n\nAuthorized task: ';

// A native id is persisted, echoed to the authenticated UI and, for Codex, placed in a
// codex://threads/<id> deep link. It is therefore validated as a canonical UUID: bounded, opaque,
// and never assembled into a shell command or path (the id is only ever a JSON data string).
// The one honest thing the cockpit can say about a native session shared with the desktop apps:
// it lives outside this process, so a single controller should drive it at a time. No distributed
// or cross-process lock is claimed, because none is held.
const NATIVE_CONTINUITY_NOTE = 'This chat links to a provider-native session that also exists outside the cockpit; drive one native session from a single controller at a time. No cross-process lock is held.';

// The one-controller contract: the chat is either driven here (`dashboard`) or paused for external
// use (`external`). While external, the cockpit starts no turns and never opens, launches or locks
// the other app. Handing off pauses dashboard sending only; reclaim is the deliberate way back and
// refuses to reuse a link the external app may have moved, because the cockpit cannot see what it
// did to the provider's own transcript.
const NATIVE_HANDOFF_NOTE = 'Dashboard sending paused for external use. The cockpit does not open or control the provider app; reclaim here to resume dashboard sending.';

const NATIVE_RECLAIM_NOTE = 'Reclaimed: dashboard sending resumes. Only the cockpit link to the native session is discarded, not the native session itself (the provider keeps its own transcript). External edits and history are not imported; the next dashboard turn starts a new native checkpoint from this chat history.';

// --- Prompt construction -----------------------------------------------------------------------
// A prompt is rendered from whole messages inside one character budget: a message is either
// included complete or left out with a counted notice, so a provider never receives half a turn it
// could misread as the user's own words, and the cockpit never reports a cap it actually exceeded.
// Only the role and the content are ever rendered: provider trajectories, tool payloads and native
// handles stay in the store and are never replayed into a prompt.

/** One prompt block: the role label and the message text, and nothing nested. */
const promptBlockOf = message => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`;

const PROMPT_BLOCK_GAP = '\n\n';

/** The honest notice for a prompt that had to leave messages out: the count and the two bounds. */
const omittedNoteOf = count => `[${count} earlier message${count === 1 ? '' : 's'} omitted: the cockpit `
  + `keeps the newest ${PROMPT_MESSAGE_LIMIT} messages within ${PROMPT_LIMIT} characters]`;

/**
 * The newest whole messages from `from` that fit `budget` characters. `start` is the oldest index
 * the window carries, or `list.length` when nothing fits.
 */
const promptWindowOf = (list, from, budget) => {
  let start = list.length;
  let used = 0;
  for (let index = list.length - 1; index >= from; index -= 1) {
    const cost = promptBlockOf(list[index]).length + (start === list.length ? 0 : PROMPT_BLOCK_GAP.length);
    if (used + cost > budget) break;
    used += cost;
    start = index;
  }
  return { start, used };
};

/**
 * One bounded prompt transcript plus the counts the caller publishes. `omittedBefore` counts the
 * messages the caller already left outside the candidate list (everything older than the message
 * window), so the notice never understates what is missing. `keepEarliestIntent` reserves the
 * oldest user message *among the candidates* when a fresh session has to drop messages. It is the
 * earliest intent the caller actually offered, not necessarily the first turn of the whole chat: a
 * chat longer than the message window has turns the candidate list never sees.
 */
const renderPrompt = (list, budget, options = {}) => {
  const beyond = Math.max(0, Number(options.omittedBefore) || 0);
  let window = promptWindowOf(list, 0, budget);
  // The newest message is the turn being asked now and is never dropped, even if a single stored
  // message is larger than the whole budget. Every route caps message text at TEXT_LIMIT (16 KiB),
  // far below the transcript budget, and load() re-validates ids but not lengths, so this branch
  // only ever covers a hand-edited store — where dropping the current turn would be worse.
  if (list.length && window.start === list.length) {
    window = { start: list.length - 1, used: promptBlockOf(list[list.length - 1]).length };
  }
  let intent = null;
  if (options.keepEarliestIntent === true && list.length && window.start > 0) {
    const found = list.findIndex(message => message.role === 'user');
    if (found >= 0 && found < window.start) {
      const block = promptBlockOf(list[found]);
      const inner = promptWindowOf(list, found + 1, budget - block.length - PROMPT_BLOCK_GAP.length);
      // The reservation only replaces a window that still carries the newest message, so the turn
      // being asked now is never traded away for the earliest candidate.
      if (inner.start < list.length) { intent = block; window = inner; }
    }
  }
  const blocks = (intent ? [intent] : []).concat(list.slice(window.start).map(promptBlockOf));
  const included = blocks.length;
  const omitted = beyond + list.length - included;
  if (!omitted) return { text: blocks.join(PROMPT_BLOCK_GAP), included, omitted: 0 };
  return { text: [omittedNoteOf(omitted)].concat(blocks).join(PROMPT_BLOCK_GAP), included, omitted };
};

/** The transcript budget left after that boilerplate and the reserved omission notice. */
const promptBudgetOf = prefix => Math.max(0, PROMPT_LIMIT - prefix.length - OMITTED_NOTE_ALLOWANCE);

module.exports = {
  CONTEXT_CAVEAT, AGY_PREAMBLE, REVIEW_PREFIX, REVIEW_HELPER_PREFIX, LEAF_PREFIX, DELEGATE_PREFIX,
  BUILD_DELEGATE_PREFIX, DSH_IMPLEMENT_SCOPE, NATIVE_CONTINUITY_NOTE, NATIVE_HANDOFF_NOTE,
  NATIVE_RECLAIM_NOTE, renderPrompt, promptBudgetOf,
};
