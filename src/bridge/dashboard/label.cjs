'use strict';

const LABEL_LIMIT = 160;

/** A string safe to publish in the snapshot: no control characters and bounded, or null. */
function cleanLabel(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f]/g, '').slice(0, LABEL_LIMIT) : null;
}

module.exports = { cleanLabel };
