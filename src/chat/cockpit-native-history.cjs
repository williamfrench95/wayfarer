'use strict';
// Read-only catalog of provider-native Codex and Claude sessions for the Wayfarer
// sidebar. Native history belongs to the provider CLI, so this module only ever *reads* it
// through supported public seams and never opens a rollout, state database or JSONL file
// itself:
//
//   * Codex  - one disposable `codex app-server --stdio` child per uncached request speaks
//              `thread/list` (state-DB page over the interactive source kinds cli / vscode /
//              exec / appServer, or over every kind including subAgent* / unknown when the
//              caller opts in with `includeInternal`) plus `project/list` for native project
//              names, and
//              `thread/read` + `thread/turns/list` for one session's metadata and text.
//              No turn is ever started, so no model work happens here.
//   * Claude - `@anthropic-ai/claude-agent-sdk`'s read-only `listSessions()` and
//              `getSessionMessages()`.
//
// Nothing is imported, resumed, archived, renamed or deleted. The title is the provider's own
// `name` (Codex) or `customTitle`/`summary` (Claude); while a provider has no title yet the
// first user message `preview` is used and labelled `titleSource: "preview"`. Only user and
// assistant text crosses this seam: tool calls, tool results, reasoning, command output and
// system notices are dropped, and every returned string is length-bounded. Every read is
// cached, single-flight per key, deadline-bounded, and cancelled by killing exactly the child
// this module spawned.
//
// EVIDENCE (local, this checkout's installed providers):
//   * `codex app-server generate-json-schema` (codex-cli 0.153.4, experimental bundle enabled)
//     defines `thread/list` -> ThreadListResponse {data: Thread[], nextCursor}, with
//     `Thread.name` = "Optional user-facing thread title", `Thread.preview`, `Thread.cwd`,
//     `Thread.projectId`, `Thread.source` (SessionSource), `Thread.status`, `updatedAt`
//     (Unix seconds); `ThreadListParams.sourceKinds` is the provider's own source filter (when
//     omitted it defaults to interactive sources) and `ThreadListParams.archived` documents that
//     "if false or null, only non-archived threads are returned", so a catalog read states the
//     non-archived filter explicitly instead of inheriting it;
//     `thread/read {threadId, includeTurns:false}` -> {thread};
//     `thread/turns/list {threadId, limit, sortDirection, itemsView}` (experimental) ->
//     {data: Turn[], nextCursor, backwardsCursor} with `Turn.items: ThreadItem[]`. Descending
//     order answers with the newest turns first, so the turn page is reversed before its text is
//     read: the earlier flat `thread/items/list` page was not reliably ordered for a long session
//     and could surface the earliest turns instead of the newest ones;
//     `project/list` -> {data: Project[]}; and `thread/name/set` (deliberately NOT called).
//   * `@anthropic-ai/claude-agent-sdk@0.3.268` `sdk.d.ts` declares `listSessions()`,
//     `getSessionInfo()`, `getSessionMessages()` and `renameSession()` (deliberately NOT
//     called), with `SDKSessionInfo {sessionId, summary, customTitle, lastModified, cwd, ...}`.

const path = require('node:path');
const { spawn } = require('node:child_process');
const { readCatalog, catalogAvailable } = require('../workers/cockpit-native-catalog.cjs');
const { isObject } = require('../shared/validate.cjs');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const TITLE_LIMIT = 200;
const MESSAGE_LIMIT = 100;
const CONTENT_LIMIT = 4000;
const ITEM_PAGE = MESSAGE_LIMIT * 4;
// One turn can carry hundreds of items, so the turn page is deliberately small: it keeps the
// app-server payload inside the bounded read budget while still covering the newest history.
const TURN_PAGE = 5;
const MAX_CALLS = 4;
const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30000;
const DEFAULT_CACHE_TTL_MS = 15000;
const CACHE_MAX = 256;
// The shared deadline races the provider's own internal budget. The grace gives that internal
// timer the first chance to report its own code; the race is what bounds a provider that has none.
const DEADLINE_GRACE_MS = 100;
const STDOUT_CAP = 8 * 1024 * 1024;
const LINE_CAP = 4 * 1024 * 1024;

// The interactive source kinds the dashboard catalog asks for by default. The provider's own
// source field stays on the record for the UI to label; this module never guesses a kind from a
// title, preview or path.
const CODEX_PUBLIC_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer'];
// Internal rollouts: the app-server's own worker/approval kinds plus `unknown`, which is what it
// reports for rollouts it could not classify (in practice the internal rows the default view
// hides). They are a real, labelled part of native history and are never dropped in code - only
// the provider's own source-kind filter decides whether they are in a page.
const CODEX_INTERNAL_SOURCE_KINDS = ['subAgent', 'subAgentReview', 'subAgentCompact',
  'subAgentThreadSpawn', 'subAgentOther', 'unknown'];
// Every source kind the app-server distinguishes, kept as one full list so a kind added by the
// provider only has to be named in one place.
const CODEX_SOURCE_KINDS = [...CODEX_PUBLIC_SOURCE_KINDS, ...CODEX_INTERNAL_SOURCE_KINDS];

const CODEX_LIST_SOURCE = 'codex-app-server:thread/list';
const CODEX_READ_SOURCE = 'codex-app-server:thread/read+thread/turns/list';
const CLAUDE_LIST_SOURCE = 'claude-agent-sdk:listSessions';
const CLAUDE_READ_SOURCE = 'claude-agent-sdk:getSessionMessages';

const CLIENT_INFO = { name: 'wayfarer-native-history', version: '1.0.0' };
// The same config isolation the interactive adapter uses: no inherited MCP servers, hooks or
// nested agents. Read-only by construction because only read methods are ever sent.
const ISOLATION_ARGS = ['-c', 'mcp_servers={}', '-c', 'hooks={}', '-c', 'features.multi_agent=false'];

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/** Bound and trim a provider string; never returns more than `limit` characters. */
function boundText(value, limit) {
  const text = asText(value).trim();
  return text.length > limit ? text.slice(0, limit) : text;
}

/** True when `boundText` had to drop characters, so the read can say it was truncated. */
function clippedText(value, bound) {
  return asText(value).trim().length > bound.length;
}

function clampLimit(value) {
  const requested = Number(value);
  if (!Number.isInteger(requested) || requested < 1) return DEFAULT_LIMIT;
  return Math.min(requested, MAX_LIMIT);
}

function clampTimeout(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(requested, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

/**
 * `includeInternal` is an explicitly opt-in flag, never a truthy test: a query string carries
 * `"false"`, which is truthy in JavaScript, so only boolean `true` and the trimmed,
 * case-insensitive string `"true"` open the internal catalog. Numbers, `"1"`, `"yes"`, `null`
 * and a missing field all keep the default dashboard catalog.
 */
function normalizeIncludeInternal(value) {
  if (value === true) return true;
  if (typeof value === 'string' && value.trim().toLowerCase() === 'true') return true;
  return false;
}

/**
 * The list cache key. The internal flag partitions the cache, so a page asked for with internal
 * rollouts can never be served from the entry of a default page (or the other way round) while a
 * plain repeat of the same request still shares one provider read.
 */
function listCacheKey(provider, cursor, limit, includeInternal) {
  return `${provider}:list:${cursor || ''}:${limit}:${includeInternal ? 'internal' : 'public'}`;
}

function basenameOf(cwd) {
  const text = asText(cwd).replace(/[\\/]+$/, '');
  if (!text) return '';
  try { return path.basename(text); } catch { return ''; }
}

/**
 * The project a native session belongs to. A provider-native project id wins; otherwise the
 * grouping key is the session's own working directory and `source` says so explicitly, so the
 * UI never presents a derived directory label as a native project.
 */
function projectOf(input) {
  const value = isObject(input) ? input : {};
  const id = asText(value.projectId) || null;
  const cwd = asText(value.cwd) || null;
  const name = boundText(value.projectName, TITLE_LIMIT) || basenameOf(cwd)
    || (id ? 'Codex project' : 'Unknown project');
  return { id, name, path: cwd, source: id ? 'codex-project' : 'working-directory' };
}

/** `ThreadStatus` is a string tag or a `{type}` object; both shapes occur in the schema. */
function codexStatusOf(status) {
  const tag = typeof status === 'string' ? status
    : (isObject(status) && typeof status.type === 'string' ? status.type : '');
  if (tag === 'active') return 'active';
  if (tag === 'idle') return 'idle';
  if (tag === 'systemError') return 'error';
  if (tag === 'notLoaded') return 'not-loaded';
  return 'unknown';
}

/** The provider's own title, or its first-message preview labelled as such. */
function codexTitleOf(thread) {
  const record = isObject(thread) ? thread : {};
  const name = boundText(record.name, TITLE_LIMIT);
  if (name) return { title: name, titleSource: 'name' };
  const preview = boundText(record.preview, TITLE_LIMIT);
  if (preview) return { title: preview, titleSource: 'preview' };
  return { title: 'Untitled session', titleSource: 'none' };
}

function codexSessionOf(thread, projectNames) {
  const record = isObject(thread) ? thread : {};
  const id = asText(record.id);
  if (!id) return null;
  const projectId = asText(record.projectId) || null;
  const title = codexTitleOf(record);
  const seconds = Number.isFinite(record.updatedAt) ? record.updatedAt : null;
  return {
    id,
    provider: 'codex',
    title: title.title,
    titleSource: title.titleSource,
    project: projectOf({ projectId, projectName: projectNames.get(projectId), cwd: record.cwd }),
    updatedAt: seconds === null ? null : seconds * 1000,
    status: codexStatusOf(record.status),
  };
}

function claudeSessionOf(info) {
  const record = isObject(info) ? info : {};
  const id = asText(record.sessionId);
  if (!id) return null;
  const custom = boundText(record.customTitle, TITLE_LIMIT);
  const summary = boundText(record.summary, TITLE_LIMIT);
  const firstPrompt = boundText(record.firstPrompt, TITLE_LIMIT);
  const title = custom || summary || firstPrompt;
  const titleSource = custom ? 'custom' : (summary ? 'summary' : (firstPrompt ? 'first-prompt' : 'none'));
  return {
    id,
    provider: 'claude',
    title: title || 'Untitled session',
    titleSource,
    project: projectOf({ cwd: record.cwd }),
    updatedAt: Number.isFinite(record.lastModified) ? record.lastModified : null,
    // The Claude SDK's session metadata carries no runtime status; an honest "unknown" beats
    // inventing an idle/active claim the provider never made.
    status: 'unknown',
  };
}

/** User and assistant text only. Tool calls, tool output and reasoning never leave here. */
function codexMessagesOf(entries, clip) {
  const messages = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const item = isObject(entry) && isObject(entry.item) ? entry.item : entry;
    if (!isObject(item)) continue;
    if (item.type === 'userMessage') {
      const text = (Array.isArray(item.content) ? item.content : [])
        .filter(part => isObject(part) && part.type === 'text')
        .map(part => asText(part.text)).join('\n');
      const content = boundText(text, CONTENT_LIMIT);
      if (clip && clippedText(text, content)) clip.any = true;
      if (content) messages.push({ id: asText(item.id) || null, role: 'user', content });
    } else if (item.type === 'agentMessage') {
      const content = boundText(item.text, CONTENT_LIMIT);
      if (clip && clippedText(item.text, content)) clip.any = true;
      if (content) messages.push({ id: asText(item.id) || null, role: 'assistant', content });
    }
  }
  return messages;
}

function claudeTextOf(message) {
  if (typeof message === 'string') return message;
  if (!isObject(message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter(part => isObject(part) && part.type === 'text')
    .map(part => asText(part.text)).join('\n');
}

function claudeMessagesOf(list, clip) {
  const messages = [];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!isObject(entry)) continue;
    const role = entry.type === 'user' ? 'user' : (entry.type === 'assistant' ? 'assistant' : null);
    if (!role) continue; // system entries, compact boundaries and tool rows are dropped
    const text = claudeTextOf(entry.message);
    const content = boundText(text, CONTENT_LIMIT);
    if (clip && clippedText(text, content)) clip.any = true;
    if (!content) continue;
    messages.push({ id: asText(entry.uuid) || null, role, content });
  }
  return messages;
}

/** The exact argv of the disposable read-only app-server child. */
function buildCodexArgs() {
  return [...ISOLATION_ARGS, 'app-server', '--stdio'];
}

/**
 * One disposable app-server child: `initialize`, then the listed read-only calls, then
 * teardown. Never rejects and never resolves raw provider text: a provider fault is reported as
 * a coded outcome so the dashboard route cannot echo an absolute path or a rollout excerpt.
 */
function codexRead(options) {
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const executable = options.executable;
  const calls = Array.isArray(options.calls) ? options.calls.slice(0, MAX_CALLS) : [];
  const timeoutMs = clampTimeout(options.timeoutMs);
  return new Promise(resolve => {
    let child = null;
    let seq = 0;
    let buffer = '';
    let bytes = 0;
    let settled = false;
    let timer = null;
    const pending = new Map();

    function teardown() {
      if (!child) return;
      const proc = child;
      child = null;
      try { proc.stdin?.end(); } catch { /* already gone */ }
      // Exactly this child's tree, by pid. A fake spawner in a test owns no pid, so it is
      // skipped there and no second process is invented.
      if (process.platform === 'win32' && proc.pid && spawnFn === spawn) {
        try {
          const killer = spawnFn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          killer.on?.('error', () => {});
        } catch { /* the direct kill below still applies */ }
      }
      try { proc.kill?.('SIGTERM'); } catch { /* already gone */ }
    }

    function finish(outcome) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      teardown();
      resolve(outcome);
    }

    function write(message) {
      if (!child || !child.stdin || child.stdin.destroyed) return false;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch {
        return false;
      }
    }

    function request(method, params) {
      const id = ++seq;
      return new Promise((resolveCall, rejectCall) => {
        pending.set(String(id), { resolve: resolveCall, reject: rejectCall });
        if (!write({ id, method, params })) {
          pending.delete(String(id));
          rejectCall(new Error('native_transport'));
        }
      });
    }

    function handleLine(line) {
      let message = null;
      try { message = JSON.parse(line); } catch { return; }
      if (!isObject(message) || message.id === undefined || message.id === null) return;
      if (message.result === undefined && message.error === undefined) return;
      const entry = pending.get(String(message.id));
      if (!entry) return;
      pending.delete(String(message.id));
      // The server's raw wording is dropped on purpose: it can quote a rollout path.
      if (message.error) entry.reject(new Error('native_protocol'));
      else entry.resolve(message.result);
    }

    async function run() {
      // project/list is an experimental app-server method: without this capability the server
      // answers -32601 and every native project id degrades to a raw working directory.
      await request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } });
      write({ method: 'initialized' });
      const results = [];
      for (const call of calls) results.push(await request(call.method, call.params));
      return results;
    }

    try {
      child = spawnFn(executable, buildCodexArgs(), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        cwd: options.cwd, env: options.env });
      if (!child || !child.stdout || !child.stdin) throw new Error('native_spawn');
    } catch {
      finish({ ok: false, code: 'codex_unavailable', message: 'The Codex app-server could not be started for native history.' });
      return;
    }
    child.stdout.setEncoding?.('utf8');
    child.stderr?.on?.('data', () => {});
    child.on?.('error', () => finish({ ok: false, code: 'codex_unavailable', message: 'The Codex app-server could not be started for native history.' }));
    child.on?.('exit', () => finish({ ok: false, code: 'codex_exited', message: 'The Codex app-server ended before the read completed.' }));
    child.stdout.on('data', chunk => {
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > STDOUT_CAP) {
        finish({ ok: false, code: 'codex_unbounded', message: 'The Codex app-server returned more than the bounded read budget.' });
        return;
      }
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line && line.length <= LINE_CAP) handleLine(line);
        index = buffer.indexOf('\n');
      }
    });
    timer = setTimeout(() => finish({
      ok: false, code: 'codex_timeout', message: 'The Codex app-server did not answer the read within the time budget.',
    }), timeoutMs);
    run().then(results => finish({ ok: true, results }))
      .catch(() => finish({ ok: false, code: 'codex_read_failed', message: 'The Codex app-server refused the read.' }));
  });
}

function resolveExecutable(value) {
  if (typeof value === 'function') {
    try { return asText(value('codex')) || asText(value()); } catch { return ''; }
  }
  return asText(value) || null;
}

function createNativeHistory(options) {
  const opts = isObject(options) ? options : {};
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const timeoutMs = clampTimeout(opts.timeoutMs);
  const cacheTtlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const executables = isObject(opts.executables) ? opts.executables : {};
  const injectedSdk = typeof opts.sdk === 'function' ? opts.sdk : () => opts.sdk;
  const hasInjectedSdk = Object.hasOwn(opts, 'sdk');
  // Snapshot the trusted identity once; cached reads must never switch native homes.
  const cwd = asText(opts.cwd) || undefined;
  const env = isObject(opts.env) ? Object.freeze({ ...opts.env }) : undefined;
  const scope = cwd ? { dir: cwd } : {};
  const childCatalog = (operation, args) => readCatalog({
    spawnFn, cwd, env, timeoutMs, operation, args: { ...scope, ...args },
  });

  const cache = new Map();
  const inflight = new Map();

  const cached = key => {
    const hit = cache.get(key);
    if (!hit) return null;
    if (now() - hit.at > cacheTtlMs) { cache.delete(key); return null; }
    return hit.value;
  };
  const remember = (key, value) => {
    if (cache.size >= CACHE_MAX) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) cache.delete(oldest[0]);
    }
    cache.set(key, { at: now(), value });
    return value;
  };
  // Single-flight: concurrent UI polls for the same page share one child instead of spawning
  // one each. A rejected worker still clears its slot so the next poll retries. The slot is owned
  // by the pending work, never by a caller's deadline: a provider that never answers resolves the
  // caller with a coded timeout and keeps the slot, so the next poll reuses the same pending work
  // instead of spawning an overlapping retry.
  const single = (key, work, deadlineMs) => {
    const hit = cached(key);
    if (hit) return Promise.resolve(hit);
    let running = inflight.get(key);
    if (!running) {
      running = Promise.resolve().then(work)
        .then(value => remember(key, value))
        .finally(() => inflight.delete(key));
      inflight.set(key, running);
    }
    if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return running;
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({
        ok: false, code: 'native_timeout', message: 'The provider did not answer the read within the time budget.',
      }), deadlineMs + DEADLINE_GRACE_MS);
      const settle = value => { clearTimeout(timer); resolve(value); };
      // No abort is claimed: the provider call is left to finish or die on its own.
      running.then(settle, () => settle({
        ok: false, code: 'native_read_failed', message: 'The provider refused the read.',
      }));
    });
  };

  const codexExecutable = () => resolveExecutable(executables.codex);
  const claudeSdk = () => {
    if (!hasInjectedSdk) return null;
    try { return injectedSdk(); } catch { return null; }
  };

  function available(provider) {
    if (provider === 'codex') return !!codexExecutable();
    if (provider === 'claude') {
      if (!hasInjectedSdk) return catalogAvailable();
      const sdk = claudeSdk();
      return !!sdk && typeof sdk.listSessions === 'function';
    }
    return false;
  }

  async function listCodex(cursor, limit, includeInternal) {
    const executable = codexExecutable();
    if (!executable) {
      return { ok: false, code: 'codex_unavailable', message: 'The Codex CLI is not available for native history.' };
    }
    const outcome = await codexRead({
      spawnFn, executable, timeoutMs, cwd, env,
      calls: [
        {
          method: 'thread/list',
          params: {
            limit, cursor: cursor || null, sortKey: 'updated_at', sortDirection: 'desc',
            // The default catalog is the four interactive kinds, decided here by the provider's
            // own filter. `includeInternal` is the only thing that widens it, and nothing is
            // re-filtered after the page arrives.
            sourceKinds: includeInternal ? CODEX_SOURCE_KINDS : CODEX_PUBLIC_SOURCE_KINDS,
            // Stated explicitly: false and null both mean "non-archived only", so a provider
            // default change cannot silently start listing archived rollouts.
            archived: false,
            // State-DB only: a catalog poll never triggers the app-server's rollout
            // scan-and-repair pass over JSONL history.
            useStateDbOnly: true,
          },
        },
        { method: 'project/list', params: { limit: 100 } },
      ],
    });
    if (!outcome.ok) return outcome;
    const listed = isObject(outcome.results[0]) ? outcome.results[0] : {};
    const projectList = isObject(outcome.results[1]) ? outcome.results[1] : {};
    const names = new Map();
    for (const project of Array.isArray(projectList.data) ? projectList.data : []) {
      if (isObject(project)) names.set(asText(project.id), asText(project.name));
    }
    const sessions = (Array.isArray(listed.data) ? listed.data : [])
      .map(thread => codexSessionOf(thread, names)).filter(Boolean).slice(0, limit);
    const nextCursor = asText(listed.nextCursor) || null;
    return { ok: true, sessions, nextCursor };
  }

  async function readCodex(id) {
    const executable = codexExecutable();
    if (!executable) {
      return { ok: false, code: 'codex_unavailable', message: 'The Codex CLI is not available for native history.' };
    }
    const outcome = await codexRead({
      spawnFn, executable, timeoutMs, cwd, env,
      calls: [
        { method: 'thread/read', params: { threadId: id, includeTurns: false } },
        { method: 'thread/turns/list', params: { threadId: id, limit: TURN_PAGE, sortDirection: 'desc', itemsView: 'full' } },
        { method: 'project/list', params: { limit: 100 } },
      ],
    });
    if (!outcome.ok) return outcome;
    const read = isObject(outcome.results[0]) && isObject(outcome.results[0].thread)
      ? outcome.results[0].thread : null;
    if (!read) return { ok: false, code: 'native_not_found', message: 'Unknown native session.' };
    const projectList = isObject(outcome.results[2]) ? outcome.results[2] : {};
    const names = new Map();
    for (const project of Array.isArray(projectList.data) ? projectList.data : []) {
      if (isObject(project)) names.set(asText(project.id), asText(project.name));
    }
    const summary = codexSessionOf(read, names);
    if (!summary) return { ok: false, code: 'native_not_found', message: 'Unknown native session.' };
    const page = isObject(outcome.results[1]) ? outcome.results[1] : {};
    // Newest-first turn page -> chronological items. Order inside one turn is already
    // chronological, so only the turn list is reversed before its items are flattened.
    const entries = [];
    for (const turn of (Array.isArray(page.data) ? page.data : []).slice().reverse()) {
      if (!isObject(turn)) continue;
      for (const item of Array.isArray(turn.items) ? turn.items : []) entries.push(item);
    }
    const clip = { any: false };
    const collected = codexMessagesOf(entries, clip);
    // A page cursor means more items exist past the bound, so the read says it was truncated.
    const truncated = collected.length > MESSAGE_LIMIT || clip.any || !!asText(page.nextCursor);
    return { ok: true, session: { ...summary, messages: collected.slice(-MESSAGE_LIMIT) }, truncated };
  }

  async function listClaude(cursor, limit) {
    const sdk = claudeSdk();
    if (hasInjectedSdk && (!sdk || typeof sdk.listSessions !== 'function')) {
      return { ok: false, code: 'claude_unavailable', message: 'The Claude Agent SDK is not available for native history.' };
    }
    const offset = /^\d{1,6}$/.test(asText(cursor)) ? Number(cursor) : 0;
    let infos = [];
    try {
      if (hasInjectedSdk) {
        infos = await sdk.listSessions({ ...scope, ...(cwd ? { includeWorktrees: false } : {}), limit: limit + 1, offset });
      } else {
        const outcome = await childCatalog('list', { limit: limit + 1, offset });
        if (!outcome.ok) return outcome;
        infos = outcome.result;
      }
    } catch {
      return { ok: false, code: 'claude_read_failed', message: 'The Claude session catalog could not be read.' };
    }
    const list = Array.isArray(infos) ? infos : [];
    const sessions = list.slice(0, limit).map(claudeSessionOf).filter(Boolean);
    const nextCursor = list.length > limit ? String(offset + limit) : null;
    return { ok: true, sessions, nextCursor };
  }

  async function readClaude(id) {
    const sdk = claudeSdk();
    if (hasInjectedSdk && (!sdk || typeof sdk.listSessions !== 'function')) {
      return { ok: false, code: 'claude_unavailable', message: 'The Claude Agent SDK is not available for native history.' };
    }
    let info = null;
    let list = [];
    try {
      if (hasInjectedSdk) {
        info = typeof sdk.getSessionInfo === 'function' ? await sdk.getSessionInfo(id, scope) : null;
        list = typeof sdk.getSessionMessages === 'function'
          ? await sdk.getSessionMessages(id, { ...scope, limit: ITEM_PAGE, includeSystemMessages: false }) : [];
      } else {
        const outcome = await childCatalog('read', { id, limit: ITEM_PAGE });
        if (!outcome.ok) return outcome;
        info = outcome.result.info;
        list = outcome.result.list;
      }
    } catch {
      return { ok: false, code: 'claude_read_failed', message: 'The Claude session could not be read.' };
    }
    const summary = claudeSessionOf(info);
    if (!summary) return { ok: false, code: 'native_not_found', message: 'Unknown native session.' };
    const clip = { any: false };
    const collected = claudeMessagesOf(list, clip);
    // A full item page may have more behind it, exactly like a cursor on the Codex side.
    const fullPage = (Array.isArray(list) ? list : []).length >= ITEM_PAGE;
    const truncated = collected.length > MESSAGE_LIMIT || clip.any || fullPage;
    return { ok: true, session: { ...summary, messages: collected.slice(-MESSAGE_LIMIT) }, truncated };
  }

  /**
   * One bounded catalog page. Never throws: a provider fault becomes `available: false` plus a
   * coded `error`, so a dashboard poll cannot fail the chat route. `includeInternal` is opt-in
   * (default false) and only widens the Codex source-kind filter to the provider's own
   * worker/unknown kinds; the cursor, page bound and provider-native names are passed through
   * untouched either way.
   */
  async function list(provider, query) {
    const kind = asText(provider);
    const request = isObject(query) ? query : {};
    const limit = clampLimit(request.limit);
    const cursor = asText(request.cursor) || null;
    const includeInternal = normalizeIncludeInternal(request.includeInternal);
    if (kind !== 'codex' && kind !== 'claude') {
      return { provider: kind || null, source: null, available: false, sessions: [], nextCursor: null,
        error: { code: 'provider_invalid', message: 'provider must be codex or claude.' } };
    }
    const source = kind === 'codex' ? CODEX_LIST_SOURCE : CLAUDE_LIST_SOURCE;
    // Only the Codex catalog has an internal distinction to state, so only its page echoes the
    // flag; the Claude SDK exposes no such dimension here and its page shape stays as it was.
    const echoed = kind === 'codex' ? { includeInternal } : {};
    const outcome = await single(listCacheKey(kind, cursor, limit, includeInternal),
      () => (kind === 'codex' ? listCodex(cursor, limit, includeInternal) : listClaude(cursor, limit)), timeoutMs);
    if (!outcome.ok) {
      return { provider: kind, source, available: false, ...echoed, sessions: [], nextCursor: null,
        error: { code: outcome.code, message: outcome.message } };
    }
    return { provider: kind, source, available: true, ...echoed,
      sessions: outcome.sessions, nextCursor: outcome.nextCursor };
  }

  /** One bounded read-only session detail. Same failure contract as `list`. */
  async function read(provider, id) {
    const kind = asText(provider);
    const nativeId = asText(id);
    if (kind !== 'codex' && kind !== 'claude') {
      return { provider: kind || null, source: null, available: false, session: null,
        error: { code: 'provider_invalid', message: 'provider must be codex or claude.' } };
    }
    const source = kind === 'codex' ? CODEX_READ_SOURCE : CLAUDE_READ_SOURCE;
    const outcome = await single(`${kind}:read:${nativeId}`,
      () => (kind === 'codex' ? readCodex(nativeId) : readClaude(nativeId)), timeoutMs);
    if (!outcome.ok) {
      return { provider: kind, source, available: false, session: null,
        error: { code: outcome.code, message: outcome.message } };
    }
    return { provider: kind, source, available: true, session: outcome.session, truncated: outcome.truncated === true };
  }

  return {
    list,
    read,
    available,
    invalidate: () => { cache.clear(); inflight.clear(); },
  };
}

module.exports = {
  createNativeHistory,
  buildCodexArgs,
  codexSessionOf,
  claudeSessionOf,
  codexMessagesOf,
  claudeMessagesOf,
  codexStatusOf,
  projectOf,
  clampLimit,
  normalizeIncludeInternal,
  CODEX_PUBLIC_SOURCE_KINDS,
  CODEX_INTERNAL_SOURCE_KINDS,
  CODEX_SOURCE_KINDS,
  CODEX_LIST_SOURCE,
  CODEX_READ_SOURCE,
  CLAUDE_LIST_SOURCE,
  CLAUDE_READ_SOURCE,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MESSAGE_LIMIT,
  CONTENT_LIMIT,
  ITEM_PAGE,
  TURN_PAGE,
};
