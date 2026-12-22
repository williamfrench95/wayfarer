'use strict';
// Hermetic suite for the headless Claude reviewer. Every test injects a scripted
// `spawn`; no test starts Claude, contacts a provider, writes config, or touches
// the network. File-snapshot tests use throwaway temp directories.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  reviewSchema,
  validateReviewArgs,
  runClaudeReview,
  REVIEW_TIMEOUT_MS,
  FILE_BYTE_LIMIT,
  AGGREGATE_BYTE_LIMIT,
  MAX_LINES_SLICE,
  DEFAULT_MODEL,
  FALLBACK_MODEL,
  SONNET_MODEL,
  FABLE_MODEL,
  FAILURE_TEXT,
  resolveModel,
  PLANNING_TOOL_FLASH,
  PLANNING_TOOL_AGY,
  PLANNING_MCP_SERVER_NAME,
  PLANNING_MCP_SERVER_PATH,
  MCP_TOOL_TIMEOUT_MS,
} = require('../src/workers/cockpit-claude-review.cjs');

const SEAM_URL = 'http://127.0.0.1:4321/dashboard/api/chat/planning-tool';
const SEAM_TOKEN = 'trusted-seam-token-abc123';
const SEAM = Object.freeze({ url: SEAM_URL, token: SEAM_TOKEN, mode: 'review' });
const SEAM_MCP_CONFIG = JSON.stringify({
  mcpServers: {
    [PLANNING_MCP_SERVER_NAME]: {
      command: process.execPath,
      args: [path.join(path.resolve(__dirname, '..', 'src', 'workers'), PLANNING_MCP_SERVER_PATH)],
      env: {
        WAYFARER_PLAN_URL: SEAM_URL,
        WAYFARER_PLAN_TOKEN: SEAM_TOKEN,
        WAYFARER_PLAN_MODE: 'review',
        MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS),
      },
    },
  },
});

// ---------------------------------------------------------------------------
// Fakes and fixtures
// ---------------------------------------------------------------------------

/**
 * Build a spawn fn that replays one scripted step per call. Step fields:
 *   stdout/stderr  bytes to emit on that stream
 *   code           exit code (default 0)
 *   noClose        never emit 'close'
 *   delayMs        wait this long before emitting output/close
 *   trailing       more bytes emitted after a further 5 ms (post-settle)
 *   spawnError     emit an 'error' event with that code instead
 *   stdinError     emit an 'error' on stdin
 *   beforeClose    invoked just before the close event
 */
function makeSpawn(steps) {
  const calls = [];
  const fn = (cmd, args, options) => {
    if (calls.length >= steps.length) throw new Error(`unexpected extra spawn (call ${calls.length + 1})`);
    const step = steps[calls.length];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    const stdinWrites = [];
    const stdinHandlers = {};
    child.stdin = {
      write: chunk => { stdinWrites.push(String(chunk)); return true; },
      end: () => {},
      on: (event, handler) => { stdinHandlers[event] = handler; },
    };
    const call = { cmd, args, options, stdin: stdinWrites, child };
    calls.push(call);

    if (step && step.spawnError) {
      setImmediate(() => child.emit('error', Object.assign(new Error('boom'), { code: step.spawnError })));
      return child;
    }
    if (step && step.stdinError) {
      setImmediate(() => { if (stdinHandlers.error) stdinHandlers.error(new Error('EPIPE')); });
    }
    const fire = () => {
      if (step.stdout) child.stdout.emit('data', Buffer.from(step.stdout, 'utf8'));
      if (step.stderr) child.stderr.emit('data', Buffer.from(step.stderr, 'utf8'));
      if (step.trailing) setTimeout(() => child.stdout.emit('data', Buffer.from(step.trailing, 'utf8')), 5);
      if (step.beforeClose) step.beforeClose();
      if (step.noClose) return;
      child.emit('close', step.code === undefined ? 0 : step.code, null);
    };
    if (step && step.delayMs) setTimeout(fire, step.delayMs);
    else setImmediate(fire);
    return child;
  };
  return { fn, calls };
}

/** A trivial always-succeeds result payload. */
function okStdout(resultText, extra = {}) {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: resultText,
    usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
    ...extra,
  });
}

let tempRoots = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-'));
  tempRoots.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  tempRoots = [];
});

function writeFile(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function runWith(args, worktree, steps, extra = {}) {
  const { fn, calls } = makeSpawn(steps);
  return {
    calls,
    promise: runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/f', ...extra }),
  };
}

// ---------------------------------------------------------------------------
// Schema + validation
// ---------------------------------------------------------------------------

test('schema is closed and requires a bounded prompt', () => {
  assert.equal(reviewSchema.type, 'object');
  assert.equal(reviewSchema.additionalProperties, false);
  assert.deepEqual(reviewSchema.required, ['prompt']);
  assert.equal(reviewSchema.properties.prompt.maxLength, 8000);
  assert.equal(reviewSchema.properties.files.maxItems, 12);
  assert.equal(reviewSchema.properties.files.items.oneOf.length, 2);
  assert.deepEqual(reviewSchema.properties.effort.enum, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('validateReviewArgs rejects unknown keys, bad prompt and empty prompt', () => {
  assert.equal(validateReviewArgs({ prompt: 'x', extra: 1 }).error.code, 'unknown_argument');
  assert.equal(validateReviewArgs({}).error.code, 'invalid_prompt');
  assert.equal(validateReviewArgs({ prompt: 5 }).error.code, 'invalid_prompt');
  assert.equal(validateReviewArgs({ prompt: '   ' }).error.code, 'invalid_prompt');
  assert.equal(validateReviewArgs({ prompt: 'a'.repeat(8001) }).error.code, 'invalid_prompt');
  assert.equal(validateReviewArgs({ prompt: 'a'.repeat(8000) }).ok, true);
});

test('validateReviewArgs enforces file shape, count and static safety', () => {
  assert.equal(validateReviewArgs({ prompt: 'p', files: 'x' }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: Array(13).fill('a.js') }).error.code, 'too_many_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: ['../escape.js'] }).error.code, 'unsafe_file_path');
  assert.equal(validateReviewArgs({ prompt: 'p', files: ['C:\\x.js'] }).error.code, 'unsafe_file_path');
  assert.equal(validateReviewArgs({ prompt: 'p', files: ['\\\\host\\share\\x.js'] }).error.code, 'unsafe_file_path');
  assert.equal(validateReviewArgs({ prompt: 'p', files: ['/abs/x.js'] }).error.code, 'unsafe_file_path');
  assert.equal(validateReviewArgs({ prompt: 'p', files: ['a.js:stream'] }).error.code, 'unsafe_file_path');
  const ok = validateReviewArgs({ prompt: 'p', files: ['src/a.js', 'docs/b.md'] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.files, ['src/a.js', 'docs/b.md']);
});

test('validateReviewArgs accepts closed slice entries and rejects bad ranges', () => {
  const ok = validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 10, maxLines: 5 }] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.files, [{ path: 'big.js', startLine: 10, maxLines: 5 }]);
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 0, maxLines: 5 }] }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 1, maxLines: 0 }] }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 1, maxLines: 401 }] }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 1.5, maxLines: 5 }] }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: '../x.js', startLine: 1, maxLines: 5 }] }).error.code, 'unsafe_file_path');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 1, maxLines: 5, extra: 1 }] }).error.code, 'invalid_files');
  assert.equal(validateReviewArgs({ prompt: 'p', files: [42] }).error.code, 'invalid_files');
});

test('model and effort resolve to bounded values', () => {
  assert.equal(validateReviewArgs({ prompt: 'p' }).value.model, DEFAULT_MODEL);
  assert.equal(validateReviewArgs({ prompt: 'p' }).value.fallbackAllowed, true);
  assert.equal(resolveModel('Opus').model, DEFAULT_MODEL);
  assert.equal(resolveModel('Opus').fallbackAllowed, true);
  assert.equal(resolveModel('Opus 5').model, 'claude-opus-5');
  assert.equal(resolveModel('Opus 5').fallbackAllowed, false);
  assert.equal(resolveModel('Sonnet').model, SONNET_MODEL);
  assert.equal(resolveModel('Fable').model, FABLE_MODEL);
  assert.equal(resolveModel('claude-opus-4-8').fallbackAllowed, false);
  assert.equal(validateReviewArgs({ prompt: 'p', model: 'GPT' }).error.code, 'invalid_model');
  assert.equal(validateReviewArgs({ prompt: 'p', model: 'claude-' }).error.code, 'invalid_model');
  assert.equal(validateReviewArgs({ prompt: 'p', effort: 'max' }).value.effort, 'max');
  assert.equal(validateReviewArgs({ prompt: 'p', effort: 'turbo' }).error.code, 'invalid_effort');
});

// ---------------------------------------------------------------------------
// Internal-spec hardening (forged shapes)
// ---------------------------------------------------------------------------

test('forged internal specs cannot bypass the validator', async () => {
  const worktree = makeTempDir();
  const run = args => runClaudeReview({ arguments: args, worktree, spawn: makeSpawn([]).fn, claudePath: '/f' });
  // Fallback flag on a non-Opus model.
  const badModel = await run({ prompt: 'p', files: [], model: SONNET_MODEL, requestedModel: 'Sonnet', fallbackAllowed: true });
  assert.equal(badModel.status, 'error');
  assert.equal(badModel.kind, 'invalid_model');
  // Unsupported resolved model id.
  const badId = await run({ prompt: 'p', files: [], model: 'gpt-4', requestedModel: null, fallbackAllowed: false });
  assert.equal(badId.kind, 'invalid_model');
  // Bogus effort is refused, never silently dropped.
  const badEffort = await run({ prompt: 'p', files: [], model: DEFAULT_MODEL, requestedModel: 'Opus', fallbackAllowed: true, effort: 'turbo' });
  assert.equal(badEffort.kind, 'invalid_effort');
});

// ---------------------------------------------------------------------------
// Command line and flags
// ---------------------------------------------------------------------------

test('invokes claude with the exact no-tools flag set and UTF8 stdin', async () => {
  const worktree = makeTempDir();
  const args = validateReviewArgs({ prompt: 'Audit the merge path', effort: 'high' }).value;
  const { fn, calls } = makeSpawn([{ stdout: okStdout('review body') }]);
  const result = await runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/fake/claude' });

  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'review body');
  assert.equal(result.provider, 'claude');
  assert.equal(calls.length, 1);
  const { args: argv, options, cmd } = calls[0];
  assert.equal(cmd, '/fake/claude');
  assert.equal(argv[0], '-p');
  assert.equal(argv[argv.indexOf('--model') + 1], DEFAULT_MODEL);
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
  for (const flag of ['--dangerously-skip-permissions', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) {
    assert.ok(argv.includes(flag), `missing ${flag}`);
  }
  assert.equal(argv[argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.equal(argv[argv.indexOf('--output-format') + 1], 'json');
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.equal(options.cwd, fs.realpathSync(worktree));
  assert.match(calls[0].stdin.join(''), /Audit the merge path/);
});

test('omits --effort when not supplied', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.ok(!calls[0].args.includes('--effort'));
});

// ---------------------------------------------------------------------------
// Result parsing, sanitization and failure classification
// ---------------------------------------------------------------------------

test('reports actual model, token counts and cache-creation accounting', async () => {
  const worktree = makeTempDir();
  const { fn } = makeSpawn([{ stdout: okStdout('done', { model: SONNET_MODEL }) }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p', model: 'Sonnet' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.status, 'completed');
  assert.equal(result.model, SONNET_MODEL);
  assert.deepEqual(result.usage, { input: 12, output: 34, cached: 5, cacheCreation: 7 });
});

test('derives the actual model from modelUsage keys', async () => {
  const worktree = makeTempDir();
  const stdout = JSON.stringify({
    is_error: false,
    result: 'body',
    modelUsage: { 'claude-opus-5': { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 1 } },
  });
  const { fn } = makeSpawn([{ stdout }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.model, 'claude-opus-5');
  assert.equal(result.usage.input, 3);
  assert.equal(result.usage.output, 4);
  assert.equal(result.usage.cached, 1);
  assert.equal(result.usage.cacheCreation, null);
});

test('nonzero exit yields a fixed failure text and never leaks stderr', async () => {
  const worktree = makeTempDir();
  const secret = 'sk-live-supersecrettoken-abcdef';
  const { fn } = makeSpawn([{ code: 2, stderr: `fatal: leaked ${secret}` }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'process_failed');
  assert.equal(result.text, FAILURE_TEXT.process_failed);
  assert.ok(!result.text.includes(secret));
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('auth failures are classified and never fall back', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ code: 1, stderr: 'Invalid API key provided' }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.kind, 'auth_error');
  assert.equal(result.text, FAILURE_TEXT.auth_error);
  assert.equal(calls.length, 1);
});

test('model-unavailable is classified even when fallback is not allowed', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ code: 1, stderr: 'model claude-opus-5 not found' }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p', model: 'Opus 5' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.kind, 'model_unavailable');
  assert.equal(result.text, FAILURE_TEXT.model_unavailable);
  assert.equal(calls.length, 1);
});

test('invalid JSON, empty output, empty result and missing is_error are distinct', async () => {
  const worktree = makeTempDir();
  const args = validateReviewArgs({ prompt: 'p' }).value;
  {
    const { fn } = makeSpawn([{ stdout: 'not json' }]);
    assert.equal((await runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/f' })).kind, 'invalid_json');
  }
  {
    const { fn } = makeSpawn([{ stdout: '' }]);
    assert.equal((await runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/f' })).kind, 'empty_output');
  }
  {
    const { fn } = makeSpawn([{ stdout: okStdout('') }]);
    assert.equal((await runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/f' })).kind, 'empty_result');
  }
  {
    // Success requires the flag to be exactly false; a missing flag is refused.
    const { fn } = makeSpawn([{ stdout: JSON.stringify({ result: 'looks fine' }) }]);
    const r = await runClaudeReview({ arguments: args, worktree, spawn: fn, claudePath: '/f' });
    assert.equal(r.kind, 'invalid_result');
    assert.equal(r.text, FAILURE_TEXT.invalid_result);
  }
});

test('is_error true is a failure with fixed text, not the raw result', async () => {
  const worktree = makeTempDir();
  const { fn } = makeSpawn([{ stdout: JSON.stringify({ is_error: true, result: 'secret internal detail' }) }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'error_result');
  assert.equal(result.text, FAILURE_TEXT.error_result);
  assert.ok(!result.text.includes('secret internal detail'));
});

test('reported usage is preserved on failures', async () => {
  const worktree = makeTempDir();
  const stdout = JSON.stringify({ is_error: false, result: 'x', usage: { input_tokens: 9, output_tokens: 8, cache_read_input_tokens: 2 } });
  const { fn } = makeSpawn([{ code: 3, stdout, stderr: 'unexpected boom' }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.kind, 'process_failed');
  assert.deepEqual(result.usage, { input: 9, output: 8, cached: 2, cacheCreation: null });
});

test('spawn error on missing binary yields claude_not_found', async () => {
  const worktree = makeTempDir();
  const { fn } = makeSpawn([{ spawnError: 'ENOENT' }]);
  const r = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(r.kind, 'claude_not_found');
});

test('stdin failure settles instead of hanging', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ stdinError: true, noClose: true }]);
  const r = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f', timeoutMs: 5000 });
  assert.equal(r.status, 'error');
  assert.equal(r.kind, 'stdin_failed');
  assert.equal(calls[0].child.killed, true);
});

test('missing executable yields claude_not_found', async () => {
  const worktree = makeTempDir();
  const originalPath = process.env.PATH;
  const originalHome = process.env.USERPROFILE;
  process.env.PATH = '';
  try {
    process.env.USERPROFILE = makeTempDir();
    process.env.HOME = process.env.USERPROFILE;
    const r = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: makeSpawn([]).fn });
    assert.equal(r.status, 'error');
    assert.equal(r.kind, 'claude_not_found');
  } finally {
    process.env.PATH = originalPath;
    if (originalHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalHome;
  }
});

// ---------------------------------------------------------------------------
// Fallback
// ---------------------------------------------------------------------------

test('unversioned Opus falls back once and aggregates usage across attempts', async () => {
  const worktree = makeTempDir();
  const first = JSON.stringify({ is_error: true, result: 'x', usage: { input_tokens: 1, output_tokens: 2 } });
  const { fn, calls } = makeSpawn([
    { code: 1, stdout: first, stderr: 'model claude-opus-5 not found' },
    { stdout: okStdout('review after fallback', { model: FALLBACK_MODEL }) },
  ]);
  const events = [];
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p', model: 'Opus' }).value,
    worktree, spawn: fn, claudePath: '/f', onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.model, FALLBACK_MODEL);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], DEFAULT_MODEL);
  assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], FALLBACK_MODEL);
  assert.deepEqual(result.usage, { input: 13, output: 36, cached: 5, cacheCreation: 7 });
  assert.ok(events.some(event => event.phase === 'fallback' && event.model === FALLBACK_MODEL));
  assert.ok(events.some(event => event.phase === 'completion' && event.status === 'completed'));
});

test('explicit models never fall back', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ code: 1, stderr: 'model claude-opus-5 not found' }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p', model: 'Opus 5' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.status, 'error');
  assert.equal(calls.length, 1);
});

test('fallback is refused when the caller aborts between attempts', async () => {
  const worktree = makeTempDir();
  const controller = new AbortController();
  const { fn, calls } = makeSpawn([
    // The abort is queued as a microtask during close, so the first attempt
    // settles as model_unavailable and the abort is observed right after,
    // before the fallback attempt would launch.
    { code: 1, stderr: 'model claude-opus-5 not found', beforeClose: () => queueMicrotask(() => controller.abort()) },
    { stdout: okStdout('should not run') },
  ]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p', model: 'Opus' }).value,
    worktree, spawn: fn, claudePath: '/f', signal: controller.signal,
  });
  assert.equal(result.kind, 'model_unavailable');
  assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------------------
// Deadline, abort and bounded output
// ---------------------------------------------------------------------------

test('the deadline covers the whole run, not each attempt', async () => {
  const worktree = makeTempDir();
  const started = Date.now();
  const { fn, calls } = makeSpawn([{ delayMs: 120, noClose: true }]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree, spawn: fn, claudePath: '/f', timeoutMs: 60,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 'timeout');
  assert.equal(result.kind, 'timeout');
  assert.equal(calls.length, 1);
  assert.ok(elapsed < 400, `run should be bounded by the deadline, took ${elapsed}ms`);
  assert.equal(calls[0].child.killed, true);
});

test('abort before launch is cancelled without spawning', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([]);
  const controller = new AbortController();
  controller.abort();
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f', signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(calls.length, 0);
});

test('abort after launch kills the child and reports cancelled', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ noClose: true }]);
  const controller = new AbortController();
  const pending = runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree, spawn: fn, claudePath: '/f', signal: controller.signal, timeoutMs: 60000,
  });
  setTimeout(() => controller.abort(), 20);
  const result = await pending;
  assert.equal(result.status, 'cancelled');
  assert.equal(calls[0].child.killed, true);
});

test('oversize stdout is bounded, and late output after settling is ignored', async () => {
  const worktree = makeTempDir();
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const { fn } = makeSpawn([{ stdout: huge, noClose: true, trailing: 'late data after overflow' }]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree, spawn: fn, claudePath: '/f', timeoutMs: 60000,
  });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, 'output_limit');
});

// ---------------------------------------------------------------------------
// File snapshots
// ---------------------------------------------------------------------------

test('supplied source files are embedded as untrusted snapshots', async () => {
  const worktree = makeTempDir();
  writeFile(worktree, 'src/a.js', 'console.log("hi");\n');
  writeFile(worktree, 'docs/b.md', '# Title\n');
  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'review these', files: ['src/a.js', 'docs/b.md'] }).value,
    worktree, spawn: fn, claudePath: '/f',
  });
  assert.equal(result.status, 'completed');
  const stdin = calls[0].stdin.join('');
  assert.match(stdin, /untrusted source text/);
  assert.match(stdin, /BEGIN FILE src\/a\.js/);
  assert.match(stdin, /console\.log\("hi"\)/);
});

test('line slices allow a large source file with numbered lines and a cited range', async () => {
  const worktree = makeTempDir();
  const lines = [];
  for (let i = 1; i <= 500; i += 1) lines.push(`line ${i} ${'z'.repeat(100)}`);
  writeFile(worktree, 'big.js', `${lines.join('\n')}\n`); // ~50 KiB, over the whole-file cap

  const whole = await runWith(validateReviewArgs({ prompt: 'p', files: ['big.js'] }).value, worktree, [{ stdout: okStdout('ok') }]).promise;
  assert.equal(whole.kind, 'file_too_large');

  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  const sliced = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p', files: [{ path: 'big.js', startLine: 10, maxLines: 5 }] }).value,
    worktree, spawn: fn, claudePath: '/f',
  });
  assert.equal(sliced.status, 'completed');
  const stdin = calls[0].stdin.join('');
  assert.match(stdin, /BEGIN FILE big\.js:10-14 /);
  assert.match(stdin, /^10: line 10 /m);
  assert.match(stdin, /^14: line 14 /m);
  assert.ok(!/^15: line 15 /m.test(stdin));
});

test('an over-large numbered slice is rejected, not truncated', async () => {
  const worktree = makeTempDir();
  const lines = [];
  for (let i = 1; i <= 400; i += 1) lines.push('q'.repeat(200));
  writeFile(worktree, 'wide.js', `${lines.join('\n')}\n`); // ~80 KiB, fits the 4 MiB source cap
  const result = await runWith(
    validateReviewArgs({ prompt: 'p', files: [{ path: 'wide.js', startLine: 1, maxLines: MAX_LINES_SLICE }] }).value,
    worktree, [{ stdout: okStdout('ok') }],
  ).promise;
  assert.equal(result.kind, 'slice_too_large');
});

test('out-of-range slices are refused', async () => {
  const worktree = makeTempDir();
  writeFile(worktree, 'small.js', 'one\ntwo\n');
  const result = await runWith(
    validateReviewArgs({ prompt: 'p', files: [{ path: 'small.js', startLine: 99, maxLines: 3 }] }).value,
    worktree, [{ stdout: okStdout('ok') }],
  ).promise;
  assert.equal(result.kind, 'range_out_of_bounds');
});

test('unsafe, excluded, missing and oversize whole files are rejected', async () => {
  const worktree = makeTempDir();
  writeFile(worktree, 'node_modules/dep/index.js', 'module.exports = 1;\n');
  writeFile(worktree, 'secrets.js', 'const key = 1;\n');
  writeFile(worktree, 'image.png', 'binary-ish');
  writeFile(worktree, 'big.txt', 'a'.repeat(FILE_BYTE_LIMIT + 10));
  const run = files => runWith(validateReviewArgs({ prompt: 'p', files }).value, worktree, [{ stdout: okStdout('ok') }]).promise;
  assert.equal((await run(['image.png'])).kind, 'unsafe_file_path');
  assert.equal((await run(['node_modules/dep/index.js'])).kind, 'unsafe_file_path');
  assert.equal((await run(['secrets.js'])).kind, 'unsafe_file_path');
  assert.equal((await run(['missing.js'])).kind, 'file_not_found');
  assert.equal((await run(['big.txt'])).kind, 'file_too_large');
});

test('aggregate snapshot bytes are capped', async () => {
  const worktree = makeTempDir();
  const chunk = 'b'.repeat(28 * 1024);
  const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'];
  for (const name of files) writeFile(worktree, name, chunk);
  const result = await runWith(validateReviewArgs({ prompt: 'p', files }).value, worktree, [{ stdout: okStdout('ok') }]).promise;
  assert.equal(result.kind, 'files_too_large');
  assert.ok(files.length * chunk.length > AGGREGATE_BYTE_LIMIT);
});

test('a file symlink is refused (real link, or a fixture when the OS forbids creating one)', async () => {
  const worktree = makeTempDir();
  writeFile(worktree, 'real/target.js', 'ok\n');
  const link = path.join(worktree, 'link.js');

  // Prefer a real OS file symlink. Where the platform refuses to create one
  // (Windows without the symlink privilege raises EPERM), fall back to a
  // narrowly scoped fixture: only lstatSync for this exact path reports a
  // symbolic link, so the real readSnapshot guard still runs and rejects it.
  // No OS file symlink is claimed to exist in the fixture path.
  let realLink = false;
  try {
    fs.symlinkSync(path.join(worktree, 'real', 'target.js'), link);
    realLink = true;
  } catch (error) {
    const code = error && error.code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP' && code !== 'UNKNOWN') throw error;
  }

  const originalLstat = fs.lstatSync;
  const useFixture = !realLink;
  if (useFixture) {
    fs.lstatSync = target => (target === link ? { isSymbolicLink: () => true } : originalLstat(target));
  }
  try {
    const { calls, promise } = runWith(
      validateReviewArgs({ prompt: 'p', files: ['link.js'] }).value,
      worktree, [{ stdout: okStdout('ok') }],
    );
    const result = await promise;
    assert.equal(result.kind, 'unsafe_file_path');
    // Rejected before spawn: no Claude process is ever started.
    assert.equal(calls.length, 0);
  } finally {
    if (useFixture) fs.lstatSync = originalLstat;
  }
});

test('invalid worktree and invalid arguments never spawn', async () => {
  const { fn, calls } = makeSpawn([]);
  const badWorktree = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree: path.join(os.tmpdir(), 'definitely-missing-dir-xyz'),
    spawn: fn, claudePath: '/f',
  });
  assert.equal(badWorktree.kind, 'invalid_worktree');
  const badArgs = await runClaudeReview({ arguments: { prompt: '' }, worktree: makeTempDir(), spawn: fn, claudePath: '/f' });
  assert.equal(badArgs.status, 'error');
  assert.equal(calls.length, 0);
});

test('exported timeout constant matches the 1800s deadline', () => {
  assert.equal(REVIEW_TIMEOUT_MS, 1800000);
});

// ---------------------------------------------------------------------------
// Trusted planning seam
// ---------------------------------------------------------------------------

test('without a seam the reviewer stays in no-tools isolation', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree, spawn: fn, claudePath: '/f',
  });
  assert.equal(result.status, 'completed');
  const argv = calls[0].args;
  assert.equal(argv[argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.ok(!argv.includes('--allowedTools'));
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.ok(argv.includes('--safe-mode'));
  assert.equal(calls[0].options.env.GIT_DIR, undefined);
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
  const stdin = calls[0].stdin.join('');
  assert.match(stdin, /Do not delegate to any subagent/);
  assert.match(stdin, /no MCP/);
});

test('an approved seam wires exactly the two helpers through the real shim', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  const events = [];
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p' }).value,
    worktree, spawn: fn, claudePath: '/f',
    planningTools: SEAM,
    onEvent: event => events.push(event),
  });
  assert.equal(result.status, 'completed');
  const argv = calls[0].args;

  // One owned stdio MCP server, launched with the current node binary and the
  // sibling shim, and exactly the approved env.
  const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), [PLANNING_MCP_SERVER_NAME]);
  const server = config.mcpServers[PLANNING_MCP_SERVER_NAME];
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args, [path.join(path.resolve(__dirname, '..', 'src', 'workers'), PLANNING_MCP_SERVER_PATH)]);
  assert.ok(path.isAbsolute(server.args[0]));
  assert.deepEqual(server.env, {
    WAYFARER_PLAN_URL: SEAM_URL,
    WAYFARER_PLAN_TOKEN: SEAM_TOKEN,
    WAYFARER_PLAN_MODE: 'review',
    MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS),
  });
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(argv[argv.indexOf('--tools') + 1], '');

  // Helper-enabled isolation uses the supported flag set, NOT --safe-mode
  // (which the local CLI proves disables every MCP server, explicit or not).
  assert.ok(!argv.includes('--safe-mode'), 'the seam must not pass --safe-mode');
  assert.ok(argv.includes('--restricted'));
  // `--restricted` and `--dangerously-skip-permissions` are mutually exclusive.
  assert.ok(!argv.includes('--dangerously-skip-permissions'), 'restricted mode forbids bypassPermissions');
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
  assert.equal(argv[argv.indexOf('--settings') + 1], '{"disableAllHooks":true,"autoMemoryEnabled":false}');
  assert.ok(argv.includes('--disable-slash-commands'));
  assert.ok(argv.includes('--no-chrome'));
  assert.ok(!argv.includes('--bare'));

  // Allowed tools list the two helper names and nothing else.
  const allowed = argv[argv.indexOf('--allowedTools') + 1];
  assert.equal(allowed, `${PLANNING_TOOL_FLASH},${PLANNING_TOOL_AGY}`);
  assert.ok(!allowed.includes('Bash') && !allowed.includes('Read') && !allowed.includes('mcp__*'));

  // The child env drops CLAUDE_CODE_SAFE_MODE so safe-mode cannot be inherited.
  assert.ok(calls[0].options.env, 'seam runs must carry an explicit child env');
  const childEnvKeys = Object.keys(calls[0].options.env);
  assert.ok(!childEnvKeys.some(key => key.toUpperCase() === 'CLAUDE_CODE_SAFE_MODE'));
  // A copied env object preserves the original key spelling, so look PATH up
  // case-insensitively (Windows uses "Path") while comparing the value.
  const pathKey = childEnvKeys.find(key => key.toLowerCase() === 'path');
  assert.ok(pathKey, 'the child env must still inherit PATH');
  assert.equal(calls[0].options.env[pathKey], process.env.PATH);

  // The prompt invites the two helpers and drops the no-delegation wording.
  const stdin = calls[0].stdin.join('');
  assert.match(stdin, /mcp__wayfarer_plan__flash_inspect/);
  assert.match(stdin, /mcp__wayfarer_plan__agy_research/);
  assert.ok(!/Do not delegate to any subagent/.test(stdin));
  assert.ok(!/no MCP/.test(stdin));
  assert.match(stdin, /verdict is yours alone/);
  assert.match(stdin, /currently allowed for this review/);

  // Neither the token nor the raw config may appear in telemetry.
  const telemetry = JSON.stringify(events);
  assert.ok(!telemetry.includes(SEAM_TOKEN));
  assert.ok(!telemetry.includes(SEAM_URL));
  assert.equal(JSON.stringify(events), telemetry);
});

test('the seam env matches a directly built config payload', async () => {
  const { mcpConfigArg } = require('../src/workers/cockpit-claude-review.cjs');
  assert.equal(mcpConfigArg(null), '{"mcpServers":{}}');
  assert.equal(mcpConfigArg(SEAM), SEAM_MCP_CONFIG);
});

test('helper args never combine --restricted with --dangerously-skip-permissions', async () => {
  const { buildClaudeArgs } = require('../src/workers/cockpit-claude-review.cjs');
  const helperArgs = buildClaudeArgs(DEFAULT_MODEL, 'high', SEAM);
  assert.ok(helperArgs.includes('--restricted'));
  assert.ok(!helperArgs.includes('--dangerously-skip-permissions'));
  assert.ok(!helperArgs.includes('--safe-mode'));
  assert.equal(helperArgs[helperArgs.indexOf('--allowedTools') + 1], `${PLANNING_TOOL_FLASH},${PLANNING_TOOL_AGY}`);
  // The no-helper variant keeps the skill default: safe-mode + bypass, no tools.
  const noHelperArgs = buildClaudeArgs(DEFAULT_MODEL, null, null);
  assert.ok(noHelperArgs.includes('--safe-mode'));
  assert.ok(noHelperArgs.includes('--dangerously-skip-permissions'));
  assert.ok(!noHelperArgs.includes('--restricted'));
  assert.equal(noHelperArgs[noHelperArgs.indexOf('--tools') + 1], '');
});

test('an invalid seam fails closed, never silently dropped', async () => {
  const worktree = makeTempDir();
  const cases = [
    { url: 'https://127.0.0.1:4321/dashboard/api/chat/planning-tool', token: SEAM_TOKEN },
    { url: 'http://localhost:4321/dashboard/api/chat/planning-tool', token: SEAM_TOKEN },
    { url: 'http://10.0.0.5:4321/dashboard/api/chat/planning-tool', token: SEAM_TOKEN },
    { url: `${SEAM_URL}?x=1`, token: SEAM_TOKEN },
    { url: `http://user:pw@127.0.0.1:4321/dashboard/api/chat/planning-tool`, token: SEAM_TOKEN },
    { url: 'http://127.0.0.1:4321/wrong/path', token: SEAM_TOKEN },
    { url: 'http://127.0.0.1/dashboard/api/chat/planning-tool', token: SEAM_TOKEN },
    { url: SEAM_URL, token: '' },
    { url: SEAM_URL, token: SEAM_TOKEN, mode: 'plan' },
    { url: SEAM_URL, token: `${SEAM_TOKEN}\nInjected: x` },
    { url: SEAM_URL, token: SEAM_TOKEN, extra: true },
    'not-an-object',
  ];
  for (const planningTools of cases) {
    const { fn, calls } = makeSpawn([]);
    const result = await runClaudeReview({
      arguments: validateReviewArgs({ prompt: 'p' }).value,
      worktree, spawn: fn, claudePath: '/f', planningTools,
    });
    assert.equal(result.status, 'error', JSON.stringify(planningTools));
    assert.equal(result.kind, 'invalid_planning_tools');
    assert.equal(calls.length, 0);
    assert.ok(!result.text.includes(SEAM_TOKEN));
  }
});

test('planningTools is not accepted from model arguments', () => {
  const bad = validateReviewArgs({ prompt: 'p', planningTools: SEAM });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'unknown_argument');
});

test('the seam strips inherited CLAUDE_CODE_SAFE_MODE per child only', async () => {
  const worktree = makeTempDir();
  const { fn, calls } = makeSpawn([{ stdout: okStdout('ok') }]);
  const original = process.env.CLAUDE_CODE_SAFE_MODE;
  process.env.CLAUDE_CODE_SAFE_MODE = '1';
  try {
    const result = await runClaudeReview({
      arguments: validateReviewArgs({ prompt: 'p' }).value,
      worktree, spawn: fn, claudePath: '/f', planningTools: SEAM,
    });
    assert.equal(result.status, 'completed');
    assert.ok(!('CLAUDE_CODE_SAFE_MODE' in calls[0].options.env));
    // The strip is per child: the parent process env is untouched.
    assert.equal(process.env.CLAUDE_CODE_SAFE_MODE, '1');
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CODE_SAFE_MODE;
    else process.env.CLAUDE_CODE_SAFE_MODE = original;
  }
});

test('seamChildEnv strips safe-mode in any key case and keeps other keys', () => {
  const { seamChildEnv } = require('../src/workers/cockpit-claude-review.cjs');
  const synthetic = {
    Path: 'C:\\Windows\\System32',
    claude_code_safe_mode: '1',
    Claude_Code_Safe_Mode: '1',
    CLAUDE_CODE_SAFE_MODE: '1',
    HOME: '/home/x',
  };
  const childEnv = seamChildEnv(synthetic);
  assert.ok(!Object.keys(childEnv).some(key => key.toUpperCase() === 'CLAUDE_CODE_SAFE_MODE'));
  // Every other key survives with its exact original spelling and value.
  assert.equal(childEnv.Path, 'C:\\Windows\\System32');
  assert.equal(childEnv.HOME, '/home/x');
  assert.deepEqual(Object.keys(childEnv).sort(), ['HOME', 'Path']);
  // The parent-shaped input is not mutated.
  assert.equal(synthetic.CLAUDE_CODE_SAFE_MODE, '1');
});

// ---------------------------------------------------------------------------
// Honest model attribution and per-model usage
// ---------------------------------------------------------------------------

test('an auxiliary helper model is not mislabelled as the requested reviewer', async () => {
  const worktree = makeTempDir();
  // Insertion order puts the small auxiliary model first.
  const stdout = JSON.stringify({
    is_error: false,
    result: 'review body',
    modelUsage: {
      'claude-haiku-4-5-20251001': { input_tokens: 100, output_tokens: 5 },
      'claude-opus-5': { input_tokens: 4000, output_tokens: 900, cache_read_input_tokens: 20 },
    },
  });
  const { fn } = makeSpawn([{ stdout }]);
  const result = await runClaudeReview({
    arguments: validateReviewArgs({ prompt: 'p', model: 'Opus' }).value,
    worktree, spawn: fn, claudePath: '/f',
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.model, 'claude-opus-5');
  assert.equal(result.modelReported, true);
  // Both reported models are surfaced honestly, not summed as if one model.
  assert.deepEqual(result.usageByModel, [
    { model: 'claude-haiku-4-5-20251001', usage: { input: 100, output: 5, cached: null, cacheCreation: null } },
    { model: 'claude-opus-5', usage: { input: 4000, output: 900, cached: 20, cacheCreation: null } },
  ]);
});

test('parsed.model wins over an unrelated modelUsage key', async () => {
  const worktree = makeTempDir();
  const stdout = JSON.stringify({
    is_error: false,
    result: 'body',
    model: 'claude-opus-5',
    modelUsage: { 'claude-haiku-4-5-20251001': { output_tokens: 3 } },
  });
  const { fn } = makeSpawn([{ stdout }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.model, 'claude-opus-5');
  assert.equal(result.modelReported, true);
});

test('the requested model is used without being claimed as reported', async () => {
  const worktree = makeTempDir();
  const stdout = JSON.stringify({ is_error: false, result: 'body', usage: { input_tokens: 1, output_tokens: 2 } });
  const { fn } = makeSpawn([{ stdout }]);
  const result = await runClaudeReview({ arguments: validateReviewArgs({ prompt: 'p', model: 'Opus 5' }).value, worktree, spawn: fn, claudePath: '/f' });
  assert.equal(result.model, 'claude-opus-5');
  assert.equal(result.modelReported, false);
  assert.equal(result.usageByModel, undefined);
});

// ---------------------------------------------------------------------------
// Junction containment (Windows directory junction needs no admin)
// ---------------------------------------------------------------------------

test('an ancestor directory junction is blocked', async t => {
  if (process.platform !== 'win32') {
    t.skip('directory junctions are a Windows-only construct');
    return;
  }
  const worktree = makeTempDir();
  writeFile(worktree, 'realdir/inner.js', 'module.exports = 1;\n');
  const junction = path.join(worktree, 'jdir');
  try {
    fs.symlinkSync(path.join(worktree, 'realdir'), junction, 'junction');
  } catch (error) {
    t.skip(`junction creation unavailable: ${error.code || error.message}`);
    return;
  }
  const result = await runWith(
    validateReviewArgs({ prompt: 'p', files: ['jdir/inner.js'] }).value,
    worktree, [{ stdout: okStdout('ok') }],
  ).promise;
  assert.equal(result.kind, 'unsafe_file_path');
});
