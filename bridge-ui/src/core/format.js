// Type guards and short display strings.

export function isObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

export function isNumber(value) { return typeof value === 'number' && Number.isFinite(value); }

export function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch (error) { return String(value); }
}

export function clock(value) {
  if (!isNumber(value)) return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleString();
}

export function age(value) {
  if (!isNumber(value)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - value) / 1000));
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.round(seconds / 60) + 'm';
  if (seconds < 86400) return Math.round(seconds / 3600) + 'h';
  return Math.round(seconds / 86400) + 'd';
}

export function shortId(value) {
  const raw = text(value);
  return raw.length > 12 ? raw.slice(0, 8) + '…' : raw;
}

export function titleOf(session) {
  if (!isObject(session)) return '';
  return text(session.title).trim() || 'Untitled conversation';
}

export function plural(count, word) { return count + ' ' + word + (count === 1 ? '' : 's'); }
