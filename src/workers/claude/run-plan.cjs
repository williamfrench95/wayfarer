'use strict';
// Reading and validating the caller's run request. `readRunParams` only
// coerces shapes (no validation, no side effects); `planRun` then validates in
// a fixed order and either returns the first `{ error }` or the derived
// `{ plan }` that decides tools, permission mode and the native profile.

const { canonicalScopeRoot, scopeContains, trustedWriteRoots } = require('../../shared/execution-scope.cjs');
const { MODE, normalizeSeam } = require('../../shared/planning-tools.cjs');
const { isObject, isPlainObject } = require('../../shared/validate.cjs');
const { ALLOWED_EFFORTS, ALLOWED_MODES, MODE_TO_PERMISSION, PROMPT_LIMIT } = require('./limits.cjs');
const { normalizeExecutionPolicy } = require('./execution-policy.cjs');
const { SESSION_ID_LIMIT, normalizeSessionId } = require('./session.cjs');
const { normalizeSessionRules } = require('./session-rules.cjs');
const { defaultQueryFn } = require('./sdk.cjs');
const { PLANNING_MCP_BUILD_TOOL_NAMES, PLANNING_MCP_REVIEW_TOOL_NAMES, PLANNING_MCP_TOOL_NAMES } = require('./tools.cjs');
const optionalString = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const optionalFunction = value => (typeof value === 'function' ? value : null);

/** Coerce the raw input into the typed values the run works with. */
function readRunParams(input) {
  const params = isObject(input) ? input : {};
  const signal = params.signal;
  return {
    prompt: typeof params.prompt === 'string' ? params.prompt : '',
    requestedModel: optionalString(params.model),
    executable: optionalString(params.executable),
    worktree: optionalString(params.worktree),
    mode: params.mode === undefined ? 'plan' : params.mode,
    effort: typeof params.effort === 'string' && params.effort ? params.effort : null,
    externalSignal: signal && typeof signal.addEventListener === 'function' ? signal : null,
    onInteraction: optionalFunction(params.onInteraction),
    onText: optionalFunction(params.onText),
    onSession: optionalFunction(params.onSession),
    // Optional active-run steering hook. Absent means the string prompt path and
    // no control object at all.
    onControl: optionalFunction(params.onControl),
    // Caller-verified subprocess environment (git identity and friends). The
    // adapter does no git discovery of its own and substitutes nothing: a plain
    // object is passed to the SDK's own `env` option, and an absent/invalid value
    // leaves the SDK default and every credential path untouched.
    gitEnv: isPlainObject(params.gitEnv) ? { ...params.gitEnv } : null,
    // Opt-in live trajectory telemetry. Absent means no events are ever built.
    onTrajectory: optionalFunction(params.onTrajectory),
    now: params.now,
    // Caller-supplied native session to resume. `resume` is the SDK option and
    // only accepts a UUID. An absent value means "new session"; a present but
    // malformed value is rejected before the SDK is ever called, because silently
    // starting a fresh session would break the backend's conversation lineage.
    rawRequestedSessionId: typeof params.nativeSessionId === 'string'
      ? params.nativeSessionId.trim().slice(0, SESSION_ID_LIMIT)
      : '',
    resumeSessionId: normalizeSessionId(params.nativeSessionId),
    queryFn: optionalFunction(params.queryFn) || defaultQueryFn,
    // Optional read-only planning seam from the trusted backend. A malformed or
    // out-of-policy value is treated as absent, never as a hard failure: the seam
    // is an enhancement, and refusing a whole turn over a bad optional URL would
    // be worse than the previous read-only behavior.
    planning: normalizeSeam(params.planningTools),
    // Session permission rules ("Allow for session"): never written to native
    // settings; never honoured in Plan.
    sessionRules: normalizeSessionRules(params.sessionRules),
    executionPolicyInput: params.executionPolicy,
    probeSandbox: params.probeSandbox === true,
  };
}

/**
 * The seam's own mode decides the allowlist. A review scope is honored in either
 * SDK permission mode (it is read-only either way); a Build seam is only honored
 * for a Build-mode turn, since a plan-mode turn must never receive the mutation
 * helper whatever the seam claims. The parent re-checks the live capability mode
 * again before any write.
 */
function planningToolNamesFor(planning, planMode) {
  if (planning === null) return PLANNING_MCP_TOOL_NAMES;
  if (planning.mode === MODE.build && !planMode) return PLANNING_MCP_BUILD_TOOL_NAMES;
  if (planning.mode === MODE.review) return PLANNING_MCP_REVIEW_TOOL_NAMES;
  return PLANNING_MCP_TOOL_NAMES;
}

const failure = (code, message) => ({ error: { code, message } });

function trustedProjectInvalid(executionPolicy, { worktree }, { planMode, planningReviewSeam }) {
  return executionPolicy?.trustedProject && (!canonicalScopeRoot(worktree) || planningReviewSeam
    || (!planMode && !trustedWriteRoots(executionPolicy).some(root => scopeContains(root, worktree))));
}

/** Validate the request in the contract's order and derive the run plan. */
function planRun(params) {
  const { prompt, mode, effort } = params;
  if (!prompt.trim()) return failure('invalid_prompt', 'A non-empty prompt is required.');
  if (prompt.length > PROMPT_LIMIT) return failure('prompt_too_large', `The prompt exceeds ${PROMPT_LIMIT} characters.`);
  if (typeof mode !== 'string' || !ALLOWED_MODES.has(mode)) {
    return failure('invalid_mode', 'Claude interactive mode must be "plan" or "build".');
  }
  const permissionMode = MODE_TO_PERMISSION[mode];
  const planMode = permissionMode === 'plan';
  const planning = params.planning;
  const planningSeam = planning !== null;
  const planningToolNames = planningToolNamesFor(planning, planMode);
  const planningBuildSeam = planningToolNames === PLANNING_MCP_BUILD_TOOL_NAMES;
  const planningReviewSeam = planningToolNames === PLANNING_MCP_REVIEW_TOOL_NAMES;
  const policyInput = params.executionPolicyInput;
  const executionPolicy = policyInput == null ? null : normalizeExecutionPolicy(policyInput);
  if (policyInput != null && !executionPolicy) {
    return failure('invalid_execution_policy', 'Native execution policy requires absolute readRoots/writeRoots and optional protectedRoots arrays.');
  }
  if (trustedProjectInvalid(executionPolicy, params, { planMode, planningReviewSeam })) {
    return failure('invalid_execution_policy', 'Trusted project requires a canonical worktree, a top-level session and a Build grant covering cwd.');
  }
  if (effort && !ALLOWED_EFFORTS.has(effort)) {
    return failure('invalid_effort', 'Claude interactive effort must be low, medium, high, xhigh or max.');
  }
  // A supplied handle must be a resumable UUID. Absent/null is a new session;
  // a non-empty but invalid value is refused so the adapter never silently
  // starts a fresh conversation under the caller's broken lineage.
  if (params.rawRequestedSessionId && !params.resumeSessionId) {
    return failure('invalid_session_id', 'Claude nativeSessionId must be a UUID or omitted for a new session.');
  }
  if (params.externalSignal?.aborted) return failure('aborted', 'Claude interactive run was cancelled.');
  return {
    plan: {
      permissionMode, planMode, planning, planningSeam, planningToolNames, planningBuildSeam, planningReviewSeam,
      executionPolicy, nativeProfile: !!executionPolicy && !planningReviewSeam,
    },
  };
}

module.exports = { planRun, readRunParams };
