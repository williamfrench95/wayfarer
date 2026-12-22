'use strict';

const { PLANNING_TOOLS } = require('../../shared/planning-tools.cjs');
const { validateWorkerTask } = require('../cockpit-worker-routing.cjs');
const { ChatError } = require('../core/errors.cjs');
const { PLANNING_PROMPT_LIMIT } = require('../core/limits.cjs');
const { CLAUDE_REVIEW, DSH_IMPLEMENT, OPEN_ARTIFACT, SERVICE_WRITE } = require('./tools.cjs');

const invalid = message => new ChatError(400, 'planning_arguments_invalid', message);
const isPrompt = value => typeof value === 'string' && value.trim().length > 0 && value.length <= PLANNING_PROMPT_LIMIT;
const isAbsoluteWorktree = value => typeof value === 'string' && value.length > 0 && value.length <= 4096
  && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(value);

/** The validated value of a sibling module's `{ ok, value, error }` verdict, or its coded refusal. */
function requireValid(verdict, fallback) {
  if (verdict?.ok === true && verdict.value) return verdict.value;
  const error = verdict?.error;
  throw new ChatError(400, 'planning_' + (error ? error.code : 'invalid_arguments'), error ? String(error.message) : fallback);
}

function assertPromptOnly(args) {
  if (Object.keys(args).length !== 1 || !isPrompt(args.prompt)) {
    throw invalid(`prompt must be the only argument and between 1 and ${PLANNING_PROMPT_LIMIT} characters.`);
  }
}

function assertImplementArguments(args) {
  const unknown = Object.keys(args).some(key => key !== 'prompt' && key !== 'worktree');
  if (unknown || !isPrompt(args.prompt) || (Object.hasOwn(args, 'worktree') && !isAbsoluteWorktree(args.worktree))) {
    throw invalid(`prompt (1-${PLANNING_PROMPT_LIMIT} characters) and an optional absolute worktree path are the only arguments.`);
  }
}

function assertInventoryArguments(args) {
  if (Object.keys(args).some(key => !['path', 'depth', 'cursor'].includes(key)) || typeof args.path !== 'string') {
    throw invalid('Inventory needs a path inside an approved read root.');
  }
}

/** Refuse unusable arguments before any budget is spent. Every tool checks again before it runs. */
function assertToolArguments(name, args, mode, { services, artifacts, claudeReviewer, runClaudeReview }) {
  if (name === 'worker_dispatch') {
    try { validateWorkerTask(args, mode); }
    catch { throw invalid('Invalid worker task or operation not allowed in this mode.'); }
  } else if (name === 'workspace_inspect') assertInventoryArguments(args);
  else if (name === OPEN_ARTIFACT) requireValid(artifacts.validateArtifactArgs(args), 'Invalid artifact arguments.');
  else if (name === CLAUDE_REVIEW) {
    if (typeof runClaudeReview !== 'function') {
      throw new ChatError(503, 'planning_service_unavailable', 'The Claude review runner is not available in this deployment.');
    }
    requireValid(claudeReviewer.validateReviewArgs(args), 'Invalid review arguments.');
  } else if (name === DSH_IMPLEMENT) assertImplementArguments(args);
  else if (PLANNING_TOOLS[name].budget !== 'service') assertPromptOnly(args);
  else if (name === SERVICE_WRITE) {
    if (typeof services.validateServiceWriteArgs !== 'function' || typeof services.runServiceWrite !== 'function') {
      throw new ChatError(503, 'planning_service_unavailable', 'The service writer is not available in this deployment.');
    }
    requireValid(services.validateServiceWriteArgs(args), 'Invalid service write arguments.');
  } else requireValid(services.validateServiceArgs(args), 'Invalid service arguments.');
}

module.exports = { assertToolArguments, requireValid };
