'use strict';
const { scrubSecrets } = require('../../shared/redaction.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { describeItem, isPlanningMcpItem, itemFailed } = require('./items.cjs');
const { asText } = require('./strings.cjs');
const {
  TRAJECTORY_DETAIL_LIMIT, TRAJECTORY_HEARTBEAT_MS, TRAJECTORY_ID_LIMIT, TRAJECTORY_MODEL_LIMIT,
  TRAJECTORY_OUTCOMES, TRAJECTORY_PARENT_LIMIT, TRAJECTORY_SUMMARY_LIMIT, TRAJECTORY_TOOL_LIMIT,
  strictTrajectoryToken, trajectoryText, trajectoryToken,
} = require('./trajectory-format.cjs');

/**
 * Opt-in live trajectory telemetry: aggregate fields stay content-free, the optional
 * summary/detail previews are bounded and best-effort redacted. Absent `onTrajectory` means no
 * event is ever built.
 *
 * `verifiedModel` is only ever the model the app-server reported, never the requested one; the
 * maps accumulate a bounded preview per item, and the seq counter is unbounded on purpose so a
 * long run keeps publishing.
 */
class TrajectoryReporter {
  verifiedModel = null;
  #seq = 0;
  #startedAt = null;
  #lastAt = null;
  #completed = false;
  #reasoningSummary = new Map();
  #reasoningEmitAt = new Map();
  #commandOutput = new Map();
  #commandEmitAt = new Map();
  // Item ids whose operation references a credential file: their previews are omitted.
  #unsafeItems = new Set();

  /**
   * @param {{onTrajectory: ?function(object): *, now: function(): number, identity: object}} deps
   */
  constructor({ onTrajectory, now, identity }) {
    this.onTrajectory = onTrajectory;
    this.now = now;
    this.identity = identity;
  }

  /**
   * Publish one provider-normalized live lifecycle event. Telemetry is advisory and non-blocking:
   * the callback is invoked synchronously and a throwing or rejecting one is swallowed, so
   * observing a turn can never fail it. Every published field is re-derived here, and the optional
   * summary/detail previews are bounded and secret-scrubbed.
   */
  emit(phase, options = {}) {
    if (!this.onTrajectory) return;
    const tool = isObject(options.tool) ? options.tool : null;
    const at = this.now();
    this.#seq += 1;
    if (this.#startedAt === null) this.#startedAt = at;
    this.#lastAt = at;
    const event = {
      seq: this.#seq,
      phase,
      at,
      elapsedMs: Math.max(0, at - this.#startedAt),
      heartbeat: options.heartbeat === true,
      model: trajectoryToken(options.model, TRAJECTORY_MODEL_LIMIT),
      tool: tool
        ? {
          name: trajectoryToken(tool.name, TRAJECTORY_TOOL_LIMIT),
          id: trajectoryToken(tool.id, TRAJECTORY_ID_LIMIT),
          status: tool.status === 'end' || tool.status === 'error' ? tool.status : 'start',
        }
        : null,
      summary: trajectoryText(options.summary, TRAJECTORY_SUMMARY_LIMIT),
      detail: trajectoryText(options.detail, TRAJECTORY_DETAIL_LIMIT),
      parentId: strictTrajectoryToken(options.parentId, TRAJECTORY_PARENT_LIMIT),
      outcome: phase === 'completed' && TRAJECTORY_OUTCOMES.has(options.outcome) ? options.outcome : null,
    };
    try {
      const value = this.onTrajectory(event);
      if (value && typeof value.then === 'function') value.catch(() => { /* telemetry never fails a turn */ });
    } catch { /* telemetry never fails a turn */ }
  }

  /** The single terminal event of the run: emitted once, carrying the run's own outcome kind. */
  complete(kind) {
    if (this.#completed) return;
    this.#completed = true;
    this.emit('completed', { model: this.verifiedModel, outcome: kind });
  }

  /** A frame-driven inactivity tick, throttled to one `running` heartbeat per interval. */
  heartbeat() {
    if (!this.onTrajectory) return;
    const at = this.now();
    if (this.#lastAt !== null && at - this.#lastAt < TRAJECTORY_HEARTBEAT_MS) return;
    this.emit('running', { model: this.verifiedModel, heartbeat: true });
  }

  turnStarted() {
    this.emit('running', { model: this.verifiedModel });
  }

  itemStarted(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p)) return;
    const item = isObject(p.item) ? p.item : null;
    if (!item) return;
    if (item.type === 'reasoning') {
      this.emit('thinking', { model: this.verifiedModel });
      return;
    }
    const described = describeItem(item);
    if (!described) return;
    if (described.unsafe && described.id) this.#unsafeItems.add(String(described.id));
    this.emit('tool', {
      model: isPlanningMcpItem(described) ? null : this.verifiedModel,
      tool: { name: described.name, id: described.id, status: 'start' },
      summary: described.summary, detail: described.detail, parentId: described.parentId,
    });
  }

  /**
   * A tool or reasoning item completed. Returns true when the item was one of those (and so is
   * not assistant text), whether or not anything was published.
   */
  itemCompleted(item) {
    // A tool lifecycle item completes here: the tool's own protocol completion, never a guess.
    const described = describeItem(item);
    if (described) {
      this.#toolCompleted(item, described);
      return true;
    }
    if (item.type !== 'reasoning') return false;
    const key = String(item.id);
    const summary = Array.isArray(item.summary) ? item.summary.join('\n') : '';
    const buffered = this.#reasoningSummary.get(key) || '';
    if (summary || buffered) this.emit('thinking', { model: this.verifiedModel, summary: summary || buffered });
    this.#reasoningSummary.delete(key);
    this.#reasoningEmitAt.delete(key);
    return true;
  }

  #toolCompleted(item, described) {
    const key = String(item.id);
    const unsafe = described.unsafe === true || this.#unsafeItems.has(key);
    const detail = unsafe ? null : (described.detail || this.#commandOutput.get(key) || null);
    this.emit('tool', {
      model: isPlanningMcpItem(described) ? null : this.verifiedModel,
      tool: { name: described.name, id: described.id, status: itemFailed(item) ? 'error' : 'end' },
      summary: described.summary, detail, parentId: described.parentId,
    });
    this.#commandOutput.delete(key);
    this.#commandEmitAt.delete(key);
    this.#unsafeItems.delete(key);
  }

  /**
   * Bounded, throttled command output. The accumulated raw tail is scrubbed BEFORE the tail slice,
   * so a key/value pair split across deltas still has its label when it is redacted. The preview is
   * published at most once per heartbeat interval, and no output is published for a recognised
   * credential-file operation.
   */
  commandOutput(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p) || !this.onTrajectory) return;
    const itemId = typeof p.itemId === 'string' ? p.itemId : null;
    const delta = asText(p.delta);
    if (!itemId || !delta) return;
    if (this.#unsafeItems.has(itemId)) return;
    // Accumulate a generous raw tail so a credential label and its value stay together; scrub the
    // whole accumulation, then keep the newest bounded preview.
    const next = ((this.#commandOutput.get(itemId) || '') + delta).slice(-TRAJECTORY_DETAIL_LIMIT * 4);
    this.#commandOutput.set(itemId, next);
    const at = this.now();
    const last = this.#commandEmitAt.get(itemId) || 0;
    if (at - last < TRAJECTORY_HEARTBEAT_MS) return;
    this.#commandEmitAt.set(itemId, at);
    this.emit('running', {
      model: this.verifiedModel,
      tool: { name: 'commandExecution', id: itemId },
      detail: scrubSecrets(next).slice(-TRAJECTORY_DETAIL_LIMIT),
    });
  }

  /** A bounded, secret-scrubbed MCP progress line, attributed to its own item. */
  mcpProgress(params) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p) || !this.onTrajectory) return;
    const message = asText(p.message);
    const itemId = typeof p.itemId === 'string' ? p.itemId : null;
    if (!message) return;
    this.emit('running', {
      model: this.verifiedModel,
      tool: itemId ? { name: 'mcpToolCall', id: itemId } : null,
      summary: message,
    });
  }

  /**
   * The provider's own reasoning summaries. Only the explicit `summaryTextDelta`/`summaryPartAdded`
   * events are read — never `item/reasoning/textDelta`, the raw reasoning stream and signature —
   * and the accumulated summary is published as a bounded, throttled `thinking` summary.
   */
  reasoningSummary(params, partAdded) {
    const p = isObject(params) ? params : {};
    if (!this.identity.belongsToCurrentTurn(p) || !this.onTrajectory) return;
    const itemId = typeof p.itemId === 'string' ? p.itemId : String(p.summaryIndex ?? '');
    if (!itemId) return;
    if (!partAdded) {
      const delta = asText(p.delta);
      if (!delta) return;
      this.#reasoningSummary.set(itemId,
        ((this.#reasoningSummary.get(itemId) || '') + delta).slice(-TRAJECTORY_DETAIL_LIMIT));
    }
    const at = this.now();
    const last = this.#reasoningEmitAt.get(itemId) || 0;
    if (!partAdded && at - last < TRAJECTORY_HEARTBEAT_MS) return;
    this.#reasoningEmitAt.set(itemId, at);
    const summary = (this.#reasoningSummary.get(itemId) || '').trim();
    if (!summary) return;
    this.emit('thinking', { model: this.verifiedModel, summary });
  }
}

module.exports = {
  TrajectoryReporter,
};
