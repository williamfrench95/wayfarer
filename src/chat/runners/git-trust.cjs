'use strict';

const gitContext = require('../../workspace/cockpit-git-context.cjs');

const UNAVAILABLE = Object.freeze({ available: false, code: 'git_trust_unavailable', env: null, guidance: null });

/**
 * The process-only git environment an interactive adapter gets, discovered once per worktree. The
 * helper owns its own timeout budget, and a failure is cached as the honest unavailable state
 * instead of being retried in front of every turn. Nothing here reads or writes process.env.
 */
class GitTrust {
  #contexts = new Map();

  /** `appliesTo(provider)` keeps injected adapters away from real git discovery. */
  constructor({ baseEnv, appliesTo, buildEnv, guidanceFor }) {
    this.baseEnv = baseEnv;
    this.appliesTo = appliesTo;
    this.buildEnv = typeof buildEnv === 'function' ? buildEnv : gitContext.buildGitChildEnv;
    this.guidanceFor = typeof guidanceFor === 'function' ? guidanceFor : gitContext.gitSafeDirectoryGuidance;
  }

  applies(provider) { return this.appliesTo(provider); }

  contextFor(worktree) {
    if (!this.#contexts.has(worktree)) this.#contexts.set(worktree, this.#discover(worktree));
    return this.#contexts.get(worktree);
  }

  async #discover(worktree) {
    let context;
    try { context = await this.buildEnv({ worktree, baseEnv: this.baseEnv }); } catch { return UNAVAILABLE; }
    if (!context?.env || typeof context.env !== 'object') return UNAVAILABLE;
    let guidance = null;
    try { guidance = this.guidanceFor(context); } catch { /* the environment is still usable without its explanation */ }
    return { available: true, code: null, env: context.env,
      guidance: typeof guidance === 'string' && guidance ? guidance : null };
  }
}

module.exports = { GitTrust };
