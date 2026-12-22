'use strict';

// Disposable, read-only Claude catalog worker. Only this locally pinned SDK is loaded;
// the parent never imports it under the host's native identity.
const path = require('node:path');
const { spawn } = require('node:child_process');
const SDK_ROOT = path.join(path.resolve(__dirname, '..', '..'), 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
const INPUT_CAP = 64 * 1024;
const OUTPUT_CAP = 8 * 1024 * 1024;

function sdkPath() {
  const expected = require('../../package.json').dependencies['@anthropic-ai/claude-agent-sdk'];
  if (require(path.join(SDK_ROOT, 'package.json')).version !== expected) throw new Error('sdk_version');
  return require.resolve(path.join(SDK_ROOT, 'sdk.mjs'));
}

function catalogAvailable() {
  try { sdkPath(); return true; } catch { return false; }
}

const failure = code => ({ ok: false, code,
  message: 'The Claude native catalog read could not be completed.' });

// This allowlist is deliberately narrower than the SDK. No caller-supplied SDK options,
// module paths, environment changes, session stores, write methods or model calls.
async function runOperation(request, sdk) {
  const args = request && request.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid_request');
  const scope = args.dir === undefined ? {} : { dir: args.dir };
  if (args.dir !== undefined && (typeof args.dir !== 'string' || !path.isAbsolute(args.dir))) {
    throw new Error('invalid_directory');
  }
  if (request.operation === 'list') {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 51 ||
        !Number.isInteger(args.offset) || args.offset < 0 || args.offset > 999999) throw new Error('invalid_page');
    return sdk.listSessions({ ...scope, ...(args.dir ? { includeWorktrees: false } : {}),
      limit: args.limit, offset: args.offset });
  }
  if (request.operation === 'read') {
    if (typeof args.id !== 'string' || !args.id || args.id.length > 1024 ||
        args.limit !== 400) throw new Error('invalid_read');
    const info = await sdk.getSessionInfo(args.id, scope);
    const list = await sdk.getSessionMessages(args.id, { ...scope, limit: args.limit, includeSystemMessages: false });
    return { info: info || null, list };
  }
  throw new Error('invalid_operation');
}

function readCatalog({ spawnFn = spawn, cwd, env, timeoutMs, operation, args }) {
  return new Promise(resolve => {
    let child;
    let timer;
    let settled = false;
    let bytes = 0;
    let output = '';
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin?.destroy?.(); } catch { /* already closed */ }
      try { child?.kill?.('SIGTERM'); } catch { /* already exited */ }
      resolve(outcome);
    };
    let input;
    try {
      input = JSON.stringify({ operation, args });
      if (Buffer.byteLength(input) > INPUT_CAP) return finish(failure('claude_unbounded'));
      child = spawnFn(process.execPath, [__filename], {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
      });
      if (!child?.stdin || !child?.stdout) throw new Error('spawn_failed');
    } catch { return finish(failure('claude_unavailable')); }
    // Never forward stderr, exceptions or malformed output: they may contain native paths,
    // provider configuration, or transcript fragments. stdout is a bounded JSON-only channel.
    child.stderr?.on('data', () => {});
    child.on('error', () => finish(failure('claude_unavailable')));
    child.stdin.on?.('error', () => finish(failure('claude_read_failed')));
    child.stdout.on('error', () => finish(failure('claude_read_failed')));
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > OUTPUT_CAP) return finish(failure('claude_unbounded'));
      output += chunk;
    });
    // close follows stdio drain; exit can precede the last JSON chunk.
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) return finish(failure('claude_read_failed'));
      try {
        const outcome = JSON.parse(output);
        if (outcome?.ok === false && ['claude_unavailable', 'claude_read_failed', 'claude_unbounded'].includes(outcome.code)) {
          return finish(failure(outcome.code));
        }
        const result = outcome?.result;
        const valid = operation === 'list' ? Array.isArray(result)
          : result && typeof result === 'object' && !Array.isArray(result) &&
            (result.info === null || (result.info && typeof result.info === 'object' && !Array.isArray(result.info))) && Array.isArray(result.list);
        if (outcome?.ok !== true || !valid) throw new Error('invalid_result');
        finish({ ok: true, result });
      } catch { finish(failure('claude_read_failed')); }
    });
    const budget = Number.isFinite(timeoutMs) ? Math.max(500, Math.min(timeoutMs, 30000)) : 8000;
    timer = setTimeout(() => finish(failure('claude_timeout')), budget);
    try { child.stdin.end(input); }
    catch { finish(failure('claude_read_failed')); }
  });
}

async function main() {
  let size = 0;
  const chunks = [];
  let outcome;
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > INPUT_CAP) throw new Error('invalid_input');
      chunks.push(chunk);
    }
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let sdk;
    try { sdk = require(sdkPath()); }
    catch { outcome = failure('claude_unavailable'); }
    if (sdk) outcome = { ok: true, result: await runOperation(request, sdk) };
  } catch { outcome = failure('claude_read_failed'); }
  let output;
  try {
    output = JSON.stringify(outcome);
    if (Buffer.byteLength(output) > OUTPUT_CAP) output = JSON.stringify(failure('claude_unbounded'));
  } catch { output = JSON.stringify(failure('claude_read_failed')); }
  process.stdout.write(output);
}

module.exports = { readCatalog, runOperation, catalogAvailable, INPUT_CAP, OUTPUT_CAP };
if (require.main === module) main().catch(() => { process.exitCode = 1; });
