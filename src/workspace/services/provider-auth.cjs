'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildChildEnvironment } = require('../../bridge/wayfarer-environment.cjs');
const { isObject } = require('../../shared/validate.cjs');
const { DEFAULTS, GITHUB_CREDENTIAL_HOST } = require('./constants.cjs');
const { ServiceError } = require('./errors.cjs');
const { clampInt } = require('./text.cjs');

// The repository root: `git credential fill` runs there unless the install
// context names its own root.
const DEFAULT_CWD = path.resolve(__dirname, '..', '..', '..');

// Parses the `key=value` lines `git credential fill` prints. Returns null when
// no password came back.
function parseCredentialOutput(stdout, host) {
  const field = name => {
    const match = stdout.match(new RegExp('^' + name + '=(.*)$', 'm'));
    return match ? match[1].trim() : null;
  };
  const password = field('password');
  if (!password) return null;
  return { username: field('username'), password, protocol: field('protocol') || 'https', host };
}

/*
 * `git credential fill` for the exact host github.com only, non-interactive and
 * bounded. The stdout is parsed in place; the password never leaves this
 * function except as the returned object's in-memory field.
 */
function defaultGitCredential(options = {}) {
  const host = options.host || GITHUB_CREDENTIAL_HOST;
  if (host !== GITHUB_CREDENTIAL_HOST) {
    return Promise.reject(new ServiceError('host_not_pinned', 'credential host is pinned to github.com'));
  }
  const timeoutMs = clampInt(options.timeoutMs, DEFAULTS.gitCredentialTimeoutMs, 250, DEFAULTS.gitCredentialTimeoutMs);
  // `spawn` is injectable so the focused tests can drive a fake child and prove
  // a failing lookup never echoes raw stderr or the child error.
  const spawnFn = typeof options.spawn === 'function' ? options.spawn : spawn;
  return new Promise((resolve, reject) => {
    const child = spawnFn('git', ['credential', 'fill'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      cwd: options.cwd || DEFAULT_CWD,
      env: Object.assign(buildChildEnvironment(null, options.env || process.env),
        { GCM_INTERACTIVE: 'Never' }),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      if (error) reject(error);
      else resolve(value);
    };
    timer = setTimeout(() => done(new ServiceError('credential_timeout', 'credential lookup timed out')), timeoutMs);
    // A public, fixed message: the raw child error or git stderr could carry a
    // filesystem path, a helper name or a partial secret, so neither is echoed.
    child.on('error', () => done(new ServiceError('credential_unavailable', 'the GitHub credential could not be read')));
    const signal = options.signal;
    if (signal) {
      if (signal.aborted) {
        done(new ServiceError('aborted', 'aborted'));
        return;
      }
      signal.addEventListener('abort', () => done(new ServiceError('aborted', 'aborted')), { once: true });
    }
    child.stdout.on('data', chunk => { if (stdout.length < 65536) stdout += chunk.toString(); });
    // stderr is drained so the pipe never blocks, and is never surfaced.
    child.stderr.on('data', chunk => { if (stderr.length < 2048) stderr += chunk.toString(); });
    child.on('close', code => {
      if (code !== 0) {
        done(new ServiceError('credential_failed', 'the GitHub credential lookup failed'));
        return;
      }
      const credential = parseCredentialOutput(stdout, host);
      if (!credential) done(new ServiceError('credential_missing', 'git credential fill returned no credential'));
      else done(null, credential);
    });
    child.stdin.on('error', () => { /* the close handler reports the real reason */ });
    child.stdin.end('protocol=https\nhost=' + GITHUB_CREDENTIAL_HOST + '\n\n');
  });
}

/*
 * Pure selection of the current user's token from a parsed Netlify CLI config.
 * The account map order is not meaningful, so the current user is named by the
 * top-level `userId`; several accounts without one is ambiguous rather than
 * "first account wins".
 */
function selectNetlifyToken(parsed) {
  const users = isObject(parsed) && isObject(parsed.users) ? Object.values(parsed.users) : [];
  if (users.length === 0) {
    throw new ServiceError('netlify_token_unavailable', 'the Netlify CLI config has no accounts');
  }
  const userId = isObject(parsed) && typeof parsed.userId === 'string' && parsed.userId !== '' ? parsed.userId : null;
  const candidates = userId
    ? [parsed.users[userId]]
    : (users.length === 1 ? users : null);
  if (!candidates) {
    throw new ServiceError('netlify_token_ambiguous', 'the Netlify CLI config has multiple accounts and no current user');
  }
  const token = candidates
    .map(user => (isObject(user) && isObject(user.auth) && typeof user.auth.token === 'string' ? user.auth.token : null))
    .find(Boolean);
  if (!token) throw new ServiceError('netlify_token_unavailable', 'the Netlify CLI config has no token for the current user');
  return token;
}

/*
 * The Netlify CLI config is the only Netlify token source. It is read for
 * netlify operations only; a github call never opens it.
 */
function defaultReadNetlifyToken(options = {}) {
  const file = options.configPath
    || path.join((options.env || process.env).APPDATA || '', 'netlify', 'Config', 'config.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new ServiceError('netlify_token_unavailable', 'the Netlify CLI config is missing or unreadable');
  }
  return selectNetlifyToken(parsed);
}

async function githubAuthorization({ gitCredential, installationContext, signal, budgetMs }) {
  const credential = await gitCredential({
    host: GITHUB_CREDENTIAL_HOST,
    cwd: installationContext?.installRoot || DEFAULT_CWD,
    env: buildChildEnvironment(installationContext),
    signal,
    timeoutMs: Math.min(DEFAULTS.gitCredentialTimeoutMs, budgetMs),
  });
  if (!credential || typeof credential.password !== 'string' || credential.password === '') {
    return { missing: { code: 'credential_missing', message: 'no GitHub credential was supplied' } };
  }
  return {
    headers: {
      Authorization: 'Bearer ' + credential.password,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  };
}

async function netlifyAuthorization({ readNetlifyToken, installationContext, netlifyConfigPath, signal }) {
  const token = await readNetlifyToken({
    signal,
    configPath: netlifyConfigPath,
    env: buildChildEnvironment(installationContext),
  });
  if (typeof token !== 'string' || token === '') {
    return { missing: { code: 'netlify_token_unavailable', message: 'no Netlify token was supplied' } };
  }
  return { headers: { Authorization: 'Bearer ' + token } };
}

/**
 * Looks up the token for `provider` and returns either the headers that carry
 * it (`{ headers }`) or `{ missing: { code, message } }` when the lookup
 * yielded nothing usable. Exactly one store is consulted: a github call never
 * opens the Netlify config and vice versa. The token appears only in the
 * returned headers, never in `missing`.
 */
function lookupAuthorization({ provider, gitCredential, readNetlifyToken, installationContext, netlifyConfigPath, signal, budgetMs }) {
  return provider === 'github'
    ? githubAuthorization({ gitCredential, installationContext, signal, budgetMs })
    : netlifyAuthorization({ readNetlifyToken, installationContext, netlifyConfigPath, signal });
}

module.exports = {
  defaultGitCredential,
  defaultReadNetlifyToken,
  selectNetlifyToken,
  lookupAuthorization,
};
