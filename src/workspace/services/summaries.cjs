'use strict';

const { DEFAULTS } = require('./constants.cjs');
const { ServiceError } = require('./errors.cjs');

/*
 * Provider payloads are reduced to a small, fixed set of bounded fields before
 * they reach a caller, so an unexpected or hostile response can never inflate
 * the result or smuggle extra data through.
 */

function bounded(value, max) {
  if (value === null || value === undefined) return null;
  const string = typeof value === 'string' ? value : String(value);
  return string.length > max ? string.slice(0, max) : string;
}

function finite(value) {
  return Number.isFinite(value) ? value : null;
}

function take(value, max) {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

function summarizeRepository(payload) {
  return {
    fullName: bounded(payload.full_name, 200),
    private: payload.private === true,
    description: bounded(payload.description, 400),
    defaultBranch: bounded(payload.default_branch, 120),
    language: bounded(payload.language, 60),
    stars: finite(payload.stargazers_count),
    openIssues: finite(payload.open_issues_count),
    updatedAt: bounded(payload.updated_at, 40),
    url: bounded(payload.html_url, 300),
  };
}

function summarizeIssue(payload) {
  return {
    number: finite(payload.number),
    title: bounded(payload.title, 300),
    state: bounded(payload.state, 20),
    author: payload.user ? bounded(payload.user.login, 80) : null,
    isPullRequest: Boolean(payload.pull_request),
    comments: finite(payload.comments),
    labels: take(payload.labels, 20).map(label => bounded(label && label.name, 60)).filter(Boolean),
    createdAt: bounded(payload.created_at, 40),
    updatedAt: bounded(payload.updated_at, 40),
  };
}

function summarizeComment(payload) {
  return {
    id: finite(payload.id),
    author: payload.user ? bounded(payload.user.login, 80) : null,
    createdAt: bounded(payload.created_at, 40),
    body: bounded(payload.body, 2000),
  };
}

function summarizeCommit(payload) {
  const commit = payload.commit || {};
  const author = commit.author || {};
  const firstLine = typeof commit.message === 'string' ? commit.message.split('\n')[0] : null;
  return {
    sha: bounded(payload.sha, 40),
    message: bounded(firstLine, 300),
    author: payload.author ? bounded(payload.author.login, 80) : null,
    authorName: bounded(author.name, 120),
    date: bounded(author.date, 40),
  };
}

function summarizeCompare(payload, limit) {
  return {
    status: bounded(payload.status, 20),
    aheadBy: finite(payload.ahead_by),
    behindBy: finite(payload.behind_by),
    totalCommits: finite(payload.total_commits),
    commits: take(payload.commits, limit).map(summarizeCommit),
    files: take(payload.files, Math.min(limit, 50)).map(file => ({
      filename: bounded(file.filename, 300),
      status: bounded(file.status, 20),
      additions: finite(file.additions),
      deletions: finite(file.deletions),
    })),
  };
}

// Base64 source only. A NUL byte in the decoded bytes means binary, and the
// decoded body is withheld rather than returned as mojibake.
function summarizeFile(payload) {
  const summary = {
    path: bounded(payload.path, 512),
    sha: bounded(payload.sha, 40),
    size: finite(payload.size),
    type: bounded(payload.type, 20),
    encoding: bounded(payload.encoding, 20),
  };
  if (payload.encoding !== 'base64' || typeof payload.content !== 'string') return summary;
  if (Number.isFinite(summary.size) && summary.size > DEFAULTS.maxFileDecodeBytes) {
    summary.withheld = 'file exceeds the decoded-source ceiling';
    return summary;
  }
  let buffer;
  try {
    buffer = Buffer.from(payload.content.replace(/\s+/g, ''), 'base64');
  } catch {
    summary.withheld = 'content was not decodable base64';
    return summary;
  }
  if (buffer.includes(0)) {
    summary.binary = true;
    summary.content = null;
    return summary;
  }
  summary.decodedBytes = buffer.length;
  summary.content = bounded(buffer.toString('utf8'), DEFAULTS.maxDecodedChars);
  if (buffer.length > DEFAULTS.maxDecodedChars) summary.contentTruncated = true;
  return summary;
}

function summarizeSite(payload) {
  return {
    id: bounded(payload.id, 64),
    name: bounded(payload.name, 200),
    url: bounded(payload.url, 300),
    sslUrl: bounded(payload.ssl_url, 300),
    state: bounded(payload.state, 40),
    customDomain: bounded(payload.custom_domain, 300),
    branch: bounded(payload.branch, 200),
    createdAt: bounded(payload.created_at, 40),
    updatedAt: bounded(payload.updated_at, 40),
  };
}

function summarizeDeploy(payload) {
  return {
    id: bounded(payload.id, 64),
    siteId: bounded(payload.site_id, 64),
    state: bounded(payload.state, 40),
    branch: bounded(payload.branch, 200),
    context: bounded(payload.context, 40),
    commitRef: bounded(payload.commit_ref, 64),
    errorMessage: bounded(payload.error_message, 300),
    createdAt: bounded(payload.created_at, 40),
    publishedAt: bounded(payload.published_at, 40),
    url: bounded(payload.ssl_url || payload.url, 300),
  };
}

function summarizePullRequest(payload) {
  const head = payload.head || {};
  const base = payload.base || {};
  return {
    number: finite(payload.number),
    title: bounded(payload.title, 300),
    state: bounded(payload.state, 20),
    draft: payload.draft === true,
    merged: payload.merged === true,
    mergedAt: bounded(payload.merged_at, 40),
    mergeableState: bounded(payload.mergeable_state, 40),
    author: payload.user ? bounded(payload.user.login, 80) : null,
    head: { ref: bounded(head.ref, 200), sha: bounded(head.sha, 40) },
    base: { ref: bounded(base.ref, 200), sha: bounded(base.sha, 40) },
    additions: finite(payload.additions),
    deletions: finite(payload.deletions),
    changedFiles: finite(payload.changed_files),
    comments: finite(payload.comments),
    reviewComments: finite(payload.review_comments),
    createdAt: bounded(payload.created_at, 40),
    updatedAt: bounded(payload.updated_at, 40),
    url: bounded(payload.html_url, 300),
  };
}

function summarizeCheckRuns(payload, limit) {
  const runs = take(payload.check_runs, limit).map(run => ({
    name: bounded(run.name, 200),
    status: bounded(run.status, 40),
    conclusion: bounded(run.conclusion, 40),
    startedAt: bounded(run.started_at, 40),
    completedAt: bounded(run.completed_at, 40),
    url: bounded(run.html_url, 300),
  }));
  return { totalCount: finite(payload.total_count), count: runs.length, checkRuns: runs };
}

function listEnvelope(envelope, kind, payload, limit, summarizeItem) {
  const items = take(payload, limit).map(summarizeItem);
  return Object.assign(envelope, { kind, count: items.length, items });
}

function itemEnvelope(envelope, kind, item) {
  return Object.assign(envelope, { kind, item });
}

function summarizeGithub(envelope, operation, payload, limit) {
  switch (operation) {
    case 'repo':
      return itemEnvelope(envelope, 'github.repository', summarizeRepository(payload));
    case 'issues':
      return listEnvelope(envelope, 'github.issues', payload, limit, summarizeIssue);
    case 'issue':
      return itemEnvelope(envelope, 'github.issue', summarizeIssue(payload));
    case 'issue_comments':
      return listEnvelope(envelope, 'github.issue_comments', payload, limit, summarizeComment);
    case 'file':
      return itemEnvelope(envelope, 'github.file', summarizeFile(payload));
    case 'commits':
      return listEnvelope(envelope, 'github.commits', payload, limit, summarizeCommit);
    case 'compare':
      return itemEnvelope(envelope, 'github.compare', summarizeCompare(payload, limit));
    case 'pull_requests':
      return listEnvelope(envelope, 'github.pull_requests', payload, limit, summarizePullRequest);
    case 'pull_request':
      return itemEnvelope(envelope, 'github.pull_request', summarizePullRequest(payload));
    case 'pull_request_checks':
      return itemEnvelope(envelope, 'github.pull_request_checks', summarizeCheckRuns(payload, limit));
    default:
      throw new ServiceError('unsupported_operation', 'unsupported github operation');
  }
}

function summarizeNetlify(envelope, operation, payload, limit) {
  switch (operation) {
    case 'sites':
      return listEnvelope(envelope, 'netlify.sites', payload, limit, summarizeSite);
    case 'site':
      return itemEnvelope(envelope, 'netlify.site', summarizeSite(payload));
    case 'deploys':
      return listEnvelope(envelope, 'netlify.deploys', payload, limit, summarizeDeploy);
    case 'deploy':
      return itemEnvelope(envelope, 'netlify.deploy', summarizeDeploy(payload));
    default:
      throw new ServiceError('unsupported_operation', 'unsupported netlify operation');
  }
}

function summarize(plan, payload, limit) {
  const envelope = { service: plan.provider, operation: plan.operation };
  return plan.provider === 'github'
    ? summarizeGithub(envelope, plan.operation, payload, limit)
    : summarizeNetlify(envelope, plan.operation, payload, limit);
}

/*
 * A write response is sanitized down to the fields an orchestrator needs to
 * confirm what happened: the pull request HTML URL, number and head SHA, the
 * merge result, and the Netlify build/deploy id and URLs.
 */
function summarizePullRequestWrite(payload) {
  const head = payload.head || {};
  const base = payload.base || {};
  return {
    number: finite(payload.number),
    title: bounded(payload.title, 300),
    state: bounded(payload.state, 20),
    draft: payload.draft === true,
    merged: payload.merged === true,
    headSha: bounded(head.sha, 40),
    headRef: bounded(head.ref, 200),
    baseRef: bounded(base.ref, 200),
    url: bounded(payload.html_url, 300),
  };
}

function summarizeBuild(payload) {
  return {
    id: bounded(payload.id, 64),
    deployId: bounded(payload.deploy_id, 64),
    state: bounded(payload.state, 40),
    done: payload.done === true,
    error: bounded(payload.error, 300),
    sha: bounded(payload.sha, 64),
    branch: bounded(payload.branch, 200),
    // Branch is never sent, so this is always the site's default production build.
    production: true,
    createdAt: bounded(payload.created_at, 40),
    deployUrl: bounded(payload.deploy_url || payload.ssl_url || payload.url, 300),
  };
}

function summarizeWrite(plan, payload) {
  const envelope = { service: plan.provider, operation: plan.operation };
  if (plan.provider === 'github') {
    if (plan.operation === 'pull_request_merge') {
      return Object.assign(envelope, {
        kind: 'github.pull_request_merge',
        item: {
          merged: payload.merged === true,
          message: bounded(payload.message, 300),
          sha: bounded(payload.sha, 40),
        },
      });
    }
    return Object.assign(envelope, { kind: 'github.pull_request', item: summarizePullRequestWrite(payload) });
  }
  return Object.assign(envelope, {
    kind: 'netlify.build',
    note: 'default production build (branch omitted)',
    item: summarizeBuild(payload),
  });
}

module.exports = { bounded, summarize, summarizeWrite };
