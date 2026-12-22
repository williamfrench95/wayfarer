'use strict';

/**
 * One call's deadline and cancellation. The returned `signal` aborts when the
 * caller's signal aborts or `budgetMs` elapses, whichever comes first, and
 * `reason()` says which ('aborted' or 'timeout', null while neither happened).
 * `dispose()` must run when the call ends so neither the timer nor the listener
 * on a long-lived caller signal outlives it.
 */
function createCallBudget({ parentSignal, budgetMs }) {
  const controller = new AbortController();
  let abortReason = null;
  const abortWith = reason => {
    if (abortReason) return;
    abortReason = reason;
    controller.abort();
  };
  const onParentAbort = () => abortWith('aborted');
  if (parentSignal) {
    if (parentSignal.aborted) abortWith('aborted');
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => abortWith('timeout'), budgetMs);
  return {
    signal: controller.signal,
    reason: () => abortReason,
    dispose() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

module.exports = { createCallBudget };
