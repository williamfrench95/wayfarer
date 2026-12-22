'use strict';
const { isObject } = require('../../shared/validate.cjs');
const { asText } = require('./strings.cjs');

const QUOTA_ERROR_CODES = new Set(['usageLimitExceeded', 'rateLimitExceeded', 'sessionBudgetExceeded']);

/**
 * The app-server reports cache reads as `cachedInputTokens`; the dispatcher's
 * token vocabulary (and the sibling Claude/DSH adapters) call that counter
 * `cached_tokens`, so the cache is not silently dropped by the backend's
 * `tokensOf` reader, which only knows `cached_tokens` / `cache_read_*`.
 */
function tokensOf(total) {
  const pick = key => (Number.isSafeInteger(total[key]) && total[key] >= 0 ? total[key] : null);
  return {
    input_tokens: pick('inputTokens'),
    output_tokens: pick('outputTokens'),
    cached_tokens: pick('cachedInputTokens'),
    reasoning_output_tokens: pick('reasoningOutputTokens'),
    total_tokens: pick('totalTokens'),
  };
}

/** `thread/tokenUsage/updated` -> the dispatcher's token vocabulary, or null. */
function normalizeUsage(tokenUsage) {
  if (!isObject(tokenUsage)) return null;
  const total = isObject(tokenUsage.total) ? tokenUsage.total : null;
  if (!total) return null;
  const usage = tokensOf(total);
  if (Number.isSafeInteger(tokenUsage.modelContextWindow) && tokenUsage.modelContextWindow > 0) {
    usage.context_window = tokenUsage.modelContextWindow;
  }
  if (Object.values(usage).every(value => value === null)) return null;
  return usage;
}

/** CodexErrorInfo is a string tag or a single-key object; both shapes occur. */
function errorCodeOf(info) {
  if (typeof info === 'string') return info;
  if (isObject(info)) return Object.keys(info)[0] || null;
  return null;
}

function httpStatusOf(info) {
  if (!isObject(info)) return null;
  for (const value of Object.values(info)) {
    if (isObject(value) && Number.isSafeInteger(value.httpStatusCode)) return value.httpStatusCode;
  }
  return null;
}

function isQuotaError(info, message) {
  const code = errorCodeOf(info);
  if (code && QUOTA_ERROR_CODES.has(code)) return true;
  if (httpStatusOf(info) === 429) return true;
  return /usage limit|rate limit|quota exceeded|\b429\b/i.test(asText(message));
}

function errorMessageOf(error) {
  if (isObject(error) && typeof error.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  return '';
}

function isQuotaMessage(message) {
  return /usage limit|rate limit|quota exceeded|\b429\b/i.test(asText(message));
}

module.exports = {
  normalizeUsage,
  isQuotaError,
  errorMessageOf,
  isQuotaMessage,
};
