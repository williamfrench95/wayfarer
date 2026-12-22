'use strict';

const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const { ChatError } = require('../core/errors.cjs');
const { TEXT_LIMIT } = require('../core/limits.cjs');
const { tokensOf } = require('../core/provider-output.cjs');

class DeepseekRunner {
  constructor({ timeoutMs }) {
    this.timeoutMs = timeoutMs;
  }

  run(prompt, signal, model) {
    return new Promise((resolve, reject) => {
    // The turn's abort signal is given to the request itself, so a Stop really tears the direct
    // Flash call down instead of leaving it streaming into a turn that already settled.
    const key = process.env.DEEPSEEK_API_KEY;
    const payload = Buffer.from(JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: prompt }] }));
    const request = https.request('https://api.deepseek.com/chat/completions', { method: 'POST', signal, headers: {
      'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${key}`, 'content-length': payload.length } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new ChatError(502, 'provider_error', `DeepSeek returned HTTP ${response.statusCode}.`)); return; }
      const startedAt = Date.now();
      let text = '', usage = null, buffer = '';
      const decoder = new StringDecoder('utf8');
      response.on('data', chunk => {
        buffer += decoder.write(chunk);
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let value;
          try { value = JSON.parse(data); } catch { continue; }
          const delta = value.choices?.[0]?.delta?.content;
          if (typeof delta === 'string') text = (text + delta).slice(0, TEXT_LIMIT);
          usage = tokensOf(value.usage) || usage;
        }
      });
      response.on('end', () => resolve({ status: text.trim() ? 'completed' : 'error', kind: text.trim() ? null : 'empty', startedAt, durationMs: Date.now() - startedAt,
        model, responseId: null, usage, text: text.trim(), partial: !!text.trim() }));
      response.on('error', reject);
    });
    request.setTimeout(this.timeoutMs, () => request.destroy(new Error('timeout')));
    request.on('error', () => reject(new ChatError(502, 'provider_error', 'DeepSeek request failed.')));
    request.end(payload);
  });
  }
}

module.exports = { DeepseekRunner };
