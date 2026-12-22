'use strict';

/*
 * cockpit-services.cjs - one shared, bounded service surface for the cockpit:
 * the read-only tool `service_read` and the gated tool `service_write`.
 *
 * Headless cockpit children (Codex and Claude) cannot reach the hosted
 * GitHub and Netlify connectors the desktop app uses, so this module reads the
 * credentials already on the machine (Git Credential Manager for github.com,
 * the Netlify CLI config) and exposes exactly the endpoints listed below. The
 * implementation lives in ./services/; this file is only the public contract.
 *
 *   serviceSchema / serviceWriteSchema        JSON schemas of the two tools
 *   validateServiceArgs(args)                 {ok:true,value} | {ok:false,error}
 *   validateServiceWriteArgs(args)            same shape
 *   runServiceRead({...})                     {text,isError?,provider,kind,status}
 *   runServiceWrite({...})                    same, plus `operationId` and an
 *                                             `outcomeUnknown` flag on every
 *                                             ambiguous write failure
 *
 * Guarantees, and the module that owns each:
 *  - Every request goes to a pinned host (`api.github.com`, `api.netlify.com`)
 *    over a validated, percent-encoded path; there is no caller-supplied URL,
 *    no redirect following and no shell (requests.cjs, transport.cjs).
 *  - Reads are one GET per call. Writes are a fixed method with a bounded JSON
 *    body: GitHub pull-request create/update/merge and the Netlify build
 *    trigger. They need the trusted `approved === true` option and a UUID
 *    `operationId`, and are never retried; an ambiguous outcome (timeout,
 *    abort, 5xx, unreadable 2xx) is reported as outcome-unknown so the caller
 *    checks remote state first (write.cjs).
 *  - Tokens live in memory for the duration of the call and never reach a log,
 *    a result or an error message; neither provider is sourced from an
 *    environment variable (provider-auth.cjs, text.cjs).
 *  - A call is bounded by `budgetMs` and the caller's AbortSignal, a response
 *    over 1 MiB is refused mid-stream, and the returned text stays under
 *    48 KiB by dropping list items rather than emitting invalid JSON
 *    (call-budget.cjs, transport.cjs, text.cjs).
 *  - File reads decode base64 source only; environment files, key and
 *    credential stores and binaries are refused before a request is built
 *    (denied-paths.cjs, summaries.cjs).
 *
 * Everything external is injectable (`httpGet`, `httpWrite`, `gitCredential`,
 * `readNetlifyToken`, `transport`, `signal`, `budgetMs`) so unit tests never
 * touch the network, the credential store or the filesystem.
 */

const {
  TOOL_NAME,
  TOOL_WRITE_NAME,
  GITHUB_HOST,
  NETLIFY_HOST,
  DEFAULTS,
  LIMITS,
} = require('./services/constants.cjs');
const { serviceSchema, serviceWriteSchema } = require('./services/schema.cjs');
const { WRITE_OPERATION_VALUES, MERGE_METHODS } = require('./services/operations.cjs');
const { validateServiceArgs } = require('./services/validate-read.cjs');
const { validateServiceWriteArgs } = require('./services/validate-write.cjs');
const { planRequest, planWriteRequest } = require('./services/requests.cjs');
const { boundText, sanitizeMessage } = require('./services/text.cjs');
const { deniedPathReason } = require('./services/denied-paths.cjs');
const { defaultHttpGet, defaultHttpSend } = require('./services/transport.cjs');
const {
  defaultGitCredential,
  defaultReadNetlifyToken,
  selectNetlifyToken,
} = require('./services/provider-auth.cjs');
const { runServiceRead } = require('./services/read.cjs');
const { runServiceWrite } = require('./services/write.cjs');

module.exports = {
  TOOL_NAME,
  serviceSchema,
  validateServiceArgs,
  runServiceRead,
  TOOL_WRITE_NAME,
  serviceWriteSchema,
  validateServiceWriteArgs,
  runServiceWrite,
  planWriteRequest,
  defaultHttpSend,
  WRITE_OPERATION_VALUES,
  MERGE_METHODS,
  // Exported for the focused unit tests and for integrators that need the raw
  // transport guard; not part of the model-facing contract.
  planRequest,
  boundText,
  sanitizeMessage,
  deniedPathReason,
  defaultHttpGet,
  defaultGitCredential,
  defaultReadNetlifyToken,
  selectNetlifyToken,
  DEFAULTS,
  LIMITS,
  GITHUB_HOST,
  NETLIFY_HOST,
};
