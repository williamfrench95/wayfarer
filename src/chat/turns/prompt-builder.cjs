'use strict';

const { MODE } = require('../../shared/planning-tools.cjs');
const {
  historyMessages, lastProviderOf, messagesAfter, messagesAfterWatermark, recentMessages, resumableHandle,
  resumableNative, sessionMessages,
} = require('../core/history.cjs');
const { PROMPT_LIMIT, PROMPT_MESSAGE_LIMIT } = require('../core/limits.cjs');
const { invalidateNativeHandle, nativeHandleOf } = require('../core/native-handles.cjs');
const {
  BUILD_DELEGATE_PREFIX, CONTEXT_CAVEAT, DELEGATE_PREFIX, LEAF_PREFIX, REVIEW_HELPER_PREFIX, promptBudgetOf,
  renderPrompt,
} = require('../core/prompts.cjs');

class PromptBuilder {
  constructor({ turnScope, memory }) {
    this.turnScope = turnScope;
    this.memory = memory;
  }

  /**
   * The boilerplate a turn carries: every cockpit turn is a leaf job, and a routed review role adds
   * its own read-only prefix. It is charged against the same character budget as the transcript, so
   * the cockpit's hard cap describes the whole prompt and not only its transcript tail.
   */
  // The delegation boilerplate is only ever handed to an eligible top-level parent that actually
  // owns the planning tools; every child, reviewer or turn without the seam keeps the strict leaf
  // rule, so the prefix can never advertise a tool the turn was not given.
  prefixOf(session, plan) {
    if (plan && plan.provider === 'deepseek') return LEAF_PREFIX
      + 'This is explicit text-only chat. No tools or file access are available. Answer from the supplied text and never claim to execute actions.\n\n';
    // DSH and AGY run their own tool loops but never own the planning seam: when either is the
    // main provider (chosen directly or by a quota shift, before or during a turn) it gets the
    // leaf rule plus a plain statement of what it is, never a prefix naming worker_dispatch.
    if (plan && plan.provider === 'dsh') return LEAF_PREFIX
      + 'You are the DSH implementation worker running as the main agent for this turn. Use your own tools inside the selected worktree only; edits are allowed only when this turn is a Build turn with edits enabled. Report what you verified.\n\n';
    if (plan && plan.provider === 'agy') return LEAF_PREFIX
      + 'You are the AGY research agent running as the main agent for this turn. Research and inspection only; cite sources; do not claim to edit files.\n\n';
    if (this.turnScope.nativeFor(session, plan)) return [
      'You are a capable native agent working through Wayfarer. Continue toward the user goal using your available tools.',
      'Prefer worker_dispatch for suitable bounded research, inspection, coding and testing: it selects AGY first when capable and available. Name worker "codex" or "claude" for a Plan-only frontier leaf (research or inspect) when you want that model\'s judgement or tools; DSH implements.',
      'Delegate to save time and cost, not because you are forbidden to work. If a helper is blocked or unsuitable, use your native tools within the approved scope.',
      'Give AGY the permitted exact absolute test commands. If command permissions block verification, run those tests with your authorized native tools and report who verified them.',
      'Use workspace_inspect for read-only directory/repository inventory. Plan allows investigation and read-only delegation; Build allows authorized implementation and tests.',
      'Never edit concurrently with a coding worker in the same worktree; await its result before editing. Preserve partial work and inspect it before any recovery.',
      'Protect data/agent_config.json, the protected roots and the state of running desktop applications. Do not expand the user task or replay uncertain writes. In Build, request native permission for additional exact workspaces/Git metadata when the user task already authorizes that work; a missing initial filesystem grant is not a reason to abandon the task. Plan remains read-only.',
      'Respect user/project instructions except superseded legacy Wayfarer blanket bans on native tools, AGY coding, or mandatory DSH-only editing.',
      'Report unfinished work, blockers and tested outcomes honestly. A finished response does not prove task completion.',
    ].join(' ') + '\n\n';
    const scope = this.turnScope.planningScopeFor(session, plan, plan && plan.provider);
    // A review-scope turn gets the reviewer prefix that names its two helpers; its role text is
    // folded into that prefix so no contradictory "do not delegate" rule is handed to it. Every
    // other turn keeps the existing delegate or strict leaf boilerplate plus its role prefix.
    if (scope === MODE.review) return REVIEW_HELPER_PREFIX;
    return (scope ? (scope === 'build' ? BUILD_DELEGATE_PREFIX : DELEGATE_PREFIX) : LEAF_PREFIX)
      + ((plan && plan.rolePrefix) || '');
  }

  /**
   * The prompt a provider with no usable native handle is given: the newest complete messages the
   * budget allows, the earliest user message among them reserved first when the conversation has to
   * lose messages, and a counted notice for everything left out. The newest message always travels.
   */
  promptFor(session, plan, memoryContext) {
    const prefix = this.prefixOf(session, plan);
    const list = recentMessages(session);
    const rendered = renderPrompt(list, promptBudgetOf(prefix), { keepEarliestIntent: true,
      omittedBefore: historyMessages(session).length - list.length });
    return this.memory.prepend(memoryContext, prefix + rendered.text);
  }

  /**
   * The prompt one provider's native attempt is given, plus the handle it may resume. A resumed
   * attempt carries only the delta its watermark has not seen — and only while that whole delta
   * fits the character budget. A delta that does not fit is never quietly trimmed: unsent messages
   * would then be skipped while the watermark still moved past them. The cockpit abandons the
   * resume instead, drops the stale handle and starts a fresh bounded checkpoint from the same
   * recent history a first turn would send — the current turn still travels whole. Every other case
   * (no handle, no watermark, a watermark that left the retained history) already starts fresh. A
   * resume the provider itself refuses stays that provider's explicit adapter error, because the
   * cockpit never downgrades it to a silent fresh thread.
   */
  planNative(session, provider, plan, memoryContext) {
    const policy = this.turnScope.nativePolicyOf(session, plan, provider);
    const previous = nativeHandleOf(session.nativeSessions?.[provider]);
    const checkpointReason = previous && previous.policy !== policy ? 'policy_changed' : null;
    const handle = resumableNative(session, provider, policy);
    // No resumable handle: this is an ordinary fresh prompt, so the caller's bundle (recent
    // transcript plus memories) is exactly right.
    if (!handle) return { prompt: this.promptFor(session, plan, memoryContext), nativeSessionId: null, checkpointReason };
    const prefix = this.prefixOf(session, plan);
    const rendered = renderPrompt(messagesAfter(session, handle.lastMessageId), promptBudgetOf(prefix));
    // A delta that does not fit is never quietly trimmed, so the resume is abandoned for a fresh
    // bounded checkpoint. That fallback is not a native resume the caller planned for: it would
    // duplicate the delta's messages. The prompt falls back to the plain bounded history and the
    // caller's own native-resume bundle is injected ahead of it instead.
    if (rendered.omitted) {
      invalidateNativeHandle(session, provider);
      return { prompt: this.promptFor(session, plan, memoryContext), nativeSessionId: null, resumeAbandoned: true };
    }
    // A resume sends only the unseen delta, so the envelope must not repeat it: only the memory
    // sections travel, and the prompt itself is the provider's own delta.
    return { prompt: this.memory.prepend(memoryContext, prefix + rendered.text), nativeSessionId: handle.id };
  }

  /**
   * Sanitized context metadata for a session read: what the next turn's prompt would carry, in the
   * same units and under the same bounds the turn itself uses. Read-only — it never drops a handle
   * and never repeats a transcript — and deliberately descriptive: character counts under the
   * cockpit's own cap, never a claimed token count, plus the caveat that the provider may compact
   * or drop its own context independently. `basisMessages` is what the prompt is built from (all of
   * it on a fresh session, only the unseen delta on a resume), so the included/omitted pair is
   * always read against the right denominator.
   */
  contextMetadataOf(session, plan) {
    const prefix = this.prefixOf(null, null);
    const provider = lastProviderOf(session);
    const list = recentMessages(session);
    const beyond = historyMessages(session).length - list.length;
    const shape = (source, basis, rendered) => ({ source, provider,
      messages: sessionMessages(session).length, basisMessages: basis.length,
      messagesIncluded: rendered.included, messagesOmitted: rendered.omitted,
      characters: prefix.length + rendered.text.length, limit: PROMPT_LIMIT,
      units: 'characters', messageWindow: PROMPT_MESSAGE_LIMIT, caveat: CONTEXT_CAVEAT });
    const fresh = () => renderPrompt(list, promptBudgetOf(prefix),
      { keepEarliestIntent: true, omittedBefore: beyond });
    // The read has no live turn, so it derives the governing scope from the session's own mode; the
    // fingerprint deliberately omits the ephemeral port, so this matches the turn that created the
    // handle exactly when the governing policy is unchanged.
    const policy = this.turnScope.nativePolicyOf(session, plan || { mode: session.mode === 'build' ? 'build' : 'plan' }, provider);
    const handle = provider ? resumableHandle(session, provider, policy) : null;
    if (handle) {
      // The read previews the delta strictly after the watermark. The turn path may fall back to
      // the newest message, but a read must never predict a duplicate of the answer the provider
      // already gave: an empty delta means the next turn sends only its own new message, which does
      // not exist yet, so the preview is honestly empty.
      const delta = messagesAfterWatermark(session, handle.lastMessageId);
      const rendered = renderPrompt(delta, promptBudgetOf(prefix));
      // Only a delta that travels whole is a resume; a larger one becomes a fresh bounded
      // checkpoint on the next turn. A read never drops the handle itself — it only says so.
      if (!rendered.omitted) return shape('native-resume', delta, rendered);
      return { ...shape('recent-history', historyMessages(session), fresh()), resumeAbandoned: true };
    }
    return shape('recent-history', historyMessages(session), fresh());
  }
}

module.exports = { PromptBuilder };
