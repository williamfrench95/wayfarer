'use strict';
const { isObject } = require('../../shared/validate.cjs');
const { asText } = require('./strings.cjs');
const { errorMessageOf, normalizeUsage } = require('./usage-errors.cjs');

const DELTA_METHODS = ['item/agentMessage/delta', 'item/plan/delta'];

/**
 * Consumes the app-server's notifications for the owned turn: text goes to `output`, tool and
 * reasoning lifecycle to `trajectory`, and the turn's usage, last error and terminal outcome are
 * kept here. Everything that names another thread or turn is ignored.
 */
class TurnNotifications {
  usage = null;
  lastError = null;

  /**
   * @param {{identity: object, trajectory: object, output: object, steering: object,
   *   finish: function(object): void}} deps
   */
  constructor({ identity, trajectory, output, steering, finish }) {
    this.identity = identity;
    this.trajectory = trajectory;
    this.output = output;
    this.steering = steering;
    this.finish = finish;
  }

  handle(method, params) {
    const trajectory = this.trajectory;
    trajectory.heartbeat();
    if (DELTA_METHODS.includes(method)) return this.#delta(params);
    if (method === 'turn/started') return this.#turnStarted(params);
    if (method === 'item/started') return trajectory.itemStarted(params);
    if (method === 'item/completed') return this.#itemCompleted(params);
    if (method === 'item/commandExecution/outputDelta') return trajectory.commandOutput(params);
    if (method === 'item/mcpToolCall/progress') return trajectory.mcpProgress(params);
    if (method === 'item/reasoning/summaryTextDelta') return trajectory.reasoningSummary(params, false);
    if (method === 'item/reasoning/summaryPartAdded') return trajectory.reasoningSummary(params, true);
    if (method === 'turn/completed') return this.#turnCompleted(params);
    if (method === 'thread/tokenUsage/updated') return this.#tokenUsage(params);
    if (method === 'error') return this.#error(params);
  }

  #turnStarted(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p)) return;
    const turn = isObject(p.turn) ? p.turn : null;
    if (turn && this.identity.turnId === null && typeof turn.id === 'string') this.identity.turnId = turn.id;
    // `turn/started` is the earliest the native turn is known to exist; publishing here keeps the
    // seam ahead of any item data, and the once-only guard makes the later RPC-ack call a no-op.
    if (this.identity.turnId) this.steering.publish();
    this.trajectory.turnStarted();
  }

  #delta(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p)) return;
    this.output.delta(p.itemId, asText(p.delta));
  }

  #itemCompleted(params) {
    const p = isObject(params) ? params : {};
    const item = isObject(p.item) ? p.item : null;
    if (!item || !this.identity.belongsToCurrentTurn(p)) return;
    if (this.trajectory.itemCompleted(item)) return;
    this.output.completed(item);
  }

  #tokenUsage(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.sameThread(p)) return;
    const usage = normalizeUsage(p.tokenUsage);
    if (usage) this.usage = usage;
  }

  #error(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.sameThread(p)) return;
    const error = isObject(p.error) ? p.error : {};
    this.lastError = {
      info: error.codexErrorInfo,
      message: errorMessageOf(error),
      willRetry: p.willRetry === true,
    };
  }

  #turnCompleted(params) {
    const p = isObject(params) ? params : {};
    const turn = isObject(p.turn) ? p.turn : {};
    if (!this.identity.sameThread(p) || !this.identity.sameTurn(turn.id)) return;
    this.finish({
      status: typeof turn.status === 'string' ? turn.status : 'completed',
      error: isObject(turn.error) ? turn.error : null,
    });
  }
}

module.exports = {
  TurnNotifications,
};
