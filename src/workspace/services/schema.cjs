'use strict';

const { TOOL_NAME, TOOL_WRITE_NAME } = require('./constants.cjs');
const {
  SERVICE_VALUES,
  OPERATION_VALUES,
  WRITE_OPERATION_VALUES,
  MERGE_METHODS,
} = require('./operations.cjs');

const serviceSchema = Object.freeze({
  title: TOOL_NAME,
  description: [
    'Read-only access to authenticated GitHub and Netlify.',
    'One pinned-endpoint GET per call; no writes, uploads, deploys, logs, environment variables or secrets.',
    'github operations: repo, issues, issue, issue_comments, file, commits, compare, pull_requests, pull_request, pull_request_checks.',
    'pull_request_checks reads the check runs for a pull request head sha; pass ref to skip the head-sha resolution GET.',
    'netlify operations: sites, site, deploys, deploy.',
  ].join(' '),
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['service', 'operation']),
  properties: Object.freeze({
    service: { type: 'string', enum: SERVICE_VALUES },
    operation: { type: 'string', enum: OPERATION_VALUES },
    repository: { type: 'string', maxLength: 200, description: 'GitHub owner/name, for example owner/repository' },
    number: { type: 'integer', minimum: 1, description: 'issue or pull-request number' },
    path: { type: 'string', maxLength: 512, description: 'repository-relative file path for the file operation' },
    ref: { type: 'string', maxLength: 200, description: 'commit, branch or tag for the file operation' },
    base: { type: 'string', maxLength: 200, description: 'compare base ref' },
    head: { type: 'string', maxLength: 200, description: 'compare head ref' },
    siteId: { type: 'string', maxLength: 64, description: 'Netlify site id' },
    deployId: { type: 'string', maxLength: 64, description: 'Netlify deploy id' },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'maximum list items' },
  }),
});

const serviceWriteSchema = Object.freeze({
  title: TOOL_WRITE_NAME,
  description: [
    'Bounded authenticated writes to GitHub pull requests and Netlify build triggers.',
    'Requires trusted approval from the caller (never a tool argument) plus an operationId UUID for parent idempotency tracking.',
    'github operations: pull_request_create, pull_request_update, pull_request_merge.',
    'pull_request_update supports title, body and base only; draft is create-only (the official PATCH endpoint does not accept it).',
    'netlify operations: build_create, which triggers the site default production build with branch omitted and clear_cache sent as a query parameter.',
    'No delete, settings, secrets, protection, upload, arbitrary method or arbitrary URL.',
  ].join(' '),
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['service', 'operation', 'operationId']),
  properties: Object.freeze({
    service: { type: 'string', enum: SERVICE_VALUES },
    operation: { type: 'string', enum: WRITE_OPERATION_VALUES },
    operationId: { type: 'string', maxLength: 36, description: 'UUID for parent idempotency tracking; never sent to the provider' },
    repository: { type: 'string', maxLength: 200, description: 'GitHub owner/name' },
    number: { type: 'integer', minimum: 1, description: 'pull-request number' },
    head: { type: 'string', maxLength: 200, description: 'head branch for a new pull request' },
    base: { type: 'string', maxLength: 200, description: 'base branch' },
    title: { type: 'string', maxLength: 256, description: 'pull-request title' },
    body: { type: 'string', maxLength: 65536, description: 'pull-request body' },
    draft: { type: 'boolean', description: 'open a new pull request as a draft (pull_request_create only)' },
    sha: { type: 'string', maxLength: 40, description: 'expected head SHA for a merge' },
    merge_method: { type: 'string', enum: MERGE_METHODS, description: 'merge method' },
    commit_title: { type: 'string', maxLength: 256, description: 'merge commit title' },
    commit_message: { type: 'string', maxLength: 65536, description: 'merge commit message' },
    siteId: { type: 'string', maxLength: 64, description: 'Netlify site id; the build is the default production build (branch omitted)' },
    clear_cache: { type: 'boolean', description: 'clear the build cache; sent as the official clear_cache query parameter' },
  }),
});

module.exports = { serviceSchema, serviceWriteSchema };
