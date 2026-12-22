'use strict';
// Text helpers shared by the stream reducers: bounded control-character
// cleaning and extraction of assistant/stream text from SDK message shapes.

const { isObject } = require('../../shared/validate.cjs');
const { ERROR_LIMIT } = require('./limits.cjs');

function cleanText(value, limit = ERROR_LIMIT) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, limit);
}

/**
 * The assistant message's content blocks, from either the SDK's
 * `message.message.content` or the flattened `message.content` shape. Only the
 * block type and a tool block's `name`/`id` are ever inspected; block text and
 * tool input stay unread.
 */
function contentBlocks(message) {
  const content = Array.isArray(message?.message?.content) ? message.message.content
    : (Array.isArray(message?.content) ? message.content : []);
  return content;
}

function assistantText(message) {
  const content = contentBlocks(message);
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

function streamDeltaText(message) {
  const event = isObject(message?.event) ? message.event : null;
  if (!event) return '';
  if (event.type === 'content_block_delta' && isObject(event.delta)) {
    if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string') return event.delta.text;
    if (typeof event.delta.text === 'string') return event.delta.text;
  }
  if (event.type === 'content_block_start' && isObject(event.content_block)
    && event.content_block.type === 'text' && typeof event.content_block.text === 'string') {
    return event.content_block.text;
  }
  return '';
}

function safeOnText(onText, chunk) {
  if (typeof onText !== 'function' || !chunk) return;
  try {
    const value = onText(chunk);
    if (value && typeof value.then === 'function') value.catch(() => { /* a UI callback must not fail the run */ });
  } catch { /* a UI callback must not fail the run */ }
}

module.exports = { cleanText, contentBlocks, assistantText, streamDeltaText, safeOnText };
