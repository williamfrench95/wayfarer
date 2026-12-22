'use strict';

// Which provider owns a request, and exactly which of the client's headers it may see.
const { BridgeError } = require('./errors.cjs');

const UPSTREAMS = Object.freeze({
  openai: 'https://chatgpt.com/backend-api/codex',
  deepseek: 'https://api.deepseek.com',
});
// Only configured aliases opt into DeepSeek.
const DEEPSEEK_MODELS = Object.freeze({
  'deepseek-flash': 'deepseek-flash',
  'deepseek/deepseek-flash': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
  'deepseek/deepseek-v4-pro': 'deepseek-v4-pro',
});
const INFERENCE_ENDPOINTS = new Set(['/responses', '/responses/compact', '/responses/lite', '/chat/completions']);
const VENDOR_ENDPOINTS = new Set(['/responses', '/chat/completions']);
const CODEX_HEADERS = new Set(['authorization', 'chatgpt-account-id', 'openai-beta', 'user-agent', 'originator',
  'session_id', 'conversation_id', 'version']);

/** The provider and upstream model for a requested model. Everything unrecognised is OpenAI's, unchanged. */
function routeModel(model) {
  if (typeof model !== 'string') throw new BridgeError(400, 'model_required', 'A model is required.');
  return Object.hasOwn(DEEPSEEK_MODELS, model)
    ? { provider: 'deepseek', model: DEEPSEEK_MODELS[model] } : { provider: 'openai', model };
}

/**
 * The headers one upstream receives. The client's OAuth, account and session headers can only ever
 * reach the official Codex backend; every other provider gets the bridge's own key.
 */
function upstreamHeaders(incoming, provider, keys) {
  const result = {
    'content-type': 'application/json', accept: 'text/event-stream, application/json', 'accept-encoding': 'identity',
  };
  if (provider !== 'openai') {
    if (!keys[provider]) {
      throw new BridgeError(503, 'provider_key_missing', 'The bridge has no DEEPSEEK_API_KEY. Set the Windows user variable and restart the bridge.');
    }
    return { ...result, authorization: `Bearer ${keys[provider]}` };
  }
  if (!incoming.authorization?.startsWith('Bearer ')) {
    throw new BridgeError(401, 'auth_required', 'Codex must supply its ChatGPT authorization.');
  }
  for (const [name, value] of Object.entries(incoming)) {
    if (CODEX_HEADERS.has(name) || name.startsWith('x-codex-') || name.startsWith('x-openai-')) result[name] = value;
  }
  return result;
}

/**
 * Classify a proxied request.
 * @returns {{suffix: string, kind: 'models'|'search'|'inference'}}
 */
function parseEndpoint(req, url) {
  const suffix = url.pathname.replace(/^\/v1(?=\/)/, '');
  if (req.method === 'GET' && suffix === '/models') return { suffix, kind: 'models' };
  const kind = suffix === '/alpha/search' ? 'search' : 'inference';
  if (req.method !== 'POST' || (kind === 'inference' && !INFERENCE_ENDPOINTS.has(suffix))) {
    throw new BridgeError(404, 'unsupported_endpoint', 'Unsupported bridge endpoint.');
  }
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw new BridgeError(415, 'json_required', 'Content-Type must be application/json.');
  }
  return { suffix, kind };
}

/** Only the Codex backend stores conversations; every other route needs the full input history. */
function assertStateless(body) {
  if (body.previous_response_id || body.conversation || body.background) {
    throw new BridgeError(400, 'stateless_provider', 'Supply the full input history; server-stored conversations and background mode are not supported.');
  }
}

/** Refuse a request a vendor provider cannot serve faithfully, instead of sending a degraded one. */
function assertVendorCompatible(provider, suffix, body) {
  if (provider === 'openai') return;
  if (!VENDOR_ENDPOINTS.has(suffix)) {
    throw new BridgeError(400, 'endpoint_not_supported_by_provider', 'This provider requires stateless full /responses or /chat/completions requests.');
  }
  assertStateless(body);
  if (provider === 'deepseek' && Array.isArray(body.input) && body.input.some(item => item.type === 'agent_message')) {
    throw new BridgeError(400, 'unsupported_collaboration_format', 'This task uses OpenAI-specific agent messages that DeepSeek cannot read. Start a fresh parent task with the installed v1 collaboration catalog, or use Luna in this older task.');
  }
}

module.exports = { UPSTREAMS, assertStateless, assertVendorCompatible, parseEndpoint, routeModel, upstreamHeaders };
