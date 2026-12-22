'use strict';

const { MODE, PLANNING_TOOLS, RELAY_TOOLS, toolNamesFor } = require('../../shared/planning-tools.cjs');
const relayModule = require('../cockpit-relay.cjs');
const { ChatError } = require('../core/errors.cjs');
const { PLANNING_BODY_LIMIT } = require('../core/limits.cjs');
const { bearerTokenOf, isLoopbackAddress, readJson, send } = require('../http/io.cjs');
const { assertToolArguments } = require('./tool-arguments.cjs');
const { CLAUDE_REVIEW, DSH_IMPLEMENT, OPEN_ARTIFACT, SERVICE_WRITE } = require('./tools.cjs');

const forbidden = message => new ChatError(403, 'planning_forbidden', message);
const isTopLevel = cap => cap.reviewRole !== true && cap.session?.relation !== 'subagent';
const isTopLevelBuild = cap => cap.mode === 'build' && isTopLevel(cap);

// Restrictions enforced here whatever the adapter, the shim or its env claimed about the turn.
const SCOPE_RULES = {
  [SERVICE_WRITE]: [isTopLevelBuild, 'The service writer is available to a top-level Build turn only.'],
  [DSH_IMPLEMENT]: [isTopLevelBuild, 'The local implementation worker is available to a top-level Build turn only.'],
  [CLAUDE_REVIEW]: [isTopLevel, 'The Claude review runner is available to a top-level Plan or Build turn only.'],
  worker_dispatch: [cap => !cap.reviewRole && !cap.session.relation, 'This tool belongs to a top-level Plan/Build capability only.'],
  workspace_inspect: [cap => !cap.reviewRole && !cap.session.relation, 'This tool belongs to a top-level Plan/Build capability only.'],
};

/** A loopback child process never sends an Origin; a page in a browser always does. */
function assertLocalPost(req) {
  if (String(req.method || 'GET').toUpperCase() !== 'POST') throw new ChatError(405, 'method_not_allowed', 'POST required.');
  if (!isLoopbackAddress(req.socket?.remoteAddress)) throw forbidden('The planning tool is reachable from loopback only.');
  if (req.headers && Object.hasOwn(req.headers, 'origin')) throw forbidden('A browser Origin is refused on the planning tool.');
}

/** The tool and arguments of a request, once the capability's own mode is known to allow them. */
function parseToolCall(body, cap) {
  const unknown = Object.keys(body).find(key => key !== 'tool' && key !== 'arguments');
  if (unknown !== undefined) throw new ChatError(400, 'planning_body_invalid', 'Unknown request field: ' + unknown);
  const name = typeof body.tool === 'string' ? body.tool : '';
  if (!toolNamesFor(cap.mode).includes(name)) throw new ChatError(400, 'planning_tool_unknown', 'Unknown planning tool.');
  const rule = SCOPE_RULES[name];
  if (rule && !rule[0](cap)) throw forbidden(rule[1]);
  const args = body.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new ChatError(400, 'planning_arguments_invalid', 'arguments must be an object.');
  }
  return { name, args };
}

/**
 * The loopback route a running turn's own tools call. A request is authorized by a live, single-
 * attempt capability; the capability decides which tools exist, and the ledger what they may spend.
 */
class PlanningEndpoint {
  constructor({ live, ledger, relay, timeoutMs, children, serviceWrites, dshImplement, dispatch, inspection, review,
    directTools, services, artifacts, claudeReviewer, runClaudeReview }) {
    this.live = live;
    this.ledger = ledger;
    this.relay = relay;
    this.timeoutMs = timeoutMs;
    this.children = children;
    this.dshImplement = dshImplement;
    this.modules = { services, artifacts, claudeReviewer, runClaudeReview };
    this.tools = {
      worker_dispatch: (args, cap, call) => dispatch.run(args, cap, call),
      workspace_inspect: (args, cap) => directTools.inspectWorkspace(args, cap),
      flash_inspect: (args, cap, call) => inspection.flashInspect(args, cap, call),
      agy_research: (args, cap, call) => inspection.agyResearch(args, cap, call),
      service_read: (args, cap, call) => directTools.readService(args, cap, call),
      [CLAUDE_REVIEW]: (args, cap, call) => review.run(args, cap, call),
      [DSH_IMPLEMENT]: (args, cap, call) => dshImplement.run(args, cap, call),
      [SERVICE_WRITE]: (args, cap, call) => serviceWrites.run(args, cap, call),
      [OPEN_ARTIFACT]: (args, cap, call) => directTools.openArtifact(args, cap, call),
    };
  }

  async handle(req, res, headers) {
    if (this.live.closing) throw new ChatError(503, 'chat_closed', 'Chat runtime is shutting down.');
    assertLocalPost(req);
    const cap = this.ledger.capabilities.get(bearerTokenOf(req.headers?.authorization));
    if (!cap || cap.closed) throw forbidden('A live planning capability is required.');
    const body = await readJson(req, PLANNING_BODY_LIMIT);
    // The body may take arbitrarily long to arrive, so the capability must still be live now.
    if (!this.ledger.isLive(cap)) throw forbidden('The planning capability is no longer live.');
    const { name, args } = parseToolCall(body, cap);
    const result = RELAY_TOOLS.includes(name)
      ? await this.#useRelay(name, args, cap, req.socket?.localPort) : await this.#runTool(name, args, cap);
    send(res, 200, { text: result.text, ...(result.isError ? { isError: true } : {}) }, headers);
  }

  async #useRelay(name, args, cap, planningPort) {
    const isLiveRoot = () => cap.session.activeTurn?.id === cap.turnId;
    if (cap.reviewRole || cap.mode === MODE.review || cap.session.relation || !isLiveRoot()) {
      throw new ChatError(403, 'relay_scope', 'Only the live root Plan/Build turn may use relay.');
    }
    this.relay.source(cap.session.id);
    relayModule.validate(name, args); // independent of the MCP shim's validation
    this.ledger.spendServiceCall(cap, 'Relay/read service budget exhausted.');
    const assertSource = () => {
      if (cap.closed || cap.revoked || cap.signal?.aborted || !isLiveRoot())
        throw new ChatError(403, 'relay_scope', 'Relay capability is no longer live.');
    };
    const result = name === 'chat_send' ? await this.relay.send(cap.session.id, args, { planningPort, assertSource })
      : name === 'chat_list' ? this.relay.list(args) : this.relay.read(args);
    return { text: JSON.stringify(result) };
  }

  async #runTool(name, args, cap) {
    assertToolArguments(name, args, cap.mode, this.modules);
    // A repeated call joins the run it already started, before any budget is taken.
    const inflight = this.dshImplement.inflightDelegation(name, args, cap);
    if (inflight) return await inflight;
    const isServiceCall = PLANNING_TOOLS[name].budget === 'service';
    // The only wait before admission is on the way to a refusal: checking and taking a slot stay in
    // one synchronous step, so concurrent calls can never pass the same check twice.
    const pauseReason = isServiceCall ? null : this.ledger.pauseReasonFor(cap);
    if (pauseReason) await this.ledger.pause(cap, pauseReason);
    const reservation = this.ledger.admit(cap, { isServiceCall });
    // Tools without a ceiling of their own (an approval, an audit) get the parent turn's deadline.
    const call = this.children.callSignal(cap.signal, PLANNING_TOOLS[name].callMs ?? this.timeoutMs);
    call.reservation = reservation;
    try { return await this.tools[name](args, cap, call); }
    finally {
      call.release();
      // A worker that outlives its aborted call keeps its concurrency slot until it really ends.
      const free = () => { cap.budget.active -= 1; };
      if (call.pending?.length) Promise.allSettled(call.pending).then(free);
      else free();
    }
  }
}

module.exports = { PlanningEndpoint };
