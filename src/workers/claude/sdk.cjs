'use strict';
// Claude Agent SDK seam: lazy dynamic import (so the adapter loads without
// the SDK), the Windows sandbox preflight, and the small abort/next-step
// helpers the run loop races against each other. The adapter never installs
// packages and never starts a CLI as a fallback.

const path = require('node:path');
const { cleanText } = require('./text.cjs');
const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

function isMissingSdkError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  return code === 'DEPENDENCY_MISSING'
    || (code === 'ERR_MODULE_NOT_FOUND' && message.includes(SDK_PACKAGE))
    || message.includes(`Cannot find package '${SDK_PACKAGE}'`)
    || message.includes(`Cannot find module '${SDK_PACKAGE}'`);
}

function missingSdkError(cause) {
  const error = new Error(
    `The Claude Agent SDK is not installed. Install ${SDK_PACKAGE} in the cockpit runtime before enabling the interactive Claude orchestrator.`,
  );
  error.code = 'DEPENDENCY_MISSING';
  error.dependency = SDK_PACKAGE;
  error.cause = cause;
  return error;
}

// Installed SDK 0.3.268 bundles CLI 2.1.268. Its native `sandbox status`
// command reports Windows feature/install gates without submitting a model turn.
// Public sandbox docs may lag that build: never infer support from OS or version.
// This checks runtime posture only; it is NOT proof of scoped-shell acceptance.
async function preflightClaudeTrustedSandbox(options, dependencies = {}) {
  const fail = reason => ({ ok: false, acceptanceVerified: false,
    code: 'native_sandbox_unavailable',
    message: 'Trusted Claude sandbox preflight blocked before model execution: ' + reason,
    remediation: 'Run the selected Claude executable with `sandbox status`. If its Windows feature gate is off, use a vendor-supported sandbox runtime (for example WSL2) and revalidate the scope. If supported but uninstalled, have the operator review `/sandbox install`. Do not disable required sandboxing. Repeat the disposable edit/test canary before accepting scoped shell execution.' });
  try {
    const executable = options.pathToClaudeCodeExecutable || path.join(path.dirname(
      require.resolve(`@anthropic-ai/claude-agent-sdk-win32-${process.arch}/package.json`)), 'claude.exe');
    const args = [];
    for (const directory of options.additionalDirectories || []) args.push('--add-dir', directory);
    // --add-dir is variadic: terminate it with a flag before the subcommand.
    args.push('--setting-sources', (options.settingSources || []).join(','),
      '--settings', JSON.stringify({ sandbox: options.sandbox }), 'sandbox', 'status');
    const execFile = dependencies.execFile || require('node:child_process').execFile;
    const stdout = await new Promise((resolve, reject) => execFile(executable, args, {
      cwd: options.cwd, env: options.env || process.env, windowsHide: true,
      encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024,
      signal: options.abortController?.signal,
    }, (error, output) => error ? reject(error) : resolve(output)));
    const status = JSON.parse(stdout.trim());
    if (status?.statusVersion !== 2 || status.supported !== true || status.available !== true
      || status.installed !== true || status.enabled !== true || status.strictMode !== true
      || status.filesystemPolicy !== 'strict') {
      const reasons = Array.isArray(status?.reasons) ? status.reasons.filter(r => typeof r === 'string') : [];
      return fail(cleanText(reasons.join('; ') || status?.unavailableReason
        || 'Native status did not confirm supported, installed, enabled strict filesystem isolation.', 1000));
    }
    return { ok: true, acceptanceVerified: false, status };
  } catch {
    // Do not echo subprocess errors: they may include the entire settings/env
    // invocation. Missing binary, timeout and malformed output all fail closed.
    return fail('Could not verify native sandbox status (missing executable, failed/timed-out probe, or invalid status JSON).');
  }
}

/** Default SDK seam. Dynamic import keeps the adapter loadable without the SDK. */
async function defaultQueryFn({ prompt, options }) {
  let sdk;
  try {
    sdk = await import(SDK_PACKAGE);
  } catch (error) {
    if (isMissingSdkError(error)) throw missingSdkError(error);
    throw error;
  }
  const query = typeof sdk?.query === 'function' ? sdk.query
    : (typeof sdk?.default?.query === 'function' ? sdk.default.query : null);
  if (!query) {
    const error = new Error(`The installed ${SDK_PACKAGE} package does not export query().`);
    error.code = 'SDK_EXPORT_MISSING';
    throw error;
  }
  return query({ prompt, options });
}

function abortWaiter(signal) {
  let resolve;
  let handler = null;
  const promise = new Promise(done => { resolve = done; });
  if (!signal || typeof signal.addEventListener !== 'function') {
    return { promise: new Promise(() => {}), dispose() {} };
  }
  if (signal.aborted) {
    resolve({ aborted: true });
    return { promise, dispose() {} };
  }
  handler = () => resolve({ aborted: true });
  signal.addEventListener('abort', handler, { once: true });
  return {
    promise,
    dispose() {
      if (handler) signal.removeEventListener('abort', handler);
    },
  };
}

function nextStep(iterator) {
  return Promise.resolve()
    .then(() => iterator.next())
    .then(value => ({ done: value?.done === true, value: value?.value }), error => ({ error }));
}

module.exports = {
  SDK_PACKAGE, isMissingSdkError, preflightClaudeTrustedSandbox, defaultQueryFn, abortWaiter, nextStep,
};
