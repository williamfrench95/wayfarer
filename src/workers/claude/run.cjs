'use strict';
// One Claude interactive turn. `runClaudeInteractive` validates the request,
// then hands it to a `ClaudeRun`, which owns the turn's collaborators:
//
//   RunCancellation       abort flag, SDK AbortController, caller signal
//   InteractionBroker     pending human questions/approvals
//   NativeToolPolicy      fail-closed tool denial (also the PreToolUse hook)
//   NativePermissionRequester / PermissionGate   the `canUseTool` decisions
//   SteeringChannel       optional live input stream (`onControl`)
//   IteratorCloser        bounded close of the native iterator
//
// The adapter deliberately has no idle timeout. A question may stay open until
// the caller aborts it; cancellation propagates through the SDK
// AbortController and every pending onInteraction callback. The caller owns
// the runtime deadline/kill decision.

const { ERROR_LIMIT } = require('./limits.cjs');
const { abortWaiter, nextStep } = require('./sdk.cjs');
const { cleanText } = require('./text.cjs');
const { resultOf } = require('./results.cjs');
const { processMessage } = require('./messages.cjs');
const { RunCancellation } = require('./cancellation.cjs');
const { InteractionBroker } = require('./interactions.cjs');
const { NativeToolPolicy } = require('./native-policy.cjs');
const { NativePermissionRequester } = require('./native-permission.cjs');
const { PermissionGate } = require('./permission-gate.cjs');
const { SteeringChannel } = require('./steering-channel.cjs');
const { IteratorCloser, openIterator } = require('./native-stream.cjs');
const { planRun, readRunParams } = require('./run-plan.cjs');
const { createRunState } = require('./run-state.cjs');
const { applySystemPrompt, applyTrustedCacheEnvironment, buildQueryOptions } = require('./run-options.cjs');
const { resolveBoundary } = require('./run-boundary.cjs');
const { settleRun, streamErrorOutcome } = require('./run-outcome.cjs');

class ClaudeRun {
  #params;
  #plan;
  #state;
  #cancellation;
  #broker;
  #nativePolicy;
  #gate;
  #steering;
  #closer = null;

  constructor({ params, plan, state }) {
    this.#params = params;
    this.#plan = plan;
    this.#state = state;
    this.#cancellation = new RunCancellation({ externalSignal: params.externalSignal });
    this.#broker = new InteractionBroker({
      onInteraction: params.onInteraction, cancellation: this.#cancellation, state,
    });
    this.#nativePolicy = new NativeToolPolicy({ plan, worktree: params.worktree, cancellation: this.#cancellation });
    this.#gate = new PermissionGate({
      plan,
      worktree: params.worktree,
      cancellation: this.#cancellation,
      broker: this.#broker,
      nativePolicy: this.#nativePolicy,
      nativePermission: new NativePermissionRequester({
        plan,
        worktree: params.worktree,
        sessionRules: state.sessionRules,
        cancellation: this.#cancellation,
        broker: this.#broker,
        nativePolicy: this.#nativePolicy,
      }),
    });
    this.#steering = params.onControl ? new SteeringChannel({ prompt: params.prompt, session: state.session }) : null;
  }

  async execute() {
    const params = this.#params;
    this.#cancellation.attach();
    const options = this.#prepareOptions();
    if (options.error) return this.#reject(options.error);
    const blocked = await resolveBoundary({
      plan: this.#plan, params, state: this.#state, options: options.value, cancellation: this.#cancellation,
    });
    if (blocked) return this.#reject(blocked);
    const streamed = await this.#drive(options.value);
    if (streamed) return streamed.result;
    return this.#finish(this.#settle());
  }

  /** A pre-flight rejection: nothing reached the SDK, so no trajectory is published. */
  #reject({ code, message }) {
    this.#cancellation.detach();
    return resultOf('error', this.#state, this.#params.requestedModel, { code, message });
  }

  /**
   * Build the SDK options. An unresolvable trusted cache root is the one
   * failure here; it surfaces as `invalid_execution_policy`.
   */
  #prepareOptions() {
    const params = this.#params;
    const plan = this.#plan;
    const options = buildQueryOptions({
      params,
      plan,
      worktree: params.worktree,
      canUseTool: (toolName, toolInput, context) => this.#gate.canUseTool(toolName, toolInput, context),
      nativePolicy: this.#nativePolicy,
      abortController: this.#cancellation.controller,
    });
    try {
      applyTrustedCacheEnvironment(options, { plan, gitEnv: params.gitEnv });
    } catch (error) {
      return { error: { code: 'invalid_execution_policy', message: error.message } };
    }
    applySystemPrompt(options, plan);
    return { value: options };
  }

  /**
   * Close the trajectory exactly once, on every terminal path that reached the
   * SDK. Validation failures return before `start()`, so they publish nothing.
   * Only the model the stream actually reported is published here: the
   * requested model is never presented as a verified fact.
   */
  #finish({ kind, result }) {
    this.#state.trajectory.complete(kind, this.#state.model);
    return result;
  }

  #settle() {
    return settleRun({
      state: this.#state,
      requestedModel: this.#params.requestedModel,
      plan: this.#plan,
      cancellation: this.#cancellation,
      gate: this.#gate,
      broker: this.#broker,
      steering: this.#steering,
    });
  }

  /**
   * Run the stream to its end. Resolves `{ result }` (trajectory already
   * closed) when the stream failed in a way that has its own code, otherwise
   * null and the caller settles from the recorded state.
   *
   * Cleanup order on every path: retire the control, close the iterator, close
   * the input stream, drop the waiter and the caller-signal listener.
   */
  async #drive(options) {
    const waiter = abortWaiter(this.#params.externalSignal);
    try {
      await this.#consume(options, waiter);
      return null;
    } catch (error) {
      const outcome = streamErrorOutcome(error, {
        state: this.#state, requestedModel: this.#params.requestedModel, cancellation: this.#cancellation,
      });
      return outcome && { result: this.#finish(outcome) };
    } finally {
      // A steered run owns exactly one stream, so a later `steer` must be
      // refused rather than parked behind a closed pump.
      this.#steering?.retire();
      await this.#closer?.close();
      if (this.#steering) {
        try { await this.#steering.close(); } catch { /* best-effort cleanup */ }
      }
      waiter.dispose();
      this.#cancellation.detach();
    }
  }

  async #consume(options, waiter) {
    const params = this.#params;
    const state = this.#state;
    state.trajectory.start(state.model);
    if (state.boundaryNotice) state.trajectory.event('running', { model: state.model, summary: 'permissions', detail: state.boundaryNotice });
    const iterable = await Promise.resolve(params.queryFn({
      prompt: this.#steering ? this.#steering.input : params.prompt,
      options,
    }));
    this.#nativePolicy.attachQuery(iterable);
    const iterator = openIterator(iterable);
    await this.#handOverControl();
    this.#closer = new IteratorCloser({ iterator });
    await this.#readMessages(iterator, waiter);
  }

  /**
   * The control is handed over only once the run owns the native iterator, so
   * an admitted steer can never be parked behind a stream nobody consumes.
   */
  async #handOverControl() {
    const { onControl } = this.#params;
    if (!this.#steering || !onControl) return;
    try {
      await onControl(this.#steering.control);
    } catch (error) {
      const failure = new Error(cleanText(error?.message || error || 'The onControl callback failed.', ERROR_LIMIT));
      failure.code = 'control_callback_failed';
      this.#state.error = failure.message;
      throw failure;
    }
  }

  async #readMessages(iterator, waiter) {
    while (true) {
      const step = await Promise.race([nextStep(iterator), waiter.promise]);
      if (step.aborted) {
        this.#cancellation.abort();
        await this.#closer.close();
        break;
      }
      if (step.error) throw step.error;
      if (step.done) {
        await this.#closer.close();
        break;
      }
      // Awaited so an async onSession callback settles inside the turn before
      // the text that follows it is delivered.
      await processMessage(step.value, this.#state, this.#params.onText);
      await this.#steering?.closeAfterResult(step.value);
    }
  }
}

async function runClaudeInteractive(input = {}) {
  const params = readRunParams(input);
  const state = createRunState(params);
  const planned = planRun(params);
  if (planned.error) return resultOf('error', state, params.requestedModel, planned.error);
  state.nativeProfile = planned.plan.nativeProfile;
  return new ClaudeRun({ params, plan: planned.plan, state }).execute();
}

module.exports = { runClaudeInteractive };
