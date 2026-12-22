'use strict';
const { isObject } = require('../../shared/validate.cjs');
const { ApprovalHandler } = require('./approvals.cjs');
const { buildArgs, buildSpawnEnv } = require('./config-args.cjs');
const { ELICITATION_METHOD, ElicitationHandler } = require('./elicitation.cjs');
const { ThreadIdentity } = require('./identity.cjs');
const { createAsk } = require('./interaction.cjs');
const { SessionLifecycle } = require('./lifecycle.cjs');
const { THREAD_TITLE_TIMEOUT_MS } = require('./limits.cjs');
const { TurnNotifications } = require('./notifications.cjs');
const { OutputText } = require('./output-text.cjs');
const { AppServerProcess } = require('./process.cjs');
const { CLIENT_INFO } = require('./protocol.cjs');
const { QuestionHandler } = require('./questions.cjs');
const { buildResult } = require('./result.cjs');
const { LineFramer, RpcChannel } = require('./rpc.cjs');
const { normalizeSessionOptions } = require('./session-options.cjs');
const { SteeringSeam } = require('./steering.cjs');
const { ThreadRequests, readThreadId } = require('./thread-requests.cjs');
const { TrajectoryReporter } = require('./trajectory.cjs');

/**
 * One live `codex app-server` conversation. The session only sequences the startup chain
 * (`initialize` -> thread -> `turn/start` -> wait for the outcome) and wires its collaborators
 * together; each of them owns one slice of state:
 * identity (thread/turn ids), lifecycle (how the run ends), rpc (framing and pending requests),
 * process (the child), output (assistant text), trajectory (telemetry), notifications,
 * approvals / elicitation / questions (server requests) and steering.
 */
class CodexInteractiveSession {
  #config;
  #returnedModel = null;
  #identity = new ThreadIdentity();
  #lifecycle;
  #rpc;
  #process;
  #framer;
  #output;
  #trajectory;
  #steering;
  #notifications;
  #threads;
  #approvals;
  #elicitation;
  #questions;

  constructor(options) {
    const config = normalizeSessionOptions(options);
    this.#config = config;
    const identity = this.#identity;
    this.#trajectory = new TrajectoryReporter({ onTrajectory: config.onTrajectory, now: config.now, identity });
    this.#output = new OutputText({ onText: config.onText });
    this.#rpc = new RpcChannel({
      stdin: () => this.#process.stdin(),
      isClosed: () => this.#lifecycle.closed,
      isEnded: () => this.#lifecycle.isOver,
      endReason: () => this.#lifecycle.failureReason(),
      onReply: (method, result) => this.#adoptTurnFromReply(method, result),
      onRequest: (id, method, params) => this.#handleServerRequest(id, method, params),
      onNotification: (method, params) => this.#notifications.handle(method, params),
    });
    this.#lifecycle = new SessionLifecycle({
      signal: config.signal,
      timeoutMs: config.timeoutMs,
      identity,
      settlePending: () => this.#rpc.settlePending(),
      sendInterrupt: params => this.#rpc.post('turn/interrupt', params),
      terminateProcess: () => this.#process.terminate(),
    });
    this.#framer = new LineFramer({
      onLine: line => this.#rpc.handleLine(line),
      onFault: reason => this.#lifecycle.fail(reason),
    });
    this.#process = new AppServerProcess({
      spawnFn: config.spawnFn,
      executable: config.executable,
      worktree: config.worktree,
      onStdout: chunk => this.#framer.push(chunk),
      onError: reason => this.#lifecycle.fail(reason),
      // An exit after the session already settled is the expected end of teardown, not a failure.
      onExit: reason => {
        if (!this.#lifecycle.finished) this.#lifecycle.fail(this.#lifecycle.childFailed || reason);
      },
    });
    this.#wireCollaborators(config);
  }

  #wireCollaborators(config) {
    const rpc = this.#rpc;
    const identity = this.#identity;
    const lifecycle = this.#lifecycle;
    const ask = createAsk(config.onInteraction);
    this.#steering = new SteeringSeam({
      rpc,
      identity,
      onControl: config.onControl,
      isOver: () => lifecycle.finished || lifecycle.cancelled || lifecycle.closed,
    });
    this.#notifications = new TurnNotifications({
      identity,
      trajectory: this.#trajectory,
      output: this.#output,
      steering: this.#steering,
      finish: outcome => lifecycle.finish(outcome),
    });
    this.#approvals = new ApprovalHandler({
      rpc,
      identity,
      ask,
      executionPolicy: config.executionPolicy,
      mode: config.mode,
      worktree: config.worktree,
      cancel: reason => lifecycle.cancel(reason),
    });
    this.#elicitation = new ElicitationHandler({
      rpc, identity, ask, executionPolicy: config.executionPolicy, planningTools: config.planningTools,
    });
    this.#questions = new QuestionHandler({ rpc, identity, ask });
    this.#threads = new ThreadRequests({
      rpc,
      model: config.model,
      effort: config.effort,
      prompt: config.prompt,
      worktree: config.worktree,
      mode: config.mode,
      executionPolicy: config.executionPolicy,
      planningTools: config.planningTools,
    });
  }

  async run() {
    const config = this.#config;
    const lifecycle = this.#lifecycle;
    const rpc = this.#rpc;
    // The run reached the adapter seam. The model is unknown until the app-server reports one, so
    // nothing is published here as a verified model.
    this.#trajectory.emit('starting', { model: null });
    try {
      // The abort hook is installed before the process exists: a signal that is
      // already aborted (or fires while the startup RPCs run) must settle the
      // session instead of starting work that is immediately torn down.
      lifecycle.bindAbort();
      if (lifecycle.cancelled) return this.#result(null);
      this.#process.spawn(
        buildArgs(config.planningTools, config.executionPolicy),
        // Exactly the backend-supplied environment, or the inherited one, with only the owned
        // planning variables merged on top when the seam validated; no discovery happens here.
        buildSpawnEnv(config.gitEnv, config.planningTools),
      );
      lifecycle.startDeadline();

      await rpc.request('initialize', {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      });
      rpc.notify('initialized');

      const opened = config.nativeSessionId
        ? await this.#threads.resume(config.nativeSessionId)
        : await this.#threads.start();
      this.#adoptThread(opened);
      // The id exists before the turn runs, so the caller records it now and a
      // persistence failure stops the run instead of producing an orphan turn.
      await this.#publishSession();
      this.#nameThread();

      const turn = await rpc.request('turn/start', this.#threads.turnParams(this.#identity.threadId));
      this.#adoptTurnFromAck(turn);
      if (lifecycle.cancelled) lifecycle.interrupt();

      const outcome = await lifecycle.outcome;
      return this.#result(outcome);
    } catch (error) {
      return this.#result({ status: 'failed', error: null, thrown: error });
    } finally {
      rpc.settlePending();
      await lifecycle.teardown();
    }
  }

  /** Record the thread the server opened, refusing a missing id or a silent fork of a resumed one. */
  #adoptThread(opened) {
    const identity = this.#identity;
    identity.threadId = readThreadId(opened);
    this.#returnedModel = isObject(opened) && typeof opened.model === 'string' ? opened.model : null;
    // Only the model the app-server itself reported is a verified fact.
    if (this.#returnedModel) this.#trajectory.verifiedModel = this.#returnedModel;
    if (!identity.threadId) throw new Error('codex app-server did not return a thread id');
    // A resumed run must stay on the id it asked for. A different id means the
    // server opened another thread, which is a silent fork and is refused.
    const requested = this.#config.nativeSessionId;
    if (requested && identity.threadId !== requested) {
      throw new Error(`codex app-server resumed a different thread (${identity.threadId}) than requested (${requested})`);
    }
  }

  /**
   * The `turn/start` reply names the owned turn. It is adopted synchronously, before the
   * awaiting microtask runs, so a notification that shares this stdout chunk is still
   * attributed to the right turn instead of slipping through while `turnId` is still null.
   */
  #adoptTurnFromReply(method, result) {
    if (method === 'turn/start' && !this.#identity.turnId && isObject(result)
      && isObject(result.turn) && typeof result.turn.id === 'string') {
      this.#identity.turnId = result.turn.id;
    }
  }

  /**
   * `turnId` is normally already set synchronously by the reply handler; this only fills it in
   * (never clears it) so the owned turn is never forgotten after it was adopted. The acknowledged
   * id also covers a server that announces the turn only in the reply; with no id there is nothing
   * to address, so no control is published.
   */
  #adoptTurnFromAck(turn) {
    const identity = this.#identity;
    if (!identity.turnId && isObject(turn) && isObject(turn.turn) && typeof turn.turn.id === 'string') {
      identity.turnId = turn.turn.id;
    }
    if (identity.turnId) this.#steering.publish();
  }

  /**
   * Hand the native id to the caller. Awaited before `turn/start`, so a backend
   * that persists the handle has it recorded first; a throwing handler is a
   * reported failure, never a silent swallow.
   */
  async #publishSession() {
    if (!this.#config.onSession) return;
    await this.#config.onSession(this.#identity.threadId);
  }

  /**
   * Advisory `thread/name/set`, deliberately outside the awaited startup chain: unsupported or
   * silent naming can neither fail nor delay the turn.
   */
  #nameThread() {
    const lifecycle = this.#lifecycle;
    const { threadTitle } = this.#config;
    const { threadId } = this.#identity;
    if (!threadTitle || !threadId || lifecycle.finished || lifecycle.cancelled || lifecycle.closed) return;
    this.#rpc.advisory('thread/name/set', { threadId, name: threadTitle }, THREAD_TITLE_TIMEOUT_MS);
  }

  /** Server -> client requests: an elicitation, an approval or a question; anything else is unimplemented. */
  #handleServerRequest(id, method, params) {
    const handler = method === ELICITATION_METHOD
      ? this.#elicitation.resolve(id, params)
      : this.#approvals.handle(id, method, params) || this.#questionFor(id, method, params);
    if (handler) {
      Promise.resolve(handler)
        .then(() => undefined)
        .catch(() => { this.#rpc.replyError(id, -32603, 'cockpit interaction failed'); });
      return;
    }
    this.#rpc.replyError(id, -32601, `cockpit does not implement ${method}`);
  }

  #questionFor(id, method, params) {
    if (method !== 'item/tool/requestUserInput') return null;
    return this.#questions.resolve(id, params);
  }

  /**
   * The single settlement point. Emits exactly one terminal `completed` trajectory event carrying
   * the run's own outcome kind, then returns the result.
   */
  #result(outcome) {
    const lifecycle = this.#lifecycle;
    const value = buildResult(outcome, {
      text: this.#output.text(),
      model: this.#returnedModel || this.#config.model || null,
      usage: this.#notifications.usage,
      nativeSessionId: this.#identity.threadId || this.#config.nativeSessionId,
      childFailed: lifecycle.childFailed,
      timedOut: lifecycle.timedOut,
      timeoutMs: this.#config.timeoutMs,
      cancelled: lifecycle.cancelled,
      cancelReason: lifecycle.cancelReason,
      lastError: this.#notifications.lastError,
      truncated: this.#output.truncated,
    });
    const kind = value.kind === 'ok' || value.kind === 'quota' || value.kind === 'rejected' ? value.kind : 'error';
    this.#trajectory.complete(kind);
    return value;
  }
}

module.exports = {
  CodexInteractiveSession,
};
