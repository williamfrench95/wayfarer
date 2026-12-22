'use strict';
// PAYLOAD SHAPES (verified against `codex app-server generate-json-schema` for
// the installed CLI, and `codex app-server --help`):
//   * initialize        {clientInfo:{name,version}, capabilities:{experimentalApi}}
//   * thread/start      {cwd, model, sandbox:"read-only", approvalPolicy,
//                        approvalsReviewer, ephemeral, developerInstructions}
//   * thread/resume     {threadId, model, sandbox:"read-only", approvalPolicy,
//                        approvalsReviewer} - the durable-session path.
//   * turn/start        {threadId, input:[{type:"text",text}], model, effort,
//                        sandboxPolicy:{type:"readOnly",networkAccess:false},
//                        collaborationMode:{mode,settings:{model,
//                        reasoning_effort,developer_instructions}}}
//   * item/tool/requestUserInput -> {answers:{<questionId>:{answers:[...]}}}
//   * item/commandExecution|fileChange/requestApproval ->
//                        {decision:"accept"|"acceptForSession"|"decline"|"cancel"}
//   * item/permissions/requestApproval -> {permissions, scope}
//   * applyPatchApproval|execCommandApproval -> {decision:ReviewDecision}
//   * item/agentMessage/delta -> {delta,itemId,threadId,turnId}
//   * item/plan/delta         -> {delta,itemId,threadId,turnId}
//   * item/completed          -> {item:{id,type:"agentMessage"|"plan",text}}
//
// DURABLE NATIVE SESSIONS. `thread/start` now passes `ephemeral: false`, so the
// app-server persists a rollout and the session id survives this process. When
// the caller supplies `nativeSessionId`, the adapter resumes that thread with
// `thread/resume` instead of creating a new one; a resume that the server
// refuses (for example `no rollout found for thread id ...`) is an explicit
// error and is NEVER downgraded to a fresh thread. The id the run owns is
// reported twice: synchronously in the resolved result as `nativeSessionId`,
// and the moment it exists through `onSession(sessionId)`. `onSession` is
// awaited before `turn/start` so a backend can persist the handle first; a
// throwing handler fails the run with its own message instead of being
// swallowed, which keeps "the session was never recorded" from looking like a
// successful turn.
//
// NATIVE TITLE. The optional backend-supplied `threadTitle` is bounded to 200
// characters and one line. After start/resume verifies the native id and
// onSession records it, thread/name/set receives {threadId,name}. This advisory
// request runs without waiting before turn/start, expires after one second, and
// is cleaned up on reply or teardown. Unsupported/silent naming cannot fail or
// delay the main turn. No title is inferred from prompt text, so process-scoped
// Git guidance stays in the unchanged task payload, never in the supplied name.
//
// WHY `collaborationMode` AND WHY `experimentalApi`. `collaborationMode` is the
// only way to ask app-server for the Plan preset; the installed schema marks it
// EXPERIMENTAL and describes it as taking precedence over model / effort /
// developer instructions, so the model and effort are repeated inside
// `settings`. `developer_instructions: null` means "use the built-in
// instructions for the selected mode". Declaring `experimentalApi` is a
// protocol opt-in, not a permission grant.
const { trustedWriteRoots } = require('../../shared/execution-scope.cjs');
const { MODE } = require('../../shared/planning-tools.cjs');
const { isObject } = require('../../shared/validate.cjs');
const {
  GUARD_INSTRUCTIONS, PLANNING_BUILD_GUARD_INSTRUCTIONS, PLANNING_GUARD_INSTRUCTIONS, nativeInstructions,
} = require('./instructions.cjs');
const {
  MISSING_SESSION_PATTERN, MODE_DEFAULT, NATIVE_SESSION_MISSING_CODE,
} = require('./protocol.cjs');
const { errorMessageOf } = require('./usage-errors.cjs');

/** The thread id from a `thread/start` or `thread/resume` response, whichever shape it takes. */
function readThreadId(response) {
  if (!isObject(response)) return null;
  if (isObject(response.thread) && typeof response.thread.id === 'string') return response.thread.id;
  if (typeof response.threadId === 'string') return response.threadId;
  if (typeof response.id === 'string') return response.id;
  return null;
}

/**
 * Builds and sends the thread-level requests of one session. The sandbox, approval routing and
 * developer instructions are pinned on every call, because resuming is a new app-server process.
 */
class ThreadRequests {
  /**
   * @param {{rpc: object, model: string, effort: ?string, prompt: string, worktree: string,
   *   mode: string, executionPolicy: ?object, planningTools: ?object}} deps
   */
  constructor({ rpc, model, effort, prompt, worktree, mode, executionPolicy, planningTools }) {
    this.rpc = rpc;
    this.model = model;
    this.effort = effort;
    this.prompt = prompt;
    this.worktree = worktree;
    this.mode = mode;
    this.executionPolicy = executionPolicy;
    this.planningTools = planningTools;
  }

  /**
   * Create a durable native thread. `ephemeral: false` is what makes the
   * rollout persist, so the returned id can be resumed by a later run.
   */
  start() {
    return this.rpc.request('thread/start', {
      cwd: this.worktree,
      model: this.model || null,
      sandbox: this.#nativeBuild() ? 'workspace-write' : 'read-only',
      ...(this.executionPolicy ? { config: this.#sandboxConfig() } : {}),
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      ephemeral: false,
      developerInstructions: this.#developerInstructions(),
    });
  }

  /**
   * Reopen an existing durable thread. The read-only and approval constraints
   * are passed again because resuming is a new app-server process; the thread is
   * never silently replaced when the server does not know the id.
   */
  resume(threadId) {
    return this.rpc.request('thread/resume', {
      threadId,
      model: this.model || null,
      sandbox: this.#nativeBuild() ? 'workspace-write' : 'read-only',
      ...(this.executionPolicy ? { cwd: this.worktree, config: this.#sandboxConfig() } : {}),
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      // Submit the requested guard; do not interpret a resume acknowledgement as
      // a durable policy migration or repair for a future desktop resume. Local
      // CLI 0.153.4 diagnostics explicitly allow ignoring developerInstructions
      // overrides on loaded/running threads. The schema does not promise that
      // an unloaded resume replaces previously stored developer messages.
      developerInstructions: this.#developerInstructions(),
    }).catch(error => {
      const message = errorMessageOf(error);
      if (!MISSING_SESSION_PATTERN.test(message)) throw error;
      // Fail closed: no implicit `thread/start` fallback for an unknown id. The machine-readable
      // code is attached only here, where the server itself disowned the id before any turn ran.
      const missing = new Error(`codex app-server could not resume native session ${threadId}: ${message}`);
      missing.errorCode = NATIVE_SESSION_MISSING_CODE;
      throw missing;
    });
  }

  /** The `turn/start` parameters for the thread this session opened. */
  turnParams(threadId) {
    const settings = { model: this.model };
    if (this.effort) settings.reasoning_effort = this.effort;
    settings.developer_instructions = null;
    return {
      threadId,
      input: [{ type: 'text', text: this.prompt }],
      model: this.model || null,
      effort: this.effort || null,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: this.#sandboxPolicy(),
      ...(this.executionPolicy ? { cwd: this.worktree } : {}),
      collaborationMode: { mode: this.mode, settings },
    };
  }

  /**
   * The read-only guard, plus the planning delegation policy ONLY when the seam
   * validated. A Build seam swaps the read-only posture for the Build posture
   * (local worktree still read-only, but the owned service_write is available for
   * an explicit user-requested mutation). Absent planningTools returns the
   * original GUARD_INSTRUCTIONS unchanged, so the previous behavior is preserved
   * exactly; so does a plan seam.
   */
  #developerInstructions() {
    if (this.executionPolicy) return nativeInstructions(this.executionPolicy, this.mode, this.planningTools);
    if (!this.planningTools) return GUARD_INSTRUCTIONS;
    return this.planningTools.mode === MODE.build
      ? PLANNING_BUILD_GUARD_INSTRUCTIONS : PLANNING_GUARD_INSTRUCTIONS;
  }

  #nativeBuild() {
    return !!this.executionPolicy && this.mode === MODE_DEFAULT;
  }

  /** Pin the initial/resumed thread configuration too, before a turn can run. */
  #sandboxConfig() {
    return { 'sandbox_workspace_write.writable_roots': this.#nativeBuild() ? trustedWriteRoots(this.executionPolicy) : [],
      'sandbox_workspace_write.network_access': this.executionPolicy?.networkAccess === true,
      'sandbox_workspace_write.exclude_tmpdir_env_var': true,
      'sandbox_workspace_write.exclude_slash_tmp': true };
  }

  #sandboxPolicy() {
    return this.#nativeBuild() ? { type: 'workspaceWrite', writableRoots: trustedWriteRoots(this.executionPolicy),
      networkAccess: this.executionPolicy.networkAccess === true, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
      : { type: 'readOnly', networkAccess: this.executionPolicy?.networkAccess === true };
  }
}

module.exports = {
  ThreadRequests,
  readThreadId,
};
