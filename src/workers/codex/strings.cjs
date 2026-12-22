'use strict';

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/** The first non-empty, bounded line of a command, for a compact summary label. */
function firstLine(text) {
  const line = asText(text).split('\n').map(part => part.trim()).find(Boolean) || '';
  return line;
}

function lastLine(text) {
  const lines = asText(text).split('\n').filter(line => line.trim().length > 0);
  return lines.length ? lines[lines.length - 1].trim().slice(0, 200) : '';
}

module.exports = {
  asText,
  firstLine,
  lastLine,
};
