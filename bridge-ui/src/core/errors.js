// API failures and what they mean to the reader.

import { isNumber } from './format.js';

export function ApiError(message, status, code) {
  const error = new Error(message);
  error.name = 'ApiError';
  error.status = isNumber(status) ? status : 0;
  error.code = code || '';
  return error;
}

export function errorText(error) {
  if (!error) return 'Request failed.';
  if (error.status === 0 && /abort/i.test(String(error.name || ''))) return 'Request aborted.';
  const parts = [];
  if (error.status) parts.push('HTTP ' + error.status);
  if (error.code) parts.push(error.code);
  parts.push(error.message || 'Request failed.');
  return parts.join(' · ');
}

export function isAuthError(error) {
  return !!error && (error.status === 401 || error.status === 403) && error.code !== 'chat_not_configured';
}

export function isUnavailable(error) {
  if (!error) return false;
  return error.status === 404 || error.status === 503 || error.code === 'chat_unavailable' || error.code === 'chat_not_configured';
}
