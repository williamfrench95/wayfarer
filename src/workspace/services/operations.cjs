'use strict';

const SERVICE_VALUES = Object.freeze(['github', 'netlify']);
const OPERATION_VALUES = Object.freeze([
  'repo', 'issues', 'issue', 'issue_comments', 'file', 'commits', 'compare',
  'pull_requests', 'pull_request', 'pull_request_checks',
  'sites', 'site', 'deploys', 'deploy',
]);

// Per-provider operation table: which fields each operation requires and which
// extra fields it accepts. A field that is not in the provider's field list is
// rejected outright, so a github call can never smuggle `siteId`.
const OPERATIONS = Object.freeze({
  github: Object.freeze({
    repo: { required: Object.freeze(['repository']) },
    issues: { required: Object.freeze(['repository']), optional: Object.freeze(['limit']) },
    issue: { required: Object.freeze(['repository', 'number']) },
    issue_comments: { required: Object.freeze(['repository', 'number']), optional: Object.freeze(['limit']) },
    file: { required: Object.freeze(['repository', 'path']), optional: Object.freeze(['ref']) },
    commits: { required: Object.freeze(['repository']), optional: Object.freeze(['limit']) },
    compare: { required: Object.freeze(['repository', 'base', 'head']) },
    pull_requests: { required: Object.freeze(['repository']), optional: Object.freeze(['limit']) },
    pull_request: { required: Object.freeze(['repository', 'number']) },
    // Checks need a ref. When the caller omits `ref`, runServiceRead resolves
    // the pull request's head sha with one extra bounded GET first.
    pull_request_checks: { required: Object.freeze(['repository', 'number']), optional: Object.freeze(['ref', 'limit']) },
  }),
  netlify: Object.freeze({
    sites: { required: Object.freeze([]), optional: Object.freeze(['limit']) },
    site: { required: Object.freeze(['siteId']) },
    deploys: { required: Object.freeze(['siteId']), optional: Object.freeze(['limit']) },
    deploy: { required: Object.freeze(['siteId', 'deployId']) },
  }),
});

const PROVIDER_FIELDS = Object.freeze({
  github: Object.freeze(['repository', 'number', 'path', 'ref', 'base', 'head', 'limit']),
  netlify: Object.freeze(['siteId', 'deployId', 'limit']),
});

const USER_FIELDS = Object.freeze(['service', 'operation']
  .concat(PROVIDER_FIELDS.github, PROVIDER_FIELDS.netlify)
  .filter((field, index, all) => all.indexOf(field) === index));

const WRITE_OPERATION_VALUES = Object.freeze([
  'pull_request_create', 'pull_request_update', 'pull_request_merge', 'build_create',
]);

const WRITE_OPERATIONS = Object.freeze({
  github: Object.freeze({
    pull_request_create: { required: Object.freeze(['repository', 'head', 'base', 'title']), optional: Object.freeze(['body', 'draft']) },
    pull_request_update: {
      required: Object.freeze(['repository', 'number']),
      // Official REST PATCH accepts title, body, state, base and
      // maintainer_can_modify - NOT draft. A draft-only update therefore
      // refuses before any credential or network call.
      optional: Object.freeze(['title', 'body', 'base']),
      atLeastOne: Object.freeze(['title', 'body', 'base']),
    },
    pull_request_merge: {
      required: Object.freeze(['repository', 'number', 'sha']),
      optional: Object.freeze(['merge_method', 'commit_title', 'commit_message']),
    },
  }),
  netlify: Object.freeze({
    build_create: { required: Object.freeze(['siteId']), optional: Object.freeze(['clear_cache']) },
  }),
});

const WRITE_PROVIDER_FIELDS = Object.freeze({
  github: Object.freeze(['repository', 'number', 'head', 'base', 'title', 'body', 'draft', 'sha', 'merge_method', 'commit_title', 'commit_message']),
  netlify: Object.freeze(['siteId', 'clear_cache']),
});

const WRITE_USER_FIELDS = Object.freeze(['service', 'operation', 'operationId']
  .concat(WRITE_PROVIDER_FIELDS.github, WRITE_PROVIDER_FIELDS.netlify)
  .filter((field, index, all) => all.indexOf(field) === index));

const MERGE_METHODS = Object.freeze(['merge', 'squash', 'rebase']);

module.exports = {
  SERVICE_VALUES,
  OPERATION_VALUES,
  OPERATIONS,
  PROVIDER_FIELDS,
  USER_FIELDS,
  WRITE_OPERATION_VALUES,
  WRITE_OPERATIONS,
  WRITE_PROVIDER_FIELDS,
  WRITE_USER_FIELDS,
  MERGE_METHODS,
};
