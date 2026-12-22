'use strict';

const path = require('node:path');
const { CATALOG, ENTRIM } = require('../cockpit-models.cjs');
const { ChatError } = require('../core/errors.cjs');
const { EFFORTS, MODES, PROVIDERS } = require('../core/limits.cjs');
const { REVIEW_PREFIX } = require('../core/prompts.cjs');
const { REVIEW_ROLES, primaryForModel, routeCommand } = require('../core/routing.cjs');

/** Wire-level validation of provider, effort, mode and the edit opt-in; no routing happens here. */
function validateRequest(body) {
  const requested = typeof body.provider === 'string' && body.provider ? body.provider : 'auto';
  if (!PROVIDERS.has(requested)) throw new ChatError(400, 'provider_unknown', 'Unknown provider.');
  const effort = body.effort === undefined || body.effort === null ? null : String(body.effort);
  if (effort !== null && !EFFORTS.has(effort)) throw new ChatError(400, 'effort_unknown', 'Unknown effort level.');
  const mode = body.mode === undefined || body.mode === null ? null : String(body.mode).trim().toLowerCase();
  if (mode !== null && !MODES.has(mode)) throw new ChatError(400, 'mode_unknown', 'Mode must be plan or build.');
  // Plan is read-only and forces the conflict into the open instead of quietly ignoring an edit
  // request. Build never grants an edit by itself: the write capability stays an explicit opt-in
  // (`allowEdits` plus the write-capable DSH worker), so a manual Codex/Claude pin is never
  // silently swapped for the writer.
  if (mode === 'plan' && body.allowEdits === true) {
    throw new ChatError(409, 'mode_conflict', 'Plan mode is read-only; use build with an explicit allowEdits opt-in.');
  }
  const allowEdits = mode === 'plan' ? false : body.allowEdits === true;
  return { requested, effort, mode, allowEdits };
}

/** Picks provider, explicit model and routing reason from the request, before any availability check. */
function routeProvider(body, requested, allowEdits, nativeProfile) {
  let explicit = body.model === undefined || body.model === null ? null : String(body.model);
  let provider = requested === 'auto' ? 'codex' : requested;
  let routing = null;
  if (requested === 'auto') {
    const command = routeCommand(body.text);
    if (command) {
      // A leading command is the user's most specific instruction, so it outranks a selected model.
      if (!command.provider) throw new ChatError(400, 'model_unavailable', `${command.reason} is not configured for cockpit chat.`);
      provider = command.provider;
      explicit = command.model;
      routing = command.reason;
    } else if (explicit !== null) {
      // Auto with a selected model balances on the primary that owns that model, so the
      // auto-balance control can hold a Claude model without the dispatcher answering for Codex.
      provider = primaryForModel(explicit) || provider;
    }
  }
  // Hub-spoke role rule: the high review models never author code, and a manual edit request is
  // rejected instead of remapped. Auto edit turns are implementation jobs the hub hands to the
  // write-capable worker straight away.
  if (allowEdits && requested === 'auto' && !nativeProfile) {
    provider = 'dsh';
    explicit = null;
    routing = routing || 'implementation';
  }
  return { provider, explicit, routing };
}

class TurnPlanner {
  constructor({ nativeProfile, runners, workers, getResources, quotaPolicy }) {
    this.nativeProfile = nativeProfile;
    this.runners = runners;
    this.workers = workers;
    this.getResources = getResources;
    this.quotaPolicy = quotaPolicy;
  }

  async plan(body) {
    const { requested, effort, mode, allowEdits } = validateRequest(body);
    const { provider, explicit, routing } = routeProvider(body, requested, allowEdits, this.nativeProfile);
    const target = await this.#resolveDshTarget(body, provider);
    this.#assertEditsAllowed(allowEdits, provider, routing, target);
    this.#assertProviderAvailable(provider, target);
    this.#assertDeepseekUsable(provider, requested, mode, body);
    this.#assertModelUsable(provider, explicit, requested);
    return { requested, provider, model: explicit || CATALOG[provider]?.fallback || null, effort, allowEdits,
      pinned: explicit !== null, routed: !!routing, routing, mode,
      rolePrefix: routing && REVIEW_ROLES.has(routing) ? REVIEW_PREFIX : '',
      ...(target.worktree ? { worktree: target.worktree } : {}) };
  }

  // A top-level DSH turn may name an explicit worktree, like worker_dispatch/dsh_implement,
  // so this chat can drive DSH work outside Wayfarer's own configured worktree. Resolved and its readiness
  // awaited here, once, so the capability checks read the runner this turn will actually
  // use rather than the default one.
  async #resolveDshTarget(body, provider) {
    const target = { worktree: null, runner: this.runners.dsh };
    if (provider === 'dsh' && typeof body.worktree === 'string' && body.worktree.trim()) {
      if (!path.isAbsolute(body.worktree)) throw new ChatError(400, 'worktree_invalid', 'worktree must be an absolute path.');
      target.worktree = body.worktree;
      try { target.runner = this.workers.dshForWorkspace(target.worktree); }
      catch (error) { throw new ChatError(400, 'worktree_invalid', 'Could not use that worktree: ' + (error?.message || 'invalid path')); }
      if (typeof target.runner?.check === 'function') { try { await target.runner.check(); } catch { /* readiness below reflects the outcome */ } }
    }
    return target;
  }

  // Without an explicit worktree this is exactly runners.dsh/dshWriteCapable(), byte for byte the
  // original behavior; only a caller-supplied worktree switches this to the resolved runner.
  #dshTargetWriteCapable(target) {
    if (!target.worktree) return this.workers.dshWriteCapable();
    const runner = target.runner;
    return (typeof runner?.available === 'function' ? runner.available() === true : typeof runner === 'function')
      && runner?.writeCapable === true;
  }

  // The write-capable DSH worker is the only cockpit editor: Codex and Claude stay read-only
  // here whatever the quota says, and an adapter must advertise exactly
  // writeCapable === true before it is handed a turn that may edit the worktree.
  #assertEditsAllowed(allowEdits, provider, routing, target) {
    if (!allowEdits) return;
    if (provider !== 'dsh' && !(this.nativeProfile && ['codex', 'claude'].includes(provider) && !REVIEW_ROLES.has(routing))) {
      throw new ChatError(409, 'edits_unsupported', `${provider} is a read-only cockpit role; only a write-capable DSH worker edits this worktree.`);
    }
    if (provider === 'dsh' && !this.#dshTargetWriteCapable(target)) throw new ChatError(409, 'edits_unsupported', 'The DSH adapter does not advertise writeCapable for edit turns.');
  }

  #assertProviderAvailable(provider, target) {
    if (provider === 'agy' || provider === 'dsh') {
      if (typeof (provider === 'dsh' ? target.runner : this.runners[provider]) !== 'function' && !this.workers.cli(provider)) {
        throw new ChatError(503, 'provider_unavailable', `${provider.toUpperCase()} is not configured for cockpit chat.`);
      }
    }
    if ((provider === 'codex' || provider === 'claude') && !this.workers.cli(provider)) throw new ChatError(503, 'provider_unavailable', `${provider} CLI is not installed for cockpit chat.`);
  }

  #assertDeepseekUsable(provider, requested, mode, body) {
    if (provider !== 'deepseek') return;
    if (requested !== 'deepseek' || mode === 'build' || body.requiresTools === true) {
      throw new ChatError(409, 'capability_unsupported',
        'Direct DeepSeek is explicit text-only chat with no tool runtime. Select DeepSeek explicitly for text, or Codex/Claude or DSH for agent work.');
    }
    if (typeof this.runners.deepseek !== 'function' && !process.env.DEEPSEEK_API_KEY) {
      throw new ChatError(503, 'provider_unavailable', 'DeepSeek is not configured for cockpit chat.');
    }
  }

  #assertModelUsable(provider, explicit, requested) {
    if (explicit !== null && (!CATALOG[provider] || !CATALOG[provider].models.includes(explicit))) {
      throw new ChatError(400, 'model_unavailable', `Model ${explicit} is not available for ${provider}.`);
    }
    if (explicit === ENTRIM && (requested !== 'dsh' || !process.env.ENTRIM_API_KEY?.trim())) {
      throw new ChatError(503, 'provider_unavailable', 'Select DSH explicitly and configure ENTRIM_API_KEY for Entrim.');
    }
  }

  /** Sanitized resource observations for the policy; chat content never enters here. */
  safeResources() {
    try { return typeof this.getResources === 'function' ? this.getResources() : null; } catch { return null; }
  }

  // The frontiers a shift may pick are exactly the ones this deployment can dispatch, and each
  // travels with the CATALOG default model, so the policy never guesses a model from the wire.
  policyCapabilities() {
    return {
      codex: !!this.workers.cli('codex'), claude: !!this.workers.cli('claude'), dsh: this.workers.dshReady(),
      // AGY is the read-only last resort of a quota shift (research turns only).
      agy: typeof this.runners.agy === 'function' || !!this.workers.cli('agy'),
      models: { codex: CATALOG.codex.fallback, claude: CATALOG.claude.fallback, dsh: CATALOG.dsh.fallback, agy: CATALOG.agy.fallback },
    };
  }

  /** One consultation per dispatch: thresholds, reasons and pauses all come from the module. */
  consultPolicy(requested, extra) {
    return this.quotaPolicy.decide({ mode: 'auto',
      requested: { provider: requested.provider, model: requested.model },
      resources: this.safeResources(), capabilities: this.policyCapabilities(), allowEdits: false, ...extra });
  }
}

module.exports = { TurnPlanner };
