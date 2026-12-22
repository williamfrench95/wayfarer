'use strict';
// GIT ENVIRONMENT. `gitEnv` is an optional plain object supplied by the trusted backend (the Git
// helper worker) and passed through verbatim as the spawned app-server's `env`. The adapter never
// discovers or assembles it from the worktree, the request or HTTP; an absent value falls back to
// the inherited `process.env`, so hermetic tests keep their fake worktree and no ambient git
// configuration is invented here.
const { spawn } = require('node:child_process');
const { MODE } = require('../../shared/planning-tools.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { validPlanningTools } = require('./config-args.cjs');
const { validExecutionPolicy } = require('./execution-policy.cjs');
const { THREAD_TITLE_CAP, clampTimeout } = require('./limits.cjs');
const { MODE_DEFAULT, MODE_PLAN } = require('./protocol.cjs');

const asFunction = value => (typeof value === 'function' ? value : null);

/** One line, at most THREAD_TITLE_CAP characters, no control characters; empty when not supplied. */
function cleanThreadTitle(title) {
  return typeof title === 'string'
    ? title.slice(0, THREAD_TITLE_CAP).replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
}

/**
 * Mode agreement, the same rule the Claude adapter enforces: a plan-mode adapter never honors a
 * Build seam, so a caller cannot hand the mutation toolset or the Build guard to a plan turn.
 */
function agreeWithMode(planningTools, mode) {
  if (planningTools && planningTools.mode === MODE.build && mode === MODE_PLAN) {
    return Object.freeze({ ...planningTools, mode: MODE.plan });
  }
  return planningTools;
}

/**
 * Normalize the caller's options once. Every trusted-backend seam is validated here, and an
 * out-of-policy value leaves its whole feature off (no MCP server, no guard change, no env
 * mutation).
 */
function normalizeSessionOptions(options) {
  const mode = options.mode === 'build' ? MODE_DEFAULT : MODE_PLAN;
  return {
    executable: options.executable,
    prompt: options.prompt,
    model: options.model,
    effort: options.effort,
    mode,
    worktree: options.worktree,
    signal: options.signal,
    onText: asFunction(options.onText),
    onInteraction: asFunction(options.onInteraction),
    // Opt-in live trajectory telemetry; absent means no events are built.
    onTrajectory: asFunction(options.onTrajectory),
    now: typeof options.now === 'function' ? options.now : Date.now,
    // Durable-session seam. `nativeSessionId` resumes an existing persisted
    // thread; `onSession` is awaited the moment the id exists so the caller can
    // record it before the first turn runs.
    nativeSessionId: typeof options.nativeSessionId === 'string' && options.nativeSessionId
      ? options.nativeSessionId
      : null,
    onSession: asFunction(options.onSession),
    threadTitle: cleanThreadTitle(options.threadTitle),
    // Opt-in steering seam. `onControl` is called once, exactly when the native turn has started
    // and owns an id; the control object can nudge that one live turn and nothing else.
    onControl: asFunction(options.onControl),
    // Trusted-backend environment seam for the spawned app-server. The adapter never derives this
    // from the worktree, the request or HTTP: it is the exact plain object the backend approved, and
    // an absent value falls back to the inherited process environment.
    gitEnv: isObject(options.gitEnv) ? options.gitEnv : null,
    executionPolicy: validExecutionPolicy(options.executionPolicy),
    planningTools: agreeWithMode(validPlanningTools(options.planningTools), mode),
    spawnFn: options.spawnFn || spawn,
    timeoutMs: clampTimeout(options.timeoutMs),
  };
}

module.exports = {
  normalizeSessionOptions,
};
