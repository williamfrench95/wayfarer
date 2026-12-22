// How a write that must not go out, or was refused, is told to the reader.

import { isNumber } from '../core/format.js';
import { renderComposer } from '../core/repaint.js';
import { noteError } from '../core/status.js';

/* Refuses before anything is written: the reason is shown and the text stays in
   the box. */
export function refuseSend(message) {
  noteError(message);
  renderComposer();
}

/* A 4xx means the bridge read the request and applied nothing. Any other
   failure leaves the outcome unknown. */
export function refusedOutright(error) {
  return isNumber(error && error.status) && error.status >= 400 && error.status < 500;
}
