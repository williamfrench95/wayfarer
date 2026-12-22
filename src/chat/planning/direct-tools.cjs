'use strict';

const path = require('node:path');
const { createWorkspaceInventory } = require('../../workspace/cockpit-workspace-inventory.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { requireValid } = require('./tool-arguments.cjs');
const {
  OPEN_ARTIFACT, PLANNING_ARTIFACT_TIMEOUT_MS, PLANNING_SERVICE_TIMEOUT_MS, planningServiceSucceeded, raceWorker,
  recordPlanningDelegation,
} = require('./tools.cjs');

/** Tools the parent runs itself: no child chat, no model and no billing. */
class DirectTools {
  constructor({ worktree, executionPolicy, installationContext, services, artifacts, children, workspaceInventory }) {
    this.worktree = worktree;
    this.executionPolicy = executionPolicy;
    this.installationContext = installationContext;
    this.services = services;
    this.artifacts = artifacts;
    this.children = children;
    this.workspaceInventory = workspaceInventory;
  }

  async inspectWorkspace(args, cap) {
    const { protectedRoots, readRoots } = this.executionPolicy;
    const target = path.resolve(args.path).toLowerCase();
    if (protectedRoots.some(root => target === root.toLowerCase() || target.startsWith(root.toLowerCase() + path.sep))) {
      return { text: 'The requested inventory target is protected.', isError: true };
    }
    const inventory = cap.execution
      ? createWorkspaceInventory({ readRoots: [...readRoots, ...cap.execution.config.workspaces.map(workspace => workspace.path)] })
      : this.workspaceInventory;
    const result = await inventory.inspect(args);
    return { text: JSON.stringify(result), isError: !['ok', 'truncated'].includes(result.status) };
  }

  /**
   * Open one finished local artifact in its desktop application; the artifacts module owns
   * containment, extension and launcher safety. The tool row is recorded before the launch, so a
   * later model failure cannot let a reroute or a native retry launch twice, and an ambiguous
   * delivery is reported rather than replayed.
   */
  async openArtifact(args, cap, call) {
    const value = requireValid(this.artifacts.validateArtifactArgs(args), 'Invalid artifact arguments.');
    recordPlanningDelegation(cap, null, 'desktop', null, 'start', OPEN_ARTIFACT);
    const { output, aborted } = await this.#timed(call, PLANNING_ARTIFACT_TIMEOUT_MS, signal =>
      this.artifacts.openArtifact({ arguments: value, worktree: this.worktree, signal }));
    const reported = typeof output.text === 'string' ? output.text : '';
    const ok = !aborted && output.isError !== true && output.status === 'completed' && reported.length > 0;
    const fallback = aborted
      ? 'The artifact open did not complete; a launch may have been attempted, so verify the desktop before retrying.'
      : 'The artifact open did not complete.';
    recordPlanningDelegation(cap, null, 'desktop', null, ok ? 'end' : 'error', OPEN_ARTIFACT);
    return { text: (reported || fallback).slice(0, TEXT_LIMIT), isError: !ok };
  }

  /** One pinned read of GitHub or Netlify. The services module owns the schema and the endpoints. */
  async readService(args, cap, call) {
    const value = requireValid(this.services.validateServiceArgs(args), 'Invalid service arguments.');
    const { output, aborted, timedOut } = await this.#timed(call, PLANNING_SERVICE_TIMEOUT_MS, signal =>
      this.services.runServiceRead({ arguments: value, signal, installationContext: this.installationContext }));
    const { status } = output;
    const ok = !aborted && planningServiceSucceeded(output) && typeof output.text === 'string' && output.text.length > 0;
    const kind = aborted ? (timedOut ? 'timeout' : 'aborted')
      : ok ? null : (output.kind || (typeof status === 'number' ? `http_${status}` : String(status || '').toLowerCase()) || 'error');
    // No child and no billing, so the row has no model and names the service that answered.
    recordPlanningDelegation(cap, null, output.provider || value.service, null,
      ok ? 'end' : kind === 'timeout' ? 'timeout' : kind === 'aborted' ? 'cancelled' : 'error', 'service_read');
    return { text: ok ? output.text.slice(0, TEXT_LIMIT) : `The service read did not complete (${kind || 'error'}).`, isError: !ok };
  }

  /** Run one short call under the parent's abort plus its own deadline; a throw reads as no output. */
  async #timed(call, timeoutMs, start) {
    const timed = this.children.callSignal(call.signal, timeoutMs);
    try {
      const raced = await raceWorker(Promise.resolve(start(timed.signal)), timed);
      if (raced?.__aborted) return { output: {}, aborted: true, timedOut: timed.timedOut() };
      return { output: raced && typeof raced === 'object' ? raced : {}, aborted: false, timedOut: false };
    } catch { return { output: {}, aborted: false, timedOut: false }; }
    finally { timed.release(); }
  }
}

module.exports = { DirectTools };
