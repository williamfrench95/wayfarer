'use strict';

const { CATALOG } = require('../cockpit-models.cjs');
const { PLANNING_CONCURRENCY } = require('../core/limits.cjs');
const { DSH_IMPLEMENT, DSH_IMPLEMENT_PROVIDER } = require('../planning/tools.cjs');

class CapabilityReport {
  constructor({ nativeProfile, nativeBudget, runners, workers, interactiveRunners }) {
    this.nativeProfile = nativeProfile;
    this.nativeBudget = nativeBudget;
    this.runners = runners;
    this.workers = workers;
    this.interactiveRunners = interactiveRunners;
  }

  describe() {
    return {
    projectExecution: true,
    models: Object.fromEntries(Object.entries(CATALOG).map(([provider, entry]) => [provider, [...entry.models]])),
    codex: !!this.workers.cli('codex'), claude: !!this.workers.cli('claude'),
    deepseek: typeof this.runners.deepseek === 'function' || !!process.env.DEEPSEEK_API_KEY,
    deepseekMode: 'text-only',
    executionProfile: this.nativeProfile ? 'native' : 'restricted',
    ...(this.nativeProfile ? { workerPreference: 'agy-first',
      agyWorker: this.workers.workerReady(), agyCoding: this.workers.workerReady() && this.workers.agyWorker.writeCapable === true } : {}),
    agy: typeof this.runners.agy === 'function' || !!this.workers.cli('agy'), dsh: this.workers.dshReady(),
    // The bounded local implementation helper is available exactly when a ready DSH worker
    // advertises a verified write capability. The UI gates its Build affordance on this boolean.
    dshWriteCapable: this.workers.dshWriteCapable(),
    localImplementation: this.nativeProfile
      ? { available: ['codex', 'claude'].some(provider => !!this.workers.cli(provider) && typeof this.interactiveRunners[provider] === 'function'),
        provider: 'native', scope: 'selected-worktree', tool: 'native', approvals: 'user-permissions' }
      : { available: this.workers.dshWriteCapable(), provider: DSH_IMPLEMENT_PROVIDER, scope: 'selected-worktree', tool: DSH_IMPLEMENT },
    // Per-provider Build facts the console derives every label from: whether Build can run at
    // all, what actually contains it, and how approvals reach the person. Never a promise the
    // backend does not enforce (docs/PERMISSIONS.md).
    build: {
      codex: { available: this.nativeProfile && !!this.workers.cli('codex') && typeof this.interactiveRunners.codex === 'function',
        boundary: 'native-sandbox', approvals: 'relayed', sessionRules: true },
      claude: { available: this.nativeProfile && !!this.workers.cli('claude') && typeof this.interactiveRunners.claude === 'function',
        boundary: process.platform === 'win32' ? 'harness-permissions' : 'native-sandbox', approvals: 'relayed', sessionRules: true,
        note: process.platform === 'win32' ? 'No OS sandbox on this host: scoped edits auto-allowed inside write roots, shell and out-of-scope edits ask.' : null },
      dsh: { available: this.workers.dshWriteCapable() || (this.workers.projectDshFactory !== null && !!process.env.DEEPSEEK_API_KEY),
        boundary: 'git-worktree', approvals: 'none',
        note: 'Edits only inside its linked git worktree; no filesystem or network containment.' },
      agy: { available: false, boundary: 'none', approvals: 'none', reason: 'research-only' },
      deepseek: { available: false, boundary: 'none', approvals: 'none', reason: 'text-only' },
    },
    ...(this.nativeProfile ? { workerBudget: { ...this.nativeBudget, concurrency: PLANNING_CONCURRENCY, accounting: 'admission-reservations' } } : {}),
  };
  }
}

module.exports = { CapabilityReport };
