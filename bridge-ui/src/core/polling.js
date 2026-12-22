// Stops the poll timers.

import { state } from './state.js';

export function stopPolling() {
  clearTimeout(state.listTimer);
  clearTimeout(state.sessionTimer);
  if (state.pollAbort) state.pollAbort.abort();
  if (state.openAbort) state.openAbort.abort();
}
