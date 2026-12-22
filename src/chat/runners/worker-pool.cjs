'use strict';

const agyWorkerModule = require('../../workers/cockpit-agy-worker.cjs');
const { runFlashInspection } = require('../../workers/cockpit-plan-workers.cjs');
const { raceWorker } = require('../planning/tools.cjs');
const { defaultFindCli } = require('./discovery.cjs');

const READINESS_LIMIT_MS = 5000;

/** The bundled AGY worker, or null when this machine has no usable AGY installation or policy. */
function createBundledAgyWorker({ worktree, researchRoots, childEnvironment, installationContext }) {
  try {
    // Missing/unverified operator attestation never enables write capability.
    const policy = agyWorkerModule.loadAgyWorkerPolicy(undefined, worktree, undefined, installationContext?.userHome);
    return agyWorkerModule.createAgyWorker({ ...policy, worktree, researchRoots, env: childEnvironment });
  } catch { return null; }
}

/** The delegated workers of one deployment, and the honest answer to "is it ready". */
class WorkerPool {
  #readinessCheck = null;

  constructor({ runners, projectDshFactory, agyWorker, readinessTimeoutMs }) {
    this.runners = runners;
    this.projectDshFactory = projectDshFactory;
    this.agyWorker = agyWorker;
    this.flashRunner = typeof runners.flashInspect === 'function' ? runners.flashInspect : runFlashInspection;
    this.readinessTimeoutMs = Math.max(1, Math.min(READINESS_LIMIT_MS, Number(readinessTimeoutMs) || READINESS_LIMIT_MS));
  }

  cli(kind) {
    const find = typeof this.runners.findCli === 'function' ? this.runners.findCli : defaultFindCli;
    try { return find(kind) || null; } catch { return null; }
  }

  agyRunnerOf() { return typeof this.runners.agy === 'function' ? this.runners.agy : null; }

  workerReady() {
    const worker = this.agyWorker;
    try { return typeof worker === 'function' && (typeof worker.available !== 'function' || worker.available() === true); }
    catch { return false; }
  }

  /** Run the AGY worker's own check once. A cancelled caller never cancels the check others share. */
  ensureWorkerReady(signal) {
    if (typeof this.agyWorker?.check !== 'function') return Promise.resolve(this.workerReady());
    this.#readinessCheck ||= this.#checkReadiness();
    return raceWorker(this.#readinessCheck, { signal }).then(() => this.workerReady());
  }

  #checkReadiness() {
    const controller = new AbortController();
    const timeoutMs = this.readinessTimeoutMs;
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { controller.abort(); finish(); }, timeoutMs);
      Promise.resolve().then(() => this.agyWorker.check({ signal: controller.signal, timeoutMs })).then(finish, finish);
    });
  }

  dshForWorkspace(selected) {
    if (!selected || !this.projectDshFactory) return this.runners.dsh;
    return this.projectDshFactory.forWorkspace(selected);
  }

  /**
   * A DSH runner is ready only when it advertises available(), synchronously and strictly true; a
   * bare injected function is treated as available so the lightweight adapters keep working.
   */
  dshReady() {
    const runner = this.runners.dsh;
    if (typeof runner !== 'function') return false;
    if (typeof runner.available !== 'function') return true;
    try { return runner.available() === true; } catch { return false; }
  }

  /** Edits require a ready DSH worker that advertises exactly writeCapable === true. */
  dshWriteCapable() { return this.dshReady() && this.runners.dsh?.writeCapable === true; }

  /**
   * True while an owned DSH child still runs, or was torn down but its close has not been observed:
   * an unconfirmed teardown is never read as "the worktree is free".
   */
  dshBusy() {
    const runner = this.runners.dsh;
    if (!runner || typeof runner.isBusy !== 'function') return false;
    try { return runner.isBusy() === true; } catch { return true; }
  }

  async close() { await this.projectDshFactory?.close(); }
}

module.exports = { WorkerPool, createBundledAgyWorker };
