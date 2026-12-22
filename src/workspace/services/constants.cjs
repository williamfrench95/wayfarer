'use strict';

const TOOL_NAME = 'service_read';
const TOOL_WRITE_NAME = 'service_write';

const GITHUB_HOST = 'api.github.com';
const NETLIFY_HOST = 'api.netlify.com';
// `git credential fill` is asked for the web host, not the API host.
const GITHUB_CREDENTIAL_HOST = 'github.com';
const PINNED_HOSTS = Object.freeze([GITHUB_HOST, NETLIFY_HOST]);

const GITHUB_ACCEPT = 'application/vnd.github+json';
const NETLIFY_ACCEPT = 'application/json';
const USER_AGENT = 'wayfarer-services/1.0.0';

const DEFAULTS = Object.freeze({
  budgetMs: 45000,
  httpTimeoutMs: 20000,
  gitCredentialTimeoutMs: 15000,
  maxResponseBytes: 1048576,
  maxTextBytes: 49152,
  maxLimit: 100,
  defaultLimit: 30,
  maxFileDecodeBytes: 524288,
  maxDecodedChars: 8192,
});

const LIMITS = Object.freeze({
  budgetMs: [250, 60000],
});

const CONTROL = /[\u0000-\u001f\u007f]/;

// The only methods a write may use. The exported write transport re-checks this
// itself instead of trusting a caller-supplied plan.
const WRITE_METHODS = Object.freeze(['POST', 'PATCH', 'PUT']);

module.exports = {
  TOOL_NAME,
  TOOL_WRITE_NAME,
  GITHUB_HOST,
  NETLIFY_HOST,
  GITHUB_CREDENTIAL_HOST,
  PINNED_HOSTS,
  GITHUB_ACCEPT,
  NETLIFY_ACCEPT,
  USER_AGENT,
  DEFAULTS,
  LIMITS,
  CONTROL,
  WRITE_METHODS,
};
