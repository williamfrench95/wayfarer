'use strict';
// Embedded cockpit chat: persistent local sessions driving the installed Codex
// and Claude CLIs plus optional injected adapters. Bounded JSON bodies, UUID
// identifiers, atomic state writes. Prompts, keys and raw CLI output are never
// logged, echoed or persisted; stdout is only ever parsed as JSON.
//
// This file only composes: every module below receives exactly the collaborators it names.
//   core/      pure rules and text             state/     what is stored, held or locked
//   runners/   one provider attempt each       turns/     planning, running and steering a turn
//   planning/  tools a running turn may call   http/      the dashboard routes

const { createWorkspaceInventory } = require('../workspace/cockpit-workspace-inventory.cjs');
const { createWorkerRouting } = require('./cockpit-worker-routing.cjs');
const { ChatError } = require('./core/errors.cjs');
const { SESSION_HISTORY_LIMITS } = require('./core/limits.cjs');
const { SessionPresenter } = require('./core/session-views.cjs');
const { createRequestHandler } = require('./http/handler.cjs');
const { MemoryHandlers } = require('./http/memory-handlers.cjs');
const { NativeSessionHandlers } = require('./http/native-session-handlers.cjs');
const { ProjectHandlers } = require('./http/project-handlers.cjs');
const { chatRoutes } = require('./http/routes.cjs');
const { SessionHandlers } = require('./http/session-handlers.cjs');
const { TurnHandlers } = require('./http/turn-handlers.cjs');
const { CapabilityLedger } = require('./planning/capability-ledger.cjs');
const { PlanningChildren } = require('./planning/children.cjs');
const { DelegationRunner } = require('./planning/delegation.cjs');
const { DirectTools } = require('./planning/direct-tools.cjs');
const { DshImplement } = require('./planning/dsh-implement.cjs');
const { PlanningEndpoint } = require('./planning/endpoint.cjs');
const { FrontierLeaf } = require('./planning/frontier-leaf.cjs');
const { InspectionTools } = require('./planning/inspection.cjs');
const { ClaudeReview } = require('./planning/review.cjs');
const { ServiceWrites } = require('./planning/service-write.cjs');
const { TurnScope } = require('./planning/turn-scope.cjs');
const { WorkerDispatch } = require('./planning/worker-dispatch.cjs');
const { AdapterRunner } = require('./runners/adapter.cjs');
const { AgyRunner } = require('./runners/agy.cjs');
const { CapabilityReport } = require('./runners/capabilities.cjs');
const { CliRunner } = require('./runners/cli.cjs');
const { DeepseekRunner } = require('./runners/deepseek.cjs');
const { GitTrust } = require('./runners/git-trust.cjs');
const { InteractiveRunner } = require('./runners/interactive.cjs');
const { ProcessTeardown } = require('./runners/process-teardown.cjs');
const { WorkerPool, createBundledAgyWorker } = require('./runners/worker-pool.cjs');
const { resolveSettings } = require('./settings.cjs');
const { LiveTurns } = require('./state/live-turns.cjs');
const { MemoryService } = require('./state/memory-service.cjs');
const { ProjectAccess } = require('./state/project-access.cjs');
const { SessionSettings } = require('./state/session-settings.cjs');
const { SessionStore } = require('./state/session-store.cjs');
const { WriterLease } = require('./state/writer-lease.cjs');
const { TurnControl } = require('./turns/control.cjs');
const { TurnExecutor } = require('./turns/execute.cjs');
const { NativeControl } = require('./turns/native-control.cjs');
const { TurnPlanner } = require('./turns/plan.cjs');
const { PromptBuilder } = require('./turns/prompt-builder.cjs');
const { createChatRelay } = require('./turns/relay.cjs');
const { TurnStarter } = require('./turns/start.cjs');
const { TurnSteering } = require('./turns/steer.cjs');

/** What is stored, held or locked for the life of the chat, and the workers it can reach. */
function createState(settings) {
  const { stateRoot, worktree, timers, runners, projectDshFactory, executionPolicy, childEnvironment } = settings;
  const live = new LiveTurns();
  const sessions = new SessionStore({ stateRoot, worktree });
  const workers = new WorkerPool({ runners, projectDshFactory, readinessTimeoutMs: settings.workerReadinessTimeoutMs,
    agyWorker: settings.useBundledAgyWorker ? createBundledAgyWorker(settings) : settings.agyWorker });
  const teardown = new ProcessTeardown({ timers });
  return { live, sessions, workers, teardown,
    projects: new ProjectAccess({ sessions, protectedRoots: executionPolicy.protectedRoots }),
    presenter: new SessionPresenter({ live, worktree }),
    writer: new WriterLease({ worktree, workers, teardown }),
    memory: new MemoryService({ stateRoot, ...settings.memory }),
    gitTrust: new GitTrust({ baseEnv: childEnvironment, ...settings.gitTrust }) };
}

/** Planning, running, steering and stopping turns. */
function createTurns(settings, state) {
  const { worktree, childEnvironment, installationContext, timers, timeoutMs, runners, interactiveRunners,
    executionPolicy, researchRoots, nativeProfile, nativeBudget, trustedPlanningBase, onUsage, getResources,
    quotaPolicy } = settings;
  const { live, sessions, projects, presenter, workers, teardown, writer, memory, gitTrust } = state;
  const turnScope = new TurnScope({ nativeProfile, trustedPlanningBase, interactiveRunners, projects });
  const ledger = new CapabilityLedger({ nativeProfile, nativeBudget, sessions });
  const planner = new TurnPlanner({ nativeProfile, runners, workers, getResources, quotaPolicy });
  const prompts = new PromptBuilder({ turnScope, memory });
  const agyRunner = new AgyRunner({ childEnvironment, researchRoots, timers, runners, timeoutMs, live, workers, teardown });
  const executor = new TurnExecutor({ worktree, childEnvironment, turnScope, runners, gitTrust, live,
    interactiveRunners, onUsage, sessions, ledger, memory, workers, writer, planner, prompts, agyRunner,
    cliRunner: new CliRunner({ worktree, childEnvironment, timers, runners, live, timeoutMs, workers, teardown }),
    adapterRunner: new AdapterRunner({ worktree, timers, runners, workers, live, timeoutMs, writer }),
    interactiveRunner: new InteractiveRunner({ worktree, executionPolicy, turnScope, timers, interactiveRunners,
      live, sessions, timeoutMs, workers, writer }),
    deepseekRunner: new DeepseekRunner({ timeoutMs }),
    // Relay starts turns and a settled turn wakes the relay, so the executor only gets the wake-up.
    onSettled: port => relay.kick(port) });
  const starter = new TurnStarter({ installationContext, projects, turnScope, live, sessions, memory, writer, planner, executor });
  const relay = createChatRelay({ sessions, live, planner, starter });
  return { ledger, planner, prompts, agyRunner, starter, relay,
    control: new TurnControl({ sessions, live, presenter }),
    steering: new TurnSteering({ live, sessions }),
    nativeControl: new NativeControl({ sessions, presenter }) };
}

/** The endpoint a running turn's own tools call back into, and the workers behind it. */
function createPlanningEndpoint(settings, state, turns) {
  const { worktree, childEnvironment, installationContext, timers, timeoutMs, runners, interactiveRunners,
    executionPolicy, researchRoots, nativeBudget, onUsage, services, artifacts, claudeReviewer, runClaudeReview } = settings;
  const { live, sessions, workers, writer } = state;
  const { ledger, planner, agyRunner, starter, control, relay } = turns;
  const children = new PlanningChildren({ sessions, onUsage, timers });
  const delegations = new DelegationRunner({ sessions, children });
  const frontierLeaf = new FrontierLeaf({ timers, interactiveRunners, sessions, timeoutMs, workers, starter, control });
  const dispatch = new WorkerDispatch({ worktree, sessions, nativeBudget, researchRoots, executionPolicy, workers,
    timeoutMs, onUsage, workerRouting: createWorkerRouting(), children, delegations, ledger, frontierLeaf, writer, planner });
  return new PlanningEndpoint({ live, ledger, relay, timeoutMs, children, dispatch,
    services, artifacts, claudeReviewer, runClaudeReview,
    inspection: new InspectionTools({ worktree, researchRoots, executionPolicy, workers, agyRunner, ledger, children,
      delegations, onUsage }),
    review: new ClaudeReview({ worktree, childEnvironment, claudeReviewer, runClaudeReview, ledger, children, delegations }),
    directTools: new DirectTools({ worktree, executionPolicy, installationContext, services, artifacts, children,
      workspaceInventory: createWorkspaceInventory({ readRoots: executionPolicy.readRoots }) }),
    serviceWrites: new ServiceWrites({ sessions, live, installationContext, ledger, services, children }),
    dshImplement: new DshImplement({ runners, worktree, sessions, children, delegations, dispatch, ledger, writer,
      nativeBudget, workers }) });
}

/** The HTTP surface: one route table over the handlers of each resource. */
function createHandler(settings, state, turns) {
  const { worktree, installationContext, authorize, nativeHistory, executionPolicy, runners, interactiveRunners,
    nativeProfile, nativeBudget } = settings;
  const { live, sessions, projects, presenter, workers, writer, memory } = state;
  const { prompts, starter, steering, control, nativeControl, relay } = turns;
  const routes = chatRoutes({
    projects: new ProjectHandlers({ sessions, projects, writer, protectedRoots: executionPolicy.protectedRoots }),
    sessions: new SessionHandlers({ sessions, live, presenter, prompts, installationContext, worktree,
      sessionSettings: new SessionSettings({ sessions, projects, presenter }),
      capabilityReport: new CapabilityReport({ nativeProfile, nativeBudget, runners, workers, interactiveRunners }) }),
    turns: new TurnHandlers({ sessions, presenter, starter, steering, control, nativeControl, relay }),
    nativeSessions: new NativeSessionHandlers({ nativeHistory, sessions }),
    memory: new MemoryHandlers({ memory, sessions }) });
  return createRequestHandler({ routes, authorize, relay, sessions,
    planningEndpoint: createPlanningEndpoint(settings, state, turns) });
}

/** Stop everything, record what was interrupted, and persist it best-effort. */
async function closeChat({ live, sessions, workers, teardown, writer, memory }, relay) {
  live.closing = true;
  sessions.stopCheckpoints();
  await relay.flush();
  await workers.close();
  live.stopAll(teardown);
  if (writer.holder !== null) writer.release(writer.holder);
  sessions.interruptRunning();
  memory.close();
  // A failing disk must not turn a clean stop into a rejection; the fault stays visible in status().
  await sessions.save().catch(() => {});
  await sessions.flush();
}

function createCockpitChat(options = {}) {
  const settings = resolveSettings(options);
  const state = createState(settings);
  const turns = createTurns(settings, state);
  const { live, sessions, writer, workers, teardown } = state;
  // The worktree is not free while an edit turn holds the lease, a teardown is unconfirmed, or DSH
  // reports an owned child it has not yet seen close.
  const writerBusy = () => writer.holder !== null || teardown.pendingKills.size > 0 || workers.dshBusy();
  return {
    handle: createHandler(settings, state, turns),
    isBusy: () => live.running.size > 0 || writerBusy(),
    policySnapshot: () => settings.quotaPolicy.snapshot(),
    status: () => ({ storeError: sessions.storeError, lastError: sessions.lastError, writerBusy: writerBusy() }),
    // Only the flush seam is exposed: a caller that reads the state file waits here for everything
    // already enqueued, and gains no way to queue or replace a write.
    store: { flush: () => sessions.flush() },
    close: () => closeChat(state, turns.relay),
  };
}

module.exports = { createCockpitChat, ChatError, SESSION_HISTORY_LIMITS };
