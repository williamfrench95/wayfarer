'use strict';
// Decides which enforcement boundary a run actually has, and reports it on the
// result so the console can label it honestly: `read-only` (Plan),
// `native-sandbox` (SDK sandbox confirmed) or `harness-permissions`.
//
// When the native sandbox is unavailable on this host the run does not fail
// closed: it proceeds on harness permissions (the SDK permission mode, this
// adapter's scope checks and relayed prompts for shell and out-of-scope
// edits), which is what Claude Code desktop does on the same machine. A policy
// that sets `requireNativeSandbox: true` keeps the fail-closed behaviour.

const { preflightClaudeTrustedSandbox, defaultQueryFn } = require('./sdk.cjs');
const SANDBOX_FALLBACK_NOTICE = 'Native sandbox unavailable on this host; running on harness permissions (scoped edits auto-allowed inside write roots, shell and out-of-scope edits ask).';

/** Hermetic queryFn seams inspect configuration without launching a process; `probeSandbox` opts a test in. */
function shouldProbeSandbox({ plan, params }) {
  return !!plan.executionPolicy?.trustedProject && process.platform === 'win32'
    && (params.queryFn === defaultQueryFn || params.probeSandbox === true);
}

/**
 * Set `state.boundary` (and `boundaryNotice` on a downgrade), probing the
 * trusted sandbox first on the real Windows route. Resolves `null` to
 * continue, or the `{ code, message }` that must reject the run before the
 * SDK is ever called.
 */
async function resolveBoundary({ plan, params, state, options, cancellation }) {
  const { planMode, executionPolicy } = plan;
  state.boundary = planMode ? 'read-only' : (executionPolicy?.trustedProject && options.sandbox ? 'native-sandbox' : 'harness-permissions');
  if (!shouldProbeSandbox({ plan, params })) return null;
  const preflight = await preflightClaudeTrustedSandbox(options);
  if (cancellation.externalAborted) return { code: 'aborted', message: 'Claude interactive run was cancelled.' };
  if (preflight.ok) return null;
  if (executionPolicy.requireNativeSandbox === true) {
    return { code: preflight.code, message: preflight.message + ' ' + preflight.remediation };
  }
  delete options.sandbox;
  state.boundary = planMode ? 'read-only' : 'harness-permissions';
  state.boundaryNotice = SANDBOX_FALLBACK_NOTICE;
  return null;
}

module.exports = { resolveBoundary };
