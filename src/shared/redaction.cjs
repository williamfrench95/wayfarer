'use strict';

// The one place that knows what a credential looks like. Every filter here is best effort: it keeps
// common secrets out of previews and refuses well-known credential files, and is not a guarantee
// that a novel secret shape is caught.
const path = require('node:path');

const SECRET_PATTERNS = Object.freeze([
  // An Authorization header, with or without a scheme or quotes.
  [/(authorization\s*["']?\s*[:=]\s*)(?:["']?bearer\s+["']?[^\s,;"']+["']?|"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]'],
  [/\bbearer\s+["']?[A-Za-z0-9._~+/=-]+["']?/gi, 'Bearer [redacted]'],
  // key=value and key: value, JSON-style or environment-prefixed.
  [/((?:[A-Za-z0-9]+_)*(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token))["']?\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2[redacted]'],
  // Provider token prefixes, a JWT and a PEM private-key block.
  [/\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,})/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '[redacted]'],
  [/-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g, '[redacted]'],
]);

/** Replace every recognised credential shape in free text. */
function scrubSecrets(text) {
  return SECRET_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), String(text));
}

const CREDENTIAL_FILE_REFERENCE = /(?:^|[\s"'=(/\\])(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.env(?:\.[A-Za-z0-9._-]+)?|\.netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|credentials\.json|\.pem|\.p12|\.pfx|\.keystore|\.jks)(?:$|[\s"'=),;:/.\\])/i;
const CREDENTIAL_DIRECTORY_REFERENCE = /(?:^|[\s"'=(/\\])\.(?:ssh|aws|docker)[/\\]/i;

/**
 * True when text, such as a shell command, mentions a credential file or directory. The name alone
 * is harmless but the operation's output may not be, so callers omit the whole preview.
 */
function looksLikeCredentialReference(text) {
  return typeof text === 'string' && text.length > 0
    && (CREDENTIAL_FILE_REFERENCE.test(text) || CREDENTIAL_DIRECTORY_REFERENCE.test(text));
}

const CREDENTIAL_NAME = new RegExp('(^|\\.)(env|credentials?|keys?|secrets?|tokens?|passwords?|passwd|auth)'
  + '($|[._-])|^id_(rsa|ed25519|ecdsa|dsa)$', 'i');
const PRIVATE_KEY_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.ppk', '.der', '.crt']);
// Credential stores whose exact names the shape above does not cover.
const CREDENTIAL_BASENAMES = new Set([
  '.npmrc', '.netrc', '_netrc', '.git-credentials', '.pgpass', '.htpasswd',
  'kubeconfig', 'service-account.json', 'service_account.json',
]);

/** True for a file that must never be read for a worker: a credential name or a private-key extension. */
function isCredentialFile(basename) {
  const name = String(basename).toLowerCase();
  return CREDENTIAL_BASENAMES.has(name) || CREDENTIAL_NAME.test(name) || PRIVATE_KEY_EXTENSIONS.has(path.extname(name));
}

module.exports = { CREDENTIAL_BASENAMES, isCredentialFile, looksLikeCredentialReference, scrubSecrets };
