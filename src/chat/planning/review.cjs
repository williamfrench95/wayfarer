'use strict';

const { MODE } = require('../../shared/planning-tools.cjs');
const { outcomeBy, reportedText } = require('./delegation.cjs');
const { requireValid } = require('./tool-arguments.cjs');
const {
  CLAUDE_REVIEW, CLAUDE_REVIEW_MODEL, CLAUDE_REVIEW_PROVIDER, CLAUDE_REVIEW_TIMEOUT_MS, reviewUsageRecords,
} = require('./tools.cjs');

// A missing, empty or foreign status is never dressed up as a completed review.
const judge = outcomeBy((status, value) => value.status === 'completed' && value.isError !== true);

/** `claude_review`: a read-only audit by a Claude model, in its own child chat. */
class ClaudeReview {
  constructor({ worktree, childEnvironment, claudeReviewer, runClaudeReview, ledger, children, delegations }) {
    this.worktree = worktree;
    this.childEnvironment = childEnvironment;
    this.claudeReviewer = claudeReviewer;
    this.runClaudeReview = runClaudeReview;
    this.ledger = ledger;
    this.children = children;
    this.delegations = delegations;
    const limit = claudeReviewer.REVIEW_TIMEOUT_MS;
    this.timeoutMs = Number.isFinite(limit) && limit > 0 ? limit : CLAUDE_REVIEW_TIMEOUT_MS;
  }

  async run(args, cap, call) {
    const value = requireValid(this.claudeReviewer.validateReviewArgs(args), 'Invalid review arguments.');
    // The model actually requested names the child from the start, so a Fable or Sonnet review is
    // never shown as Opus while it is in flight.
    const model = typeof value.model === 'string' && value.model ? value.model : CLAUDE_REVIEW_MODEL;
    let helper = null;
    return this.delegations.run({ cap, call, tool: CLAUDE_REVIEW, prompt: value.prompt,
      provider: CLAUDE_REVIEW_PROVIDER, model, judge,
      start: ({ child, feed, onEvent }) => {
        helper = this.#issueHelper(cap, child, feed);
        return this.runClaudeReview({ arguments: value, worktree: this.worktree, signal: call.signal, onEvent,
          timeoutMs: this.timeoutMs, env: this.childEnvironment,
          ...(helper ? { planningTools: { url: helper.url, token: helper.token, mode: MODE.review } } : {}) });
      },
      // Whatever ended the review, its helper capability never outlives it.
      release: () => this.ledger.revokeReviewHelper(helper),
      bill: (reported, child) => this.children.reportReviewUsage(reviewUsageRecords(reported), child.id, Date.now(), model),
      failureText: (reported, kind) => reportedText(reported) || `Claude review did not complete (${kind || 'error'}).` });
  }

  /**
   * The only place a review-scope capability is issued. It shares the root turn's budget, and every
   * helper call is kept on the reviewer child and linked to the root under that child's id, so the
   * root shows the review and not its grandchildren.
   */
  #issueHelper(cap, child, feed) {
    return this.ledger.issueReviewHelper(cap, child, event => {
      feed.keep(event);
      try { cap.onDelegated?.({ ...event, childSessionId: child.id }); } catch { /* telemetry never breaks a delegation */ }
    });
  }
}

module.exports = { ClaudeReview };
