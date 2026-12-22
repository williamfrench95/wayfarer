'use strict';

const {
  CONTROL,
  DEFAULTS,
  GITHUB_ACCEPT,
  GITHUB_HOST,
  NETLIFY_ACCEPT,
  NETLIFY_HOST,
  PINNED_HOSTS,
} = require('./constants.cjs');
const { ServiceError } = require('./errors.cjs');
const { SHA_SHAPE } = require('./shapes.cjs');

function encodeSegment(value) {
  return encodeURIComponent(value);
}

function repositoryPath(repository) {
  const parts = repository.split('/');
  return '/repos/' + encodeSegment(parts[0]) + '/' + encodeSegment(parts[1]);
}

// The single guard that keeps every request on a pinned host with a relative,
// control-character-free path. Nothing downstream may bypass it. The planned
// operation is carried on the plan so the summariser never has to re-derive it.
function pinnedRequest(provider, host, requestPath, accept, operation, method) {
  if (PINNED_HOSTS.indexOf(host) < 0) throw new ServiceError('host_not_pinned', 'request host is not pinned');
  if (typeof requestPath !== 'string' || requestPath.length === 0) throw new ServiceError('bad_path', 'request path is empty');
  if (CONTROL.test(requestPath)) throw new ServiceError('bad_path', 'request path contains control characters');
  if (!requestPath.startsWith('/')) throw new ServiceError('bad_path', 'request path must be relative to the pinned host');
  if (requestPath.startsWith('//')) throw new ServiceError('bad_path', 'protocol-relative path refused');
  if (requestPath.includes('\\') || requestPath.includes('://')) throw new ServiceError('bad_path', 'absolute path refused');
  const verb = typeof method === 'string' ? method : 'GET';
  if (['GET', 'POST', 'PATCH', 'PUT'].indexOf(verb) < 0) throw new ServiceError('bad_method', 'request method is not allowed');
  return Object.freeze({ provider, operation, host, path: requestPath, accept, method: verb });
}

function planGithubRead(value) {
  const base = repositoryPath(value.repository);
  const plan = suffix => pinnedRequest('github', GITHUB_HOST, base + suffix, GITHUB_ACCEPT, value.operation);
  switch (value.operation) {
    case 'repo':
      return plan('');
    case 'issues':
      return plan('/issues?state=all&per_page=' + value.limit);
    case 'issue':
      return plan('/issues/' + value.number);
    case 'issue_comments':
      return plan('/issues/' + value.number + '/comments?per_page=' + value.limit);
    case 'file': {
      const filePath = value.path.split('/').map(encodeSegment).join('/');
      const query = value.ref ? '?ref=' + encodeSegment(value.ref) : '';
      return plan('/contents/' + filePath + query);
    }
    case 'commits':
      return plan('/commits?per_page=' + value.limit);
    case 'compare':
      return plan('/compare/' + encodeSegment(value.base) + '...' + encodeSegment(value.head));
    case 'pull_requests':
      return plan('/pulls?state=all&per_page=' + value.limit);
    case 'pull_request':
      return plan('/pulls/' + value.number);
    case 'pull_request_checks':
      return plan('/commits/' + encodeSegment(value.ref) + '/check-runs?per_page=' + value.limit);
    default:
      throw new ServiceError('unsupported_operation', 'unsupported github operation');
  }
}

function planNetlifyRead(value) {
  const plan = requestPath => pinnedRequest('netlify', NETLIFY_HOST, requestPath, NETLIFY_ACCEPT, value.operation);
  switch (value.operation) {
    case 'sites':
      return plan('/api/v1/sites?per_page=' + value.limit);
    case 'site':
      return plan('/api/v1/sites/' + encodeSegment(value.siteId));
    case 'deploys':
      return plan('/api/v1/sites/' + encodeSegment(value.siteId) + '/deploys?per_page=' + value.limit);
    case 'deploy':
      return plan('/api/v1/sites/' + encodeSegment(value.siteId) + '/deploys/' + encodeSegment(value.deployId));
    default:
      throw new ServiceError('unsupported_operation', 'unsupported netlify operation');
  }
}

function planRequest(value) {
  return value.service === 'github' ? planGithubRead(value) : planNetlifyRead(value);
}

/*
 * `pull_request_checks` needs a ref. The caller may name it, otherwise the
 * pull request's head sha is read with one extra bounded GET against the same
 * pinned host. The resolved sha is a plain 40-hex token and is re-validated
 * before it can reach the checks URL.
 */
async function resolvePullRequestHeadSha({ value, httpGet, headers, transport, signal, budgetMs }) {
  const plan = pinnedRequest('github', GITHUB_HOST, repositoryPath(value.repository) + '/pulls/' + value.number, GITHUB_ACCEPT, 'pull_request');
  const response = await httpGet({
    host: plan.host,
    path: plan.path,
    method: 'GET',
    headers,
    signal,
    maxBytes: DEFAULTS.maxResponseBytes,
    timeoutMs: Math.min(DEFAULTS.httpTimeoutMs, budgetMs),
    transport,
  });
  if (!response || !Number.isFinite(response.status) || response.status < 200 || response.status >= 300) {
    throw new ServiceError('pull_request_unavailable', 'could not read the pull request to resolve its head sha');
  }
  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    throw new ServiceError('bad_response', 'the pull request body was not JSON');
  }
  const sha = payload && payload.head && typeof payload.head.sha === 'string' ? payload.head.sha : '';
  if (!SHA_SHAPE.test(sha)) throw new ServiceError('pull_request_unavailable', 'the pull request has no head sha');
  return sha;
}

function pinnedWrite(provider, host, requestPath, accept, operation, method, body) {
  const plan = pinnedRequest(provider, host, requestPath, accept, operation, method);
  const json = body === undefined || body === null ? null : JSON.stringify(body);
  return Object.freeze(Object.assign({}, plan, {
    body: json,
    headers: Object.freeze({ 'Content-Type': 'application/json' }),
  }));
}

// Copies the listed keys that the caller actually supplied.
function pickDefined(value, keys, body = {}) {
  for (const key of keys) {
    if (value[key] !== undefined) body[key] = value[key];
  }
  return body;
}

function planGithubWrite(value) {
  const base = repositoryPath(value.repository);
  const write = (suffix, method, body) => pinnedWrite('github', GITHUB_HOST, base + suffix, GITHUB_ACCEPT, value.operation, method, body);
  switch (value.operation) {
    case 'pull_request_create':
      return write('/pulls', 'POST',
        pickDefined(value, ['body', 'draft'], { title: value.title, head: value.head, base: value.base }));
    case 'pull_request_update':
      // Only the fields the official PATCH endpoint supports. `draft` is never
      // sent on update.
      return write('/pulls/' + value.number, 'PATCH', pickDefined(value, ['title', 'body', 'base']));
    case 'pull_request_merge':
      return write('/pulls/' + value.number + '/merge', 'PUT',
        pickDefined(value, ['merge_method', 'commit_title', 'commit_message'], { sha: value.sha }));
    default:
      throw new ServiceError('unsupported_operation', 'unsupported github write operation');
  }
}

function planNetlifyWrite(value) {
  if (value.operation !== 'build_create') {
    throw new ServiceError('unsupported_operation', 'unsupported netlify write operation');
  }
  // The rendered official Netlify OpenAPI lists `clear_cache` as a QUERY
  // parameter. Branch is never sent, so this is the site's default
  // production build.
  const query = value.clear_cache === undefined ? '' : '?clear_cache=' + (value.clear_cache ? 'true' : 'false');
  const plan = pinnedWrite('netlify', NETLIFY_HOST, '/api/v1/sites/' + encodeSegment(value.siteId) + '/builds' + query, NETLIFY_ACCEPT, value.operation, 'POST', {});
  return Object.freeze(Object.assign({}, plan, { approvalNote: 'default production build (branch omitted, clear_cache query)' }));
}

// Build a write plan: pinned host, fixed method, a JSON body assembled here.
// The `operationId` is never part of the outbound body. A plan carries an
// `approvalNote` when the caller must be told exactly what is approved.
function planWriteRequest(value) {
  return value.service === 'github' ? planGithubWrite(value) : planNetlifyWrite(value);
}

module.exports = { planRequest, planWriteRequest, resolvePullRequestHeadSha };
