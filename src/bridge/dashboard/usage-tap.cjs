'use strict';

const { Transform } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');

const DEFAULT_EVENT_LIMIT = 2 * 1024 * 1024;
const FRAME_BOUNDARY = /\r?\n\r?\n/;

const isCount = value => Number.isSafeInteger(value) && value >= 0;

/** The usage one provider event reports, in either API's vocabulary, or null. */
function usageOf(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { return null; } // A partial or non-JSON event carries no usage.
  const usage = value?.usage || value?.response?.usage;
  const input = usage?.input_tokens ?? usage?.prompt_tokens;
  const output = usage?.output_tokens ?? usage?.completion_tokens;
  if (!isCount(input) || !isCount(output)) return null;
  return {
    input, output,
    cached: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.input_tokens_details?.cached_tokens ?? null,
    model: value.model || value.response?.model || null,
    responseId: value.id || value.response?.id || null,
  };
}

const eventData = frame => frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
  .map(line => line.slice(5).trimStart()).join('\n');

/**
 * Split a server-sent event stream into frames without holding more than `limit` characters. An
 * oversized frame is dropped, and its boundary resumes reading, so later usage is still counted.
 */
function createFrameReader(limit, onFrame) {
  let pending = '';
  let skipping = false;
  return text => {
    pending += text;
    for (let match = FRAME_BOUNDARY.exec(pending); match; match = FRAME_BOUNDARY.exec(pending)) {
      const frame = pending.slice(0, match.index);
      pending = pending.slice(match.index + match[0].length);
      if (!skipping && frame.length <= limit) onFrame(frame);
      skipping = false;
    }
    if (pending.length > limit) { pending = ''; skipping = true; }
  };
}

/** Collect a whole JSON document up to `limit` characters; a larger one reads as empty. */
function createDocumentReader(limit) {
  let text = '';
  let overflowed = false;
  return {
    write(part) {
      if (overflowed) return;
      text += part;
      if (text.length > limit) { text = ''; overflowed = true; }
    },
    end: () => text,
  };
}

/**
 * A pass-through stream that reads token usage from a response. Every byte is forwarded untouched
 * and nothing is logged. A compressed stream stays opaque: only its bytes are counted.
 */
function createUsageTap({ contentType, contentEncoding, maxEventBytes, onBytes, onUsage }) {
  const limit = Number.isSafeInteger(maxEventBytes) && maxEventBytes > 0 ? maxEventBytes : DEFAULT_EVENT_LIMIT;
  const opaque = !!contentEncoding && contentEncoding !== 'identity';
  const streaming = /text\/event-stream/i.test(contentType || '');
  const decoder = new StringDecoder('utf8');
  const inspect = raw => { const usage = usageOf(raw); if (usage) onUsage(usage); };
  const document = createDocumentReader(limit);
  const write = streaming ? createFrameReader(limit, frame => inspect(eventData(frame))) : document.write;
  return new Transform({
    transform(chunk, _encoding, callback) {
      onBytes(chunk.length);
      if (!opaque) write(decoder.write(chunk));
      callback(null, chunk);
    },
    flush(callback) {
      if (!opaque && !streaming) {
        document.write(decoder.end());
        inspect(document.end());
      }
      callback();
    },
  });
}

module.exports = { createUsageTap };
