'use strict';

const compaction = require('../compaction.cjs');

/**
 * Watch a context-compaction request without changing it. Compaction is identified from the
 * protocol (the path or x-codex-turn-metadata), never from prompt text. The client's bytes and the
 * route stay exactly as they arrived; only the response stream is observed.
 *
 * Returns null for a request with nothing to observe, otherwise a function that attaches to the
 * upstream response and returns `{ transform, report }`.
 */
function watchCompaction(exchange, url, body, route) {
  const { req } = exchange;
  const classification = compaction.classifyCompaction({ method: req.method, path: url.pathname, headers: req.headers, body });
  const plan = classification?.isCompaction ? compaction.planCompaction(classification, route) : null;
  if (!plan) return null;
  exchange.log('compaction_route', {
    protocol: classification.protocol, client: classification.client, signal: classification.signal,
    action: plan.action, provider: plan.provider, model: plan.model,
    nativeContract: plan.nativeContract, observable: plan.observable,
  });
  if (!plan.observable) return null;
  return upstream => {
    // Forwards every byte untouched and never buffers more than its fixed budget.
    const observer = compaction.createCompactionObserver({
      plan, contentType: upstream.headers['content-type'], contentEncoding: upstream.headers['content-encoding'],
    });
    return {
      transform: observer.transform,
      report: () => reportCompaction(exchange, classification.protocol, plan, observer.finish()),
    };
  };
}

/** Publish the diagnosis: counts and codes only, never a response frame or body. */
function reportCompaction(exchange, protocol, plan, { diagnosis, audit }) {
  const { provider } = exchange;
  const outcome = {
    ok: diagnosis.ok, code: diagnosis.code, compactionItems: audit.compactionItems,
    outputItems: audit.outputItems, opaque: audit.opaque, truncated: audit.truncated,
  };
  exchange.state.dashboard.compaction(exchange.id, { provider, protocol, ...outcome });
  exchange.log('compaction_result', { protocol, provider, action: plan.action, nativeContract: plan.nativeContract, ...outcome });
}

module.exports = { watchCompaction };
