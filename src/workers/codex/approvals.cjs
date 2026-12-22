'use strict';
const { scopeContains, scopeOverlaps, scopePaths } = require('../../shared/execution-scope.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { isEscalation, permissionEscalates } = require('./escalation.cjs');
const { decisionOf } = require('./interaction.cjs');
const { APPROVAL_ACTIONS, MODE_DEFAULT } = require('./protocol.cjs');

const COMMAND_METHODS = ['item/commandExecution/requestApproval', 'execCommandApproval'];
const PERMISSIONS_METHOD = 'item/permissions/requestApproval';

/**
 * Would this native approval touch a protected root? Initial overlapping grants are rejected, and
 * explicit native approval targets cannot reintroduce them. Opaque shell semantics still need
 * human review, so a command is only refused when a token or its cwd lands in a protected root.
 */
function touchesProtectedRoot(policy, worktree, params) {
  const roots = policy.protectedRoots;
  const overlaps = target => typeof target === 'string' && roots.some(root =>
    scopeOverlaps(root, scopePaths(worktree).resolve(params.cwd || worktree, target)));
  const grantTargets = value => {
    if (typeof value === 'string') return scopePaths(value).isAbsolute(value) && overlaps(value);
    if (Array.isArray(value)) return value.some(grantTargets);
    return isObject(value) && Object.values(value).some(grantTargets);
  };
  if (overlaps(params.grantRoot) || grantTargets(params.permissions) || grantTargets(params.additionalPermissions)
    || Object.keys(params.fileChanges || params.changes || {}).some(overlaps)
    || grantTargets(params.fileChanges) || grantTargets(params.changes)) return true;
  if (typeof params.command === 'string') {
    const tokens = params.command.match(/"[^"]*"|'[^']*'|[^\s"';|&]+/g) || [];
    if (tokens.some(token => overlaps(token.replace(/^['"]|['"]$/g, '')))) return true;
    if (roots.some(root => scopeContains(root, params.cwd || worktree))) return true;
  }
  return false;
}

/** Only native Build may offer "allow for the session", and only for a request small enough to persist. */
function canAllowSession(policy, mode, method, params) {
  if (!policy || mode !== MODE_DEFAULT) return false;
  if (method === PERMISSIONS_METHOD) {
    // A session grant requires the complete profile to fit the persisted preview.
    return isObject(params.permissions) && Object.keys(params.permissions).length > 0
      && JSON.stringify(params.permissions).length <= 1800;
  }
  if (method === 'item/fileChange/requestApproval') return typeof params.grantRoot === 'string'
    && params.grantRoot.length > 0 && params.grantRoot.length <= 400;
  return method === 'item/commandExecution/requestApproval'
    && typeof params.command === 'string' && params.command.length <= 400
    && Array.isArray(params.availableDecisions) && params.availableDecisions.includes('acceptForSession');
}

/** The decision, spelled the way each request method's response schema expects it. */
function approvalResponse(method, decision, params) {
  if (method === PERMISSIONS_METHOD) {
    if (decision === 'allow' || decision === 'allow_session') {
      return { permissions: isObject(params.permissions) ? params.permissions : {},
        scope: decision === 'allow_session' ? 'session' : 'turn' };
    }
    // An empty profile is the documented "grant nothing" answer.
    return { permissions: {} };
  }
  if (method === 'mcpServer/elicitation/request') {
    return { action: decision === 'allow' ? 'accept' : (decision === 'cancel' ? 'cancel' : 'decline') };
  }
  if (method === 'applyPatchApproval' || method === 'execCommandApproval') {
    if (decision === 'allow') return { decision: 'approved' };
    if (decision === 'cancel') return { decision: 'abort' };
    return { decision: { denied: { rejection: 'denied by Wayfarer cockpit policy' } } };
  }
  const mapped = decision === 'allow_session' ? 'acceptForSession'
    : decision === 'allow' ? 'accept' : (decision === 'cancel' ? 'cancel' : 'decline');
  return { decision: mapped };
}

/**
 * Routes command, file-change and permission approvals to the human. Requests that escalate beyond
 * the read-only sandbox are denied unless this is a native Build session; with no answer every
 * request is denied.
 */
class ApprovalHandler {
  /**
   * @param {{rpc: object, identity: object, ask: function(object): Promise<?object>,
   *   executionPolicy: ?object, mode: string, worktree: string, cancel: function(string): void}} deps
   */
  constructor({ rpc, identity, ask, executionPolicy, mode, worktree, cancel }) {
    this.rpc = rpc;
    this.identity = identity;
    this.ask = ask;
    this.executionPolicy = executionPolicy;
    this.mode = mode;
    this.worktree = worktree;
    this.cancel = cancel;
  }

  /** The pending handler for an approval method, or null when the method is not an approval. */
  handle(id, method, params) {
    const action = APPROVAL_ACTIONS[method];
    if (!action) return null;
    const p = isObject(params) ? params : {};
    const { threadId, turnId } = this.identity;
    if (this.executionPolicy && ((p.threadId && p.threadId !== threadId) || (p.turnId && p.turnId !== turnId))) {
      this.rpc.replyError(id, -32602, 'Approval does not belong to this active cockpit turn.');
      return Promise.resolve();
    }
    // Native commandActions are only friendly display hints in the local
    // schema, never proof an approved command cannot write outside the sandbox.
    const escalation = isEscalation(method, params) || (!!this.executionPolicy
      && (COMMAND_METHODS.includes(method)
        || (method === PERMISSIONS_METHOD && permissionEscalates(p.permissions))));
    return this.#resolve(id, method, action, escalation, p);
  }

  async #resolve(id, method, action, escalation, params) {
    if (this.executionPolicy?.trustedProject && touchesProtectedRoot(this.executionPolicy, this.worktree, params)) {
      this.rpc.reply(id, approvalResponse(method, 'deny', params));
      return;
    }
    const answer = await this.ask({
      kind: 'approval',
      provider: 'codex',
      nativeId: id,
      action,
      details: this.#details(method, escalation, params),
    });
    // Only native Build can honor escalation approval. Plan and legacy runs
    // show requests for visibility but cannot grant a write through the UI.
    const nativeBuild = !!this.executionPolicy && this.mode === MODE_DEFAULT;
    const decision = escalation && !nativeBuild ? 'deny'
      : answer?.decision === 'allow_session' && this.#canAllowSession(method, params)
        ? 'allow_session' : decisionOf(answer);
    if (decision === 'cancel') this.cancel('cancelled');
    this.rpc.reply(id, approvalResponse(method, decision, params));
  }

  #canAllowSession(method, params) {
    return canAllowSession(this.executionPolicy, this.mode, method, params);
  }

  #details(method, escalation, params) {
    return {
      method,
      escalation,
      canAllowSession: this.#canAllowSession(method, params),
      requestedAccess: method === PERMISSIONS_METHOD ? JSON.stringify(params.permissions || {}) : null,
      command: typeof params.command === 'string' ? params.command : null,
      cwd: typeof params.cwd === 'string' ? params.cwd : null,
      reason: typeof params.reason === 'string' ? params.reason : null,
      permissions: isObject(params.permissions) ? params.permissions : null,
      ...(this.executionPolicy ? {
        additionalPermissions: isObject(params.additionalPermissions) ? params.additionalPermissions : null,
        grantRoot: typeof params.grantRoot === 'string' ? params.grantRoot : null,
        networkApprovalContext: isObject(params.networkApprovalContext) ? params.networkApprovalContext : null,
        availableDecisions: Array.isArray(params.availableDecisions) ? params.availableDecisions : null,
      } : {}),
      fileChanges: isObject(params.fileChanges) ? Object.keys(params.fileChanges) : null,
      itemId: typeof params.itemId === 'string' ? params.itemId : null,
      threadId: this.identity.threadId,
      turnId: this.identity.turnId,
    };
  }
}

module.exports = {
  ApprovalHandler,
};
