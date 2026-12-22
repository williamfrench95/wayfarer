// Orders the running turn after the messages already in the transcript.

import { node } from '../core/dom.js';
import { text } from '../core/format.js';
import { renderRich } from '../markdown/blocks.js';

// Preserve the observed stream boundary around steering. Missing legacy
// offsets keep their original order rather than inventing chronology.
export function threadTimeline(list, turn, partial) {
  const result = [], turnId = turn && text(turn.id);
  let pending = [];
  function flush(reply, live) {
    const content = live ? partial : text(reply.content);
    let cursor = 0;
    const valid = pending.length && pending.every(function (entry) {
      const offset = entry.steering.assistantOffset;
      if (!Number.isInteger(offset) || offset < cursor || offset > content.length) return false;
      cursor = offset; return true;
    });
    cursor = 0;
    if (!valid) {
      pending.forEach(function (entry) { result.push({ message: entry }); });
    } else {
      pending.forEach(function (entry) {
        const offset = entry.steering.assistantOffset;
        if (offset > cursor) result.push({ segment: content.slice(cursor, offset), live: false });
        result.push({ message: entry }); cursor = offset;
      });
    }
    if (live) { if (content.slice(cursor)) result.push({ segment: content.slice(cursor), live: true }); }
    else result.push({ message: Object.assign({}, reply, { content: content.slice(cursor) }) });
    pending = [];
  }
  list.forEach(function (entry) {
    if (entry.role === 'user' && entry.steering && entry.steering.turnId) {
      if (pending.length && pending[0].steering.turnId !== entry.steering.turnId) {
        pending.forEach(function (old) { result.push({ message: old }); }); pending = [];
      }
      pending.push(entry); return;
    }
    if (entry.role === 'assistant' && pending.length && entry.turnId === pending[0].steering.turnId) {
      flush(entry, false); return;
    }
    pending.forEach(function (old) { result.push({ message: old }); }); pending = [];
    result.push({ message: entry });
  });
  if (pending.length && turnId && pending[0].steering.turnId === turnId) flush(null, true);
  else {
    pending.forEach(function (entry) { result.push({ message: entry }); });
    if (partial) result.push({ segment: partial, live: true });
  }
  return result;
}

export function streamingNode(value, live) {
  const wrapper = node('article', 'wf-msg wf-msg-assistant');
  wrapper.appendChild(node('div', 'wf-msg-head', live === false ? 'Assistant' : 'Assistant · streaming'));
  const body = node('div', 'wf-stream');
  /* The partial answer runs through the same renderer, so an open fence
     already reads as a code block instead of a wall of backticks. */
  renderRich(body, value);
  if (live !== false) body.appendChild(node('span', 'wf-caret'));
  wrapper.appendChild(body);
  return wrapper;
}
