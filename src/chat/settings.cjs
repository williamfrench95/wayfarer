'use strict';

// Everything createCockpitChat accepts, validated once and turned into the explicit values the
// modules below are built from. Injected runners and modules (tests, a mount) win over bundled ones.

const fs = require('node:fs');
const path = require('node:path');
const { buildChildEnvironment } = require('../bridge/wayfarer-environment.cjs');
const { parseSeamUrl } = require('../shared/planning-tools.cjs');
const { runClaudeInteractive } = require('../workers/cockpit-claude-interactive.cjs');
const claudeReviewModule = require('../workers/cockpit-claude-review.cjs');
const { runCodexInteractive } = require('../workers/cockpit-codex-interactive.cjs');
const { createDshRunner, createDshRunnerFactory } = require('../workers/cockpit-dsh.cjs');
const artifactsModule = require('../workspace/cockpit-artifacts.cjs');
const servicesModule = require('../workspace/cockpit-services.cjs');
const { createNativeHistory } = require('./cockpit-native-history.cjs');
const { createQuotaPolicy } = require('./cockpit-policy.cjs');
const {
  DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, NATIVE_WORKER_BUDGET,
} = require('./core/limits.cjs');
const { defaultFindCli } = require('./runners/discovery.cjs');

const isFunction = value => typeof value === 'function';
const objectOr = (value, fallback) => (value && typeof value === 'object' ? value : fallback);
const resolveAll = roots => roots.map(root => path.resolve(root));

/** The one worktree this chat runs in: it must exist and lie outside every protected root. */
function resolveWorktree({ stateRoot, worktree: requested, installationContext, protectedRoots }) {
  if (!stateRoot || typeof stateRoot !== 'string') throw new Error('Cockpit chat requires a stateRoot.');
  const worktree = path.resolve(String(requested || ''));
  if (installationContext && (path.resolve(installationContext.workspace) !== worktree
    || path.resolve(installationContext.stateRoot) !== path.resolve(stateRoot))) {
    throw new Error('Chat workspace and state must match the explicit installation context.');
  }
  if (!fs.existsSync(worktree) || !fs.statSync(worktree).isDirectory()) throw new Error('Cockpit chat requires an existing worktree directory.');
  for (const root of protectedRoots || []) {
    const protectedRoot = path.resolve(String(root));
    if (worktree === protectedRoot || worktree.toLowerCase().startsWith(protectedRoot.toLowerCase() + path.sep)) {
      throw new Error('Cockpit chat refuses to run inside a protected root.');
    }
  }
  return worktree;
}

function resolveNativeBudget(overrides) {
  const budget = { ...NATIVE_WORKER_BUDGET, ...(overrides || {}) };
  const { maxRequests, maxCostUsd, reserveUsd } = budget;
  const positive = value => Number.isFinite(value) && value > 0;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 10000
    || !positive(maxCostUsd) || !positive(reserveUsd) || reserveUsd > maxCostUsd) {
    throw Error('Invalid native worker admission budget.');
  }
  return budget;
}

function resolveTimeout(value) {
  const timeoutMs = Number(value) || DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Cockpit chat timeout must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms.`);
  }
  return timeoutMs;
}

/**
 * The runner map plus the per-workspace DSH factory. An injected map wins, including an explicit
 * `dsh: null` that means "no DSH here". The bundled adapter owns its own readiness contract; a
 * folder DSH does not accept (it needs an isolated linked worktree) simply runs without it.
 */
function resolveRunners(options, worktree, env) {
  const runners = { ...objectOr(options.runners, {}) };
  let projectDshFactory = null;
  if (!Object.hasOwn(runners, 'dsh')) {
    const { stateRoot } = options;
    const shared = { stateRoot, protectedRoots: options.protectedRoots || [], env };
    try {
      projectDshFactory = createDshRunnerFactory({ ...shared, runtimeRoot: path.join(stateRoot, 'dsh-project-workers') });
      runners.dsh = createDshRunner({ ...shared, worktree, runtimeRoot: path.join(stateRoot, 'dsh-worker') });
    } catch { /* chat runs without a DSH worker */ }
  }
  return { runners, projectDshFactory };
}

/**
 * The interactive adapters, and which of them were injected. An explicit `interactiveRunners` map
 * owns the whole set: a provider it leaves out keeps the one-shot CLI runner instead of falling back
 * to the bundled adapter. Injected adapters are never sent through real git discovery.
 */
function resolveInteractiveRunners(options, runners) {
  const declared = objectOr(options.interactiveRunners, null);
  const bundled = declared ? {} : { codex: runCodexInteractive, claude: runClaudeInteractive };
  const interactiveRunners = {
    ...(runners.codexInteractive ? { codex: runners.codexInteractive } : {}),
    ...(runners.claudeInteractive ? { claude: runners.claudeInteractive } : {}),
    ...bundled,
  };
  const injected = new Set(['codex', 'claude'].filter(provider => runners[`${provider}Interactive`]));
  for (const provider of ['codex', 'claude']) {
    if (!isFunction(options.interactiveRunners?.[provider])) continue;
    interactiveRunners[provider] = options.interactiveRunners[provider];
    injected.add(provider);
  }
  return { interactiveRunners, injected };
}

/** Worker modules a test or a mount may replace whole; each fake must cover the functions named. */
function resolveModules(options) {
  const claudeReviewer = isFunction(options.claudeReviewer?.validateReviewArgs) ? options.claudeReviewer : claudeReviewModule;
  return {
    services: isFunction(options.services?.validateServiceArgs) && isFunction(options.services.runServiceRead)
      ? options.services : servicesModule,
    artifacts: isFunction(options.artifacts?.validateArtifactArgs) && isFunction(options.artifacts.openArtifact)
      ? options.artifacts : artifactsModule,
    claudeReviewer,
    // A bare `options.runClaudeReview` replaces only the runner; the module still validates.
    runClaudeReview: isFunction(options.runClaudeReview) ? options.runClaudeReview : claudeReviewer.runClaudeReview,
  };
}

function resolveMemory(options) {
  return {
    enabled: options.memory !== false,
    ledger: objectOr(options.memoryLedger, null),
    dbPath: options.memoryPath,
    maxTokens: options.memoryTokens,
    contextEnabled: options.memoryContext === true || !!objectOr(options.memoryContext, null),
    createLedger: options.memoryLedgerModule?.createMemoryLedger,
    createCompiler: options.memoryCompilerModule?.createContextCompiler,
  };
}

/** The read-only native-session catalog. The executable lookup is lazy, so a later install is found. */
function resolveNativeHistory(options, { worktree, childEnvironment, runners }) {
  if (isFunction(options.nativeHistory?.list)) return options.nativeHistory;
  return createNativeHistory({
    ...(options.installationContext ? { cwd: worktree, env: childEnvironment } : {}),
    executables: { codex: () => (isFunction(runners.findCli) ? runners.findCli('codex') : defaultFindCli('codex')) },
  });
}

function resolveSettings(options) {
  const worktree = resolveWorktree(options);
  const childEnvironment = buildChildEnvironment(options.installationContext);
  // Production defaults to native; injected adapters/tests stay restricted unless their trusted
  // mount explicitly opts in.
  const nativeProfile = options.executionProfile === 'native'
    || (options.executionProfile === undefined && !(options.interactiveRunners || options.runners));
  const nativeBudget = resolveNativeBudget(options.nativeBudget);
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const { runners, projectDshFactory } = resolveRunners(options, worktree, childEnvironment);
  const { interactiveRunners, injected } = resolveInteractiveRunners(options, runners);
  return {
    stateRoot: options.stateRoot, worktree, childEnvironment, installationContext: options.installationContext,
    nativeProfile, nativeBudget, timeoutMs, timers: options.timers || { setTimeout, clearTimeout },
    researchRoots: resolveAll(options.researchRoots || [path.join(worktree, '.handoff-runtime', 'research')]),
    executionPolicy: Object.freeze({ profile: 'native', readRoots: resolveAll(options.readRoots || [worktree]),
      writeRoots: [worktree], protectedRoots: resolveAll(options.protectedRoots || []) }),
    runners, projectDshFactory, interactiveRunners,
    agyWorker: isFunction(runners.agyWorker) ? runners.agyWorker : null,
    useBundledAgyWorker: nativeProfile && !Object.hasOwn(runners, 'agyWorker'),
    workerReadinessTimeoutMs: options.workerReadinessTimeoutMs,
    // `gitContextFn` is the test/mount seam: when supplied it applies to every interactive provider.
    gitTrust: { appliesTo: provider => isFunction(options.gitContextFn) || !injected.has(provider),
      buildEnv: options.gitContextFn, guidanceFor: options.gitGuidanceFn },
    memory: resolveMemory(options),
    quotaPolicy: objectOr(options.policy, null) || createQuotaPolicy(),
    // Either the trusted mount option or the port a request arrived on; never a Host header.
    trustedPlanningBase: parseSeamUrl(options.planningBaseUrl)?.href || null,
    onUsage: isFunction(options.onUsage) ? options.onUsage : null,
    authorize: options.authorize, getResources: options.getResources,
    nativeHistory: resolveNativeHistory(options, { worktree, childEnvironment, runners }),
    ...resolveModules(options),
  };
}

module.exports = { resolveSettings };
