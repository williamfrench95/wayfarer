'use strict';
// Cockpit plan workers: the read-only inspection engine behind the parent-owned MCP planning
// delegation. `runFlashInspection` runs DeepSeek Flash against one selected worktree and lets it
// investigate that checkout through four read-only tools -- a literal `search_code`, a bounded
// `read_file`, and `worktree_inspect` (Git/worktree metadata, delegated to the sibling
// cockpit-worktree-inspector.cjs) -- until it reports a final answer or exhausts a small iteration
// budget. `search_code`/`read_file` also accept an optional `worktree` path to read a registered
// sibling worktree of the same repository, proven by that same sibling module.
//
// WHAT THE MODEL CAN NOT DO. The tool list holds no write tool, no shell, no code execution and no
// network tool: the capabilities are the functions declared below. search_code/read_file run in
// this process against a path-validated file inside the chosen (registered) worktree; search is a
// bounded filesystem traversal with literal (never regex) matching, and no symlink or junction is
// ever followed out of the worktree. worktree_inspect runs only the sibling module's fixed,
// read-only git argv. The model cannot create, move, delete or check out a worktree.
//
// WHAT CROSSES THE BOUNDARY. The prompt and each file slice are byte-capped before they are sent,
// the model's answer is byte-capped before it is returned, and the API key is read from the
// environment (or the `apiKey` option) and placed only in the Authorization header. It is never
// logged, echoed to an event or included in an error. `onEvent` carries a phase, a tool name, a
// short outcome summary, the model/provider and a status -- never tool arguments or file bodies.
//
// BOUNDS. At most 6 tool iterations, a finite 180 s whole-run deadline that honours the caller's
// abort signal, and a 32 KiB ceiling on each file slice, each tool result and the final text. The
// output budget is adaptive: 8192 tokens by default, with at most ONE higher-budget (16384) retry
// per run after a length-truncated turn, always from the last valid history.
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const artifactInspector = require('../workspace/cockpit-artifact-inspector.cjs');
const worktreeInspector = require('../workspace/cockpit-worktree-inspector.cjs');
const { CREDENTIAL_BASENAMES, isCredentialFile } = require('../shared/redaction.cjs');
const ARTIFACT_TOOL_NAME = artifactInspector.TOOL_NAME;

const MODEL = 'deepseek-flash';
const PROVIDER = 'deepseek';
const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const REASONING_EFFORT = 'low';
// The bounded output budget. 3000 tokens was empirically too small for a broad dependency
// inspection: the model spent the budget before it could answer. 8192 is the default ceiling and a
// single length-truncated turn gets one retry at 16384.
const MAX_TOKENS = 8192;
const RETRY_MAX_TOKENS = 16384;

const MAX_TOOL_ITERATIONS = 6;
const RUN_TIMEOUT_MS = 180 * 1000;
const REQUEST_TIMEOUT_MS = 180 * 1000;
const BYTE_LIMIT = 32 * 1024;          // file slice, single tool result and final text ceiling
const CONTEXT_BYTE_LIMIT = 32 * 1024;  // the initial prompt ceiling
// The total ceiling for the deterministic, executed-tool-only evidence block returned on failure.
const VERIFIED_EVIDENCE_BYTE_LIMIT = 16 * 1024;
// The visible end-of-evidence marker, appended when the byte budget cut the evidence short.
const INCOMPLETE_MARKER = '\n[incomplete]';
const SEARCH_MAX_FILES = 4000;         // files inspected in one search
const SEARCH_MAX_MATCHES = 40;
const SEARCH_MAX_BYTES = 4 * 1024 * 1024; // total bytes scanned in one search
const SEARCH_MAX_DEPTH = 12;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024; // a single file larger than this is skipped
const DEFAULT_READ_LINES = 400;
const MAX_READ_LINES = 2000;
const EVENT_SUMMARY_LIMIT = 200;
// Hidden reasoning is echoed back on a tool turn, byte-capped so six iterations cannot grow a
// single in-process transcript without bound. It is never returned to the caller or an event.
const REASONING_BYTE_LIMIT = 64 * 1024;
// The largest number of structured tool calls honoured from one model response. A turn that
// exceeds this is refused, so a runaway provider cannot make the engine execute unboundedly.
const MAX_TOOL_CALLS_PER_TURN = 8;

// Directories never entered: VCS, dependency trees, runtime/state roots and log dirs. Matching is
// case-insensitive on the directory name so a Windows checkout cannot slip `.GIT` past the gate.
const EXCLUDED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv', '.tox',
  '.handoff', '.handoff-runtime', '.selective-bridge-state', '.audit-worktrees',
  '.dashboard-build', '.codex', '.claude', '.agents',
  'runtime', 'logs', 'dist', 'build', 'coverage', '.next', '.cache', '.mypy_cache',
  '.pytest_cache', '.idea', '.vscode', 'target', 'vendor',
]);

// Source and documentation only. Anything outside this allowlist is invisible to both tools, so a
// search can never drift into a database, an archive, a model blob or an audio file.
const SOURCE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.pyi', '.pyx', '.rb', '.php', '.lua', '.pl', '.go', '.rs', '.java',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.swift', '.kt', '.kts',
  '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.bat', '.cmd',
  '.json', '.jsonc', '.json5', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.properties',
  '.md', '.markdown', '.mdx', '.rst', '.txt', '.adoc', '.tex',
  '.html', '.htm', '.css', '.scss', '.sass', '.less', '.vue', '.svelte', '.astro',
  '.xml', '.xsl', '.svg', '.csv', '.tsv', '.sql', '.graphql', '.gql', '.proto',
  '.gitignore', '.gitattributes', '.editorconfig', '.dockerignore',
]);

// The agent's own runtime configuration is never part of a plan inspection.
const BANNED_RELPATHS = new Set(['data/agent_config.json', 'data/agent_config.jsonc']);

// `.dashboard-build` is an excluded runtime/output tree, but the builder itself is legitimate
// plan-inspection source, so exactly that file is readable. Every other path in the tree (JSONL
// transcripts, reports, backups, package snapshots, keys) stays excluded, and the reviewer, which
// imports EXCLUDED_DIRS but not this set, continues to block the tree entirely.
const TOOLING_SOURCE_ALLOWLIST = new Set(['.dashboard-build/build.py']);
// The excluded directories the walker must still descend into to reach an allowlisted file.
const TOOLING_SOURCE_DIRS = new Set(
  [...TOOLING_SOURCE_ALLOWLIST].map(entry => entry.split('/').slice(0, -1).join('/')).filter(Boolean),
);

// Tests may inject an equivalent `worktreeModule` through the runner seam; `null` there means
// "unavailable", which is an explicit per-call error and never an unrestricted read.
const WORKTREE_TOOL_NAME = 'worktree_inspect';

/** The model-facing worktree tool, described by the module that implements it. */
function worktreeToolDefinition() {
  const schema = worktreeInspector.worktreeSchema;
  return {
    type: 'function',
    function: { name: WORKTREE_TOOL_NAME, description: schema.description, parameters: schema },
  };
}

const TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Literal search over source and documentation files in the worktree. '
        + 'Returns at most 40 matches as "relative/path:line: text". No regular expressions.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Exact literal text to find (never a regex).' },
          directory: { type: 'string', description: 'Optional worktree-relative directory to limit the search to.' },
          worktree: { type: 'string', description: 'Optional exact absolute path of a registered sibling worktree of the same repository to search instead of the selected worktree.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a bounded slice of one source or documentation file by worktree-relative path.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Worktree-relative file path (no absolute paths, no "..").' },
          startLine: { type: 'integer', description: 'First 1-based line to return. Defaults to 1.' },
          maxLines: { type: 'integer', description: 'Maximum lines to return. Defaults to 400, capped at 2000.' },
          worktree: { type: 'string', description: 'Optional exact absolute path of a registered sibling worktree of the same repository to read from instead of the selected worktree.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  worktreeToolDefinition(),
  artifactInspector.toolDefinition,
]);

const isInt = value => Number.isSafeInteger(value) && value >= 0;
const bytesOf = value => Buffer.byteLength(value, 'utf8');
// Byte-accurate truncation: a plain `String.slice` counts characters, so a multi-byte body could
// slip past a KiB ceiling. A cut multi-byte sequence is trimmed rather than left as a replacement.
const byteSlice = (value, limit) => {
  if (typeof value !== 'string') return '';
  if (bytesOf(value) <= limit) return value;
  return Buffer.from(value, 'utf8').subarray(0, limit).toString('utf8').replace(/\uFFFD+$/, '');
};
// A single-line, length-bounded label for an event; control bytes are stripped so a summary can
// never smuggle a newline or an escape into a log.
const summary = value => String(value == null ? '' : value)
  .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, EVENT_SUMMARY_LIMIT);

/** The dispatcher's token vocabulary; an unreported count stays null and is never invented. */
function tokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const pick = keys => {
    for (const key of keys) if (isInt(usage[key])) return usage[key];
    return null;
  };
  const input = pick(['input_tokens', 'prompt_tokens']);
  const output = pick(['output_tokens', 'completion_tokens']);
  if (input === null && output === null) return null;
  return {
    input,
    output,
    cached: pick(['cached_tokens', 'cache_read_input_tokens', 'cache_read_tokens', 'prompt_cache_hit_tokens']),
  };
}

/** Join a worktree-relative path onto the real root, refusing absolute paths and traversal. */
function resolveRelative(rootReal, relative) {
  if (typeof relative !== 'string') return null;
  const raw = relative.trim();
  if (!raw) return null;
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) return null;
  const segments = raw.split(/[\\/]+/);
  if (segments.some(segment => segment === '..')) return null;
  return path.resolve(rootReal, raw);
}

/** The real (symlink-free) path of `target`, but only when it stays inside `rootReal`. */
function realWithin(rootReal, target) {
  let real;
  try {
    real = fs.realpathSync(target);
  } catch {
    return null;
  }
  const relative = path.relative(rootReal, real);
  if (relative === '') return real;
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return real;
}

/**
 * The reason a real path inside the worktree may NOT be surfaced to the model, or null when it may.
 * A short coded reason lets a denial say whether the source was excluded by policy or simply not
 * present, without ever echoing file bodies.
 */
function inspectabilityReason(rootReal, real) {
  const relative = path.relative(rootReal, real);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return 'outside_worktree';
  const parts = relative.split(path.sep);
  const normalized = parts.join('/').toLowerCase();
  // The exact reviewed builder sources bypass the directory exclusion, but nothing else does.
  if (!TOOLING_SOURCE_ALLOWLIST.has(normalized)) {
    if (BANNED_RELPATHS.has(normalized)) return 'runtime_configuration_excluded';
    for (const part of parts.slice(0, -1)) {
      if (EXCLUDED_DIRS.has(part.toLowerCase())) return 'excluded_directory';
    }
  }
  const basename = path.basename(real);
  if (isCredentialFile(basename)) return 'credential_shaped_name';
  if (!SOURCE_EXTENSIONS.has(path.extname(basename).toLowerCase())) return 'unsupported_source_type';
  return null;
}

/** Whether a real path inside the worktree may be surfaced to the model. */
const isInspectable = (rootReal, real) => inspectabilityReason(rootReal, real) === null;

/**
 * A deterministic, symlink-free walk of one worktree, yielding inspectable real file paths.
 * Returns `{files, truncated}`; `truncated` is true once the SEARCH_MAX_FILES budget stops the walk.
 */
function walkWorktree(rootReal, startReal, visit) {
  const stack = [{ dir: startReal, depth: 0 }];
  let files = 0;
  while (stack.length) {
    const { dir, depth } = stack.pop();
    if (depth > SEARCH_MAX_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // never follow a link or junction out of the tree
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name.toLowerCase())) {
          const childRelative = path.relative(rootReal, child).split(path.sep).join('/').toLowerCase();
          if (!TOOLING_SOURCE_DIRS.has(childRelative)) continue;
        }
        stack.push({ dir: child, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const real = realWithin(rootReal, child);
      if (!real || !isInspectable(rootReal, real)) continue;
      if (files >= SEARCH_MAX_FILES) return { files, truncated: true };
      files += 1;
      if (visit(real) === false) return { files, truncated: false };
    }
  }
  return { files, truncated: false };
}

/**
 * Literal search: scan allowlisted files for the exact query, one result per matching line.
 * Returns a bounded report; never a regex, never a shell, never a link that leaves the worktree.
 */
function searchCode(rootReal, query, directory) {
  if (typeof query !== 'string' || query === '') return { error: 'query_required' };
  const needle = query;
  let startReal = rootReal;
  if (directory !== undefined && directory !== null && directory !== '') {
    const target = resolveRelative(rootReal, directory);
    if (!target) return { error: 'directory_rejected' };
    startReal = realWithin(rootReal, target);
    if (!startReal) return { error: 'directory_rejected' };
    let stat;
    try {
      stat = fs.statSync(startReal);
    } catch {
      return { error: 'directory_missing' };
    }
    if (!stat.isDirectory()) return { error: 'directory_missing' };
  }

  const matches = [];
  let scannedBytes = 0;
  let truncated = false;
  const walked = walkWorktree(rootReal, startReal, real => {
    if (matches.length >= SEARCH_MAX_MATCHES || scannedBytes >= SEARCH_MAX_BYTES) {
      truncated = true;
      return false;
    }
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      return true;
    }
    if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return true;
    let content;
    try {
      content = fs.readFileSync(real, 'utf8');
    } catch {
      return true;
    }
    scannedBytes += Buffer.byteLength(content, 'utf8');
    const relative = path.relative(rootReal, real).split(path.sep).join('/');
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].includes(needle)) continue;
      matches.push(`${relative}:${index + 1}: ${lines[index].trim().slice(0, 300)}`);
      if (matches.length >= SEARCH_MAX_MATCHES) {
        truncated = true;
        return false;
      }
    }
    return true;
  });
  if (walked && walked.truncated) truncated = true;
  return { query: needle, matches, truncated, scannedBytes };
}

/** Read a bounded, line-addressed slice of one inspectable file, capped at 32 KiB of UTF-8. */
function readFileTool(rootReal, relative, startLine, maxLines) {
  const target = resolveRelative(rootReal, relative);
  if (!target) return { error: 'path_rejected' };
  const real = realWithin(rootReal, target);
  if (!real) return { error: 'path_missing' };
  const reason = inspectabilityReason(rootReal, real);
  if (reason === 'excluded_directory' || reason === 'runtime_configuration_excluded') {
    return { error: 'path_excluded', detail: `${reason}: this source is excluded from plan inspection` };
  }
  if (reason) return { error: 'path_not_inspectable', detail: reason };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { error: 'path_missing' };
  }
  if (!stat.isFile()) return { error: 'path_missing' };
  if (stat.size > MAX_SEARCH_FILE_BYTES) return { error: 'file_too_large' };
  let content;
  try {
    content = fs.readFileSync(real, 'utf8');
  } catch {
    return { error: 'path_unreadable' };
  }
  const lines = content.split(/\r?\n/);
  const first = Number.isSafeInteger(startLine) && startLine > 0 ? startLine : 1;
  const requested = Number.isSafeInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_READ_LINES;
  const count = Math.min(requested, MAX_READ_LINES);
  const slice = lines.slice(first - 1, first - 1 + count);
  const relativePath = path.relative(rootReal, real).split(path.sep).join('/');
  const text = slice.join('\n');
  let truncated = false;
  if (bytesOf(text) > BYTE_LIMIT) {
    truncated = true;
  }
  if (first - 1 + count < lines.length) truncated = true;
  return { path: relativePath, startLine: first, lines: slice.length, text: byteSlice(text, BYTE_LIMIT), truncated };
}

const TOOL_ARGUMENT_KEYS = Object.freeze({
  search_code: new Set(['query', 'directory', 'worktree']),
  read_file: new Set(['path', 'startLine', 'maxLines', 'worktree']),
  [WORKTREE_TOOL_NAME]: new Set(['operation', 'worktree', 'baseline']),
});

/**
 * Closed argument validation: only a declared tool name with only its declared keys and the
 * declared value types is accepted. Returns a coded error string, or null when the call is valid.
 */
function validateToolArguments(name, args) {
  if (name === ARTIFACT_TOOL_NAME) {
    const validated = artifactInspector.validateArtifactArgs(args);
    return validated.ok ? null : validated.error.code;
  }
  const keys = TOOL_ARGUMENT_KEYS[name];
  if (!keys) return 'unknown_tool';
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'invalid_arguments';
  for (const key of Object.keys(args)) if (!keys.has(key)) return 'unknown_argument';
  if (name === WORKTREE_TOOL_NAME) {
    // Deep validation (operation enum, absolute worktree, compare-only baseline) stays in the
    // sibling module; here we only refuse an obviously wrong value type.
    for (const key of ['operation', 'worktree', 'baseline']) {
      if (args[key] !== undefined && typeof args[key] !== 'string') return 'invalid_arguments';
    }
    return null;
  }
  // An explicit sibling worktree must be a non-empty string; the module proves membership.
  if (args.worktree !== undefined && (typeof args.worktree !== 'string' || args.worktree === '')) {
    return 'invalid_arguments';
  }
  if (name === 'search_code') {
    if (typeof args.query !== 'string' || args.query === '') return 'query_required';
    if (args.directory !== undefined && typeof args.directory !== 'string') return 'invalid_arguments';
    return null;
  }
  if (typeof args.path !== 'string' || args.path === '') return 'path_rejected';
  for (const key of ['startLine', 'maxLines']) {
    if (args[key] !== undefined && !Number.isSafeInteger(args[key])) return 'invalid_arguments';
  }
  return null;
}

/**
 * Resolve a requested sibling worktree to one canonical, repo-verified absolute path through the
 * worktree module. Membership is proven fresh on every requested read/search; nothing is cached
 * across a run, and a missing module is an explicit coded error rather than an unrestricted read.
 */
async function resolveSiblingRoot(context, requested) {
  const module = context && context.worktreeModule;
  if (!module || typeof module.resolveInspectedWorktree !== 'function') {
    return { ok: false, error: { code: 'worktree_inspector_unavailable', message: 'the worktree inspector module is not available' } };
  }
  try {
    const resolved = await module.resolveInspectedWorktree({
      worktree: context.selectedWorktree,
      requestedWorktree: requested,
      signal: context.signal,
    });
    if (resolved && resolved.ok === true && typeof resolved.worktree === 'string') {
      return { ok: true, worktree: resolved.worktree };
    }
    return {
      ok: false,
      error: resolved && resolved.error
        ? resolved.error : { code: 'worktree_unresolved', message: 'the requested worktree could not be resolved' },
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'worktree_resolution_failed',
        message: error && error.message ? String(error.message).slice(0, 200) : 'worktree resolution failed',
      },
    };
  }
}

/** Parse a bounded JSON object, or null when it is not an object (never throws). */
function parseJsonObject(value) {
  if (typeof value !== 'string' || !value) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * The safe `{code,message}` a failed inspection reports, or null when the body is not that shape.
 * Only the module's own error object is read: an unexpected body is never treated as an error code.
 */
function parseWorktreeError(text) {
  const parsed = parseJsonObject(text);
  const error = parsed && parsed.error;
  if (!error || typeof error !== 'object') return null;
  const code = typeof error.code === 'string' && error.code ? error.code : null;
  if (!code) return null;
  return { code: code.slice(0, 120), message: typeof error.message === 'string' ? error.message : '' };
}

/** The `worktree_inspect` tool: one fixed read-only operation through the sibling module. */
async function runWorktreeTool(context, args) {
  const name = WORKTREE_TOOL_NAME;
  const module = context && context.worktreeModule;
  if (!module || typeof module.validateWorktreeArgs !== 'function'
    || typeof module.runWorktreeInspection !== 'function') {
    return { name, ok: false, text: 'error: worktree_inspector_unavailable', detail: 'worktree_inspector_unavailable' };
  }
  const validated = module.validateWorktreeArgs(args);
  if (!validated || validated.ok !== true || !validated.value) {
    const code = validated && validated.error ? validated.error.code : 'invalid_arguments';
    return { name, ok: false, text: `error: ${code}`, detail: code };
  }
  let run;
  try {
    run = await module.runWorktreeInspection({
      arguments: validated.value,
      worktree: context.selectedWorktree,
      signal: context.signal,
    });
  } catch {
    return { name, ok: false, text: 'error: worktree_inspection_failed', detail: 'worktree_inspection_failed' };
  }
  const status = run && typeof run.status === 'string' ? run.status : 'error';
  const kind = run && typeof run.kind === 'string' ? run.kind : null;
  const text = run && typeof run.text === 'string' ? run.text : '';
  const operation = kind || 'inventory';
  if (status !== 'completed') {
    // A failed inspection returns a bounded `{"error":{"code,message"}}` body. Preserve that safe
    // code (and a bounded message) rather than the run status; `kind` is only the OPERATION name
    // for a completed run, never the reason a run failed, and raw stderr never crosses this seam.
    const structured = parseWorktreeError(text);
    const code = structured ? structured.code : (status === 'timeout' ? 'worktree_inspect_timeout'
      : status === 'cancelled' ? 'worktree_inspect_cancelled' : 'worktree_inspection_failed');
    const message = structured && structured.message
      ? String(structured.message).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
      : '';
    return {
      name, ok: false, text: `error: ${code}`, detail: code,
      event: `error: ${code}${message ? ` (${message})` : ''}`,
    };
  }
  const bounded = byteSlice(text, BYTE_LIMIT);
  const parsed = parseJsonObject(bounded);
  return {
    name, ok: true, detail: `worktree_inspect ${operation}`, text: bounded,
    evidence: {
      tool: name, operation, body: bounded,
      ...(parsed && parsed.truncated === true ? { truncated: true } : {}),
    },
  };
}

/**
 * One model tool call -> a bounded text result. Never throws; an error is a short coded string.
 * `context` carries the worktree module, the trusted selected worktree and the run's abort signal.
 */
async function runTool(rootReal, name, args, context = {}) {
  const shapeError = validateToolArguments(name, args);
  if (shapeError) return { name, ok: false, text: `error: ${shapeError}`, detail: shapeError };
  if (name === WORKTREE_TOOL_NAME) return runWorktreeTool(context, args);
  if (name === ARTIFACT_TOOL_NAME) {
    const report = await artifactInspector.runArtifactInspection({ arguments: args,
      worktree: context.artifactRoot || rootReal, worktreeModule: context.worktreeModule,
      signal: context.signal, sourcePolicy: artifactSourcePolicy });
    const text = JSON.stringify(report);
    return { name, ok: report.status === 'completed', text, detail: `artifact_inspect ${report.status}`,
      evidence: { tool: name, operation: args.operation, body: text,
        truncated: report.truncated === true || report.status !== 'completed' } };
  }

  let targetRoot = rootReal;
  let siblingWorktree = null;
  if (args.worktree !== undefined) {
    const resolved = await resolveSiblingRoot(context, args.worktree);
    if (!resolved.ok) {
      const code = resolved.error && resolved.error.code ? resolved.error.code : 'worktree_unresolved';
      return { name, ok: false, text: `error: ${code}`, detail: code };
    }
    targetRoot = resolved.worktree;
    // An explicitly requested sibling read/search is tagged with its canonical worktree so the
    // evidence (and the model-facing result) cannot be confused with an identically named file in
    // the selected worktree or another branch.
    siblingWorktree = resolved.worktree;
  }

  if (name === 'search_code') {
    const report = searchCode(targetRoot, args.query, args.directory);
    if (report.error) return { name, ok: false, text: `error: ${report.error}`, detail: report.error };
    const head = report.matches.length
      ? report.matches.join('\n')
      : `no literal match for ${JSON.stringify(summary(report.query))}`;
    const location = siblingWorktree ? `[worktree: ${siblingWorktree}]\n` : '';
    const body = report.truncated ? `${location}${head}\n[truncated]` : `${location}${head}`;
    return {
      name, ok: true, detail: `${report.matches.length} matches`,
      text: byteSlice(body, BYTE_LIMIT),
      evidence: {
        tool: 'search_code', query: report.query, matches: report.matches.slice(),
        ...(siblingWorktree ? { worktree: siblingWorktree } : {}),
        ...(report.truncated ? { truncated: true } : {}),
      },
    };
  }
  if (name === 'read_file') {
    const report = readFileTool(targetRoot, args.path, args.startLine, args.maxLines);
    if (report.error) {
      const detail = report.detail ? `${report.error} (${report.detail})` : report.error;
      return { name, ok: false, text: `error: ${detail}`, detail: report.error };
    }
    const location = siblingWorktree ? `[worktree: ${siblingWorktree}]\n` : '';
    const body = report.truncated ? `${location}${report.text}\n[truncated]` : `${location}${report.text}`;
    return {
      name, ok: true, detail: `${report.lines} lines from ${report.path}`,
      text: byteSlice(body, BYTE_LIMIT),
      evidence: {
        tool: 'read_file', path: report.path, startLine: report.startLine,
        endLine: report.startLine + Math.max(report.lines - 1, 0), body: report.text,
        ...(siblingWorktree ? { worktree: siblingWorktree } : {}),
        ...(report.truncated ? { truncated: true } : {}),
      },
    };
  }
  return { name, ok: false, text: `error: unknown_tool`, detail: 'unknown_tool' };
}

/**
 * A deterministic, bounded evidence block built ONLY from tool calls that actually executed:
 * file paths, line numbers and a byte-capped body. It never includes a model claim and is never
 * produced for a refused, truncated or never-run call. The whole block is capped at
 * VERIFIED_EVIDENCE_BYTE_LIMIT bytes.
 */
function renderVerifiedEvidence(entries, limit = VERIFIED_EVIDENCE_BYTE_LIMIT) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const parts = [];
  let used = 0;
  let capped = false;
  const pushBlock = (chunk, marker) => {
    if (!chunk) return true;
    // `separator` is the newline joining this block to the one before it; it counts against the
    // budget like any other byte. A flagged block charges its marker up front so the marker can
    // never be the part the budget cuts.
    const separator = parts.length ? 1 : 0;
    const suffix = marker ? `\n${marker}` : '';
    const cost = bytesOf(chunk) + separator + bytesOf(suffix);
    const markers = bytesOf(suffix) + bytesOf(INCOMPLETE_MARKER);
    // The block fits whole: everything, including its own marker, is rendered and the evidence stays
    // complete (no incomplete marker is added).
    if (used + cost <= limit) {
      parts.push(`${separator ? '\n' : ''}${chunk}${suffix}`);
      used += cost;
      return true;
    }
    // The block does not fit whole. `reserve` keeps room for the flagged marker and the incomplete
    // marker, so the body may be cut but the markers are always present and readable.
    const reserve = markers;
    const room = limit - used - separator - reserve;
    // A sliver that would only show an unreadable fragment (and that could still split a close
    // marker) is dropped whole. A dropped block is an omission, not a partial quote, so it is not
    // itself marked incomplete; the visible evidence the reader does see is complete.
    if (room < 40) {
      // The block is dropped whole: the rendered evidence is not the whole evidence set, so the end
      // of the block is marked incomplete and the omission is named rather than left as a silent stop.
      capped = true;
      if (marker) {
        parts.push(`\n${marker}`);
        used += bytesOf(`\n${marker}`);
      }
      return false;
    }
    const body = byteSlice(chunk, room);
    const shown = `${parts.length ? '\n' : ''}${body}`;
    if (shown.replace(/\n/g, '')) {
      parts.push(shown);
      used += bytesOf(shown);
    }
    if (marker) {
      parts.push(`\n${marker}`);
      used += bytesOf(`\n${marker}`);
    }
    capped = true;
    return false;
  };
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let block = null;
    let marker = null;
    if (entry.tool === 'read_file' && typeof entry.path === 'string') {
      const start = Number.isSafeInteger(entry.startLine) ? entry.startLine : 1;
      const end = Number.isSafeInteger(entry.endLine) ? entry.endLine : start;
      const where = typeof entry.worktree === 'string' && entry.worktree ? ` [worktree: ${entry.worktree}]` : '';
      block = `read_file ${entry.path}:${start}-${end}${where}\n${typeof entry.body === 'string' ? entry.body : ''}`;
      if (entry.truncated === true) marker = '[truncated]';
    } else if (entry.tool === 'search_code') {
      const matches = Array.isArray(entry.matches) ? entry.matches : [];
      const query = typeof entry.query === 'string' ? entry.query : '';
      const where = typeof entry.worktree === 'string' && entry.worktree ? ` [worktree: ${entry.worktree}]` : '';
      block = `search_code ${JSON.stringify(query)} (${matches.length} matches)${where}\n${matches.join('\n')}`;
      if (entry.truncated === true) marker = '[truncated]';
    } else if (entry.tool === ARTIFACT_TOOL_NAME) {
      block = `artifact_inspect ${entry.operation || 'inspect'}\n${typeof entry.body === 'string' ? entry.body : ''}`;
      if (entry.truncated === true) marker = '[truncated]';
    } else if (entry.tool === WORKTREE_TOOL_NAME) {
      block = `worktree_inspect ${entry.operation || 'inventory'}\n${typeof entry.body === 'string' ? entry.body : ''}`;
      if (entry.truncated === true) marker = '[truncated]';
    }
    if (block === null) continue;
    if (!pushBlock(block, marker)) break;
  }
  // Joined newlines were counted against the limit above; when the budget cut the last block, mark
  // the whole block visibly incomplete so a reader never mistakes a capped excerpt for the full one.
  if (capped) {
    // The marker is only ~13 bytes, so a small tail trim always makes room inside the budget rather
    // than appending past it.
    const budget = limit - bytesOf(INCOMPLETE_MARKER);
    let rendered = parts.join('');
    if (bytesOf(rendered) > budget) rendered = byteSlice(rendered, budget);
    parts.length = 0;
    parts.push(rendered, INCOMPLETE_MARKER);
  }
  return parts.join('');
}

/** The real HTTPS transport. The key lives only in the Authorization header and is never logged. */
function httpsJson({ url, headers, body, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const request = https.request(url, {
      method: 'POST',
      signal,
      headers: { ...headers, 'content-length': payload.length },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        resolve({ statusCode: response.statusCode, body: parsed, text: parsed ? undefined : text.slice(0, 2000) });
      });
      response.on('error', reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('timeout')));
    request.on('error', reject);
    request.end(payload);
  });
}

// Specific tool-envelope signatures: the markup a model emits when it *tries* to call a tool in
// prose instead of using the structured `tool_calls` API. A fenced code block is stripped and a
// span wrapped in single backticks is treated as a quoted example, so a legitimate report that
// quotes an envelope still passes; a raw, attempted envelope does not.
const TOOL_ENVELOPE_PATTERNS = Object.freeze([
  /<\s*\/?\s*\|?\s*tool_calls?\s*\|?\s*>/i,          // <tool_call>, </tool_calls>, <|tool_call|>
  /<\s*\/?\s*function_calls?\s*>/i,                    // <function_calls>
  /<\s*\/?\s*\|?\s*invoke\s*\|?\s*>/i,                 // <invoke>, <|invoke|>
  /\bantml\s*:\s*(?:invoke|function_calls|parameter)\b/i,
  /\x3c\s*\/?\s*\|?\s*dsml\s*:?\s*(?:calls?|tool_calls?|invoke|parameter)/i,
]);
// A JSON-shaped envelope only counts when a real tool name sits next to an arguments object.
const TOOL_JSON_ENVELOPE = /"(?:name|tool)"\s*:\s*"(?:search_code|read_file|artifact_inspect)"[\s\S]{0,120}?"(?:arguments|parameters)"\s*:/i;

/** True when `index..index+length` in `text` is wrapped in single backticks (a quoted example). */
const withinInlineQuote = (text, index, length) => text[index - 1] === '`' && text[index + length] === '`';

/**
 * Whether model output looks like an unexecuted tool-call envelope rather than a final answer.
 * Fenced code is stripped first; an inline-backticked span is skipped so a quoted example survives.
 */
function looksLikeToolMarkup(text) {
  if (typeof text !== 'string' || !text) return false;
  const bare = text.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ');
  for (const pattern of TOOL_ENVELOPE_PATTERNS) {
    const re = new RegExp(pattern.source, `${pattern.flags}g`);
    let match;
    while ((match = re.exec(bare)) !== null) {
      if (withinInlineQuote(bare, match.index, match[0].length)) continue;
      return true;
    }
  }
  const json = TOOL_JSON_ENVELOPE.exec(bare);
  if (json && !withinInlineQuote(bare, json.index, json[0].length)) return true;
  return false;
}

/** Normalise a transport result (from the seam or the real client) into a completion body. */
function completionOf(result) {
  if (!result || typeof result !== 'object') return { error: 'bad_response' };
  const statusCode = Number.isInteger(result.statusCode) ? result.statusCode : 200;
  const body = result.body && typeof result.body === 'object' ? result.body : result;
  if (statusCode !== 200) {
    const message = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 200) : null;
    return { error: 'provider_error', statusCode, message };
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.choices) || !body.choices.length) {
    return { error: 'bad_response', statusCode };
  }
  const message = body.choices[0]?.message;
  if (!message || typeof message !== 'object') return { error: 'bad_response', statusCode };
  const choice = body.choices[0];
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
  const text = typeof message.content === 'string' ? message.content : '';
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  // DeepSeek returns hidden `reasoning_content` alongside a tool call and requires it back on the
  // next request. It is kept only in-process and is never surfaced in the result or an event.
  const rawReasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content
    : typeof message.reasoning === 'string' ? message.reasoning : '';
  const reasoning = rawReasoning ? byteSlice(rawReasoning, REASONING_BYTE_LIMIT) : '';
  return {
    text,
    toolCalls,
    // A tool_call envelope in the text is not a structured call; flag it so the caller can correct
    // the protocol instead of returning unexecuted markup as a successful report.
    markup: looksLikeToolMarkup(text),
    finishReason,
    reasoning,
    usage: body.usage,
    model: typeof body.model === 'string' ? body.model : null,
  };
}

const SYSTEM_PROMPT = 'You are a read-only code inspector working inside one isolated git worktree. '
  + 'Use the search_code and read_file tools to gather the evidence you need, then answer with a '
  + 'concise, concrete report. You cannot edit anything, run commands or reach the network. Cite '
  + 'worktree-relative paths and line numbers in your answer. You can also read Git and worktree '
  + 'metadata through worktree_inspect, and you can search or read source in a registered sibling '
  + 'worktree of the same repository by passing its exact absolute path as the "worktree" argument '
  + 'to search_code or read_file. You cannot create, move, delete or check out a worktree, and you '
  + 'cannot read a path that is not a registered worktree of this repository. Never report a missing '
  + 'capability as if it were a missing file. Use artifact_inspect for deterministic list/read/hash '
  + 'verification of ordinary source/docs and allowed .dashboard-build reports, inventories, manifests, '
  + 'coordinator notes and packages/cockpit-* review/runtime source. Fonts in bridge-ui/packaged runtime are hash-only. Start with a one-directory list, '
  + 'then follow its cursor or read line slices. Artifact verification reads do not require Build. '
  + 'Excluded is not absent. Report exclusion/unreadable counts and changed/truncated states; only an '
  + 'unchanged hash result is a valid SHA256 of exact original bytes. Existing release files do not '
  + 'prove a worker wrote a new cleanup manifest. Optional worktree uses the same registered sibling proof.';

// Sent once when a tool-enabled turn returns an unexecuted tool-call envelope as content instead
// of structured tool_calls. It asks for the genuine structured form and nothing else; the tools
// schema stays advertised on that request.
const CORRECTION_PROMPT = 'Your previous message contained tool-call markup as plain text, which '
  + 'was not executed. Do not write tool-call markup as content. Either call search_code, read_file '
  + 'or worktree_inspect or artifact_inspect through the structured tool_calls API, or, if you already have the '
  + 'evidence, answer directly with your final report and no tool markup.';

// The explicit synthesis turn that ends a run whose tool budget is spent: tools stay declared but
// the model is forbidden from calling them, so a pending call cannot be mistaken for an answer.
const SYNTHESIS_PROMPT = 'The tool budget is now spent. Using only the evidence already gathered, '
  + 'write your final concise report now, citing worktree-relative paths and line numbers. Do not '
  + 'call any tool and do not write tool-call markup.';

/**
 * Run a bounded, read-only DeepSeek Flash inspection of one worktree.
 *
 * @param {object} options
 * @param {string} options.prompt        The inspection question.
 * @param {string} options.worktree      Absolute path of the selected worktree.
 * @param {AbortSignal} [options.signal] Parent signal; the whole run stops when it aborts.
 * @param {Function} [options.onEvent]   Receives `{phase,name,summary,model,provider,status}`.
 * @param {Function} [options.request]   Test seam: `({url,headers,body,signal,timeoutMs}) -> result`.
 * @param {string} [options.apiKey]      Overrides `DEEPSEEK_API_KEY` (never logged).
 * @returns {Promise<{text:string,model:string,provider:string,usage:object|null,status:string,
 *   kind:string|null,verifiedEvidence?:string}>} `verifiedEvidence` is present only on a failure that
 *   ran at least one tool: a bounded, deterministic block of the executed read-only tool output.
 */
async function runFlashInspection(options = {}) {
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const emit = event => {
    if (!onEvent) return;
    try {
      onEvent({
        phase: event.phase,
        name: event.name,
        summary: summary(event.summary),
        model: MODEL,
        provider: PROVIDER,
        status: event.status,
      });
    } catch { /* a listener must never break the run */ }
  };
  // Deterministic evidence collected from tool calls that actually executed. It is attached only
  // to a failure result, so a completed answer is never duplicated with raw evidence.
  const evidence = [];
  const done = (status, kind, text, usage) => {
    const record = {
      text: byteSlice(text, BYTE_LIMIT),
      model: MODEL,
      provider: PROVIDER,
      usage: usage || null,
      status,
      kind,
    };
    const artifactEvidence = renderVerifiedEvidence(evidence.filter(entry => entry.tool === ARTIFACT_TOOL_NAME));
    if (artifactEvidence) {
      record.artifactEvidence = artifactEvidence;
      if (status === 'completed') {
        const appendix = `\n\nVerified artifact observations (executed tools):\n${artifactEvidence}`;
        record.text = byteSlice(text, BYTE_LIMIT - bytesOf(appendix)) + appendix;
      }
    }
    if (status !== 'completed') {
      const verified = renderVerifiedEvidence(evidence);
      if (verified) record.verifiedEvidence = verified;
    }
    return record;
  };

  const prompt = typeof options.prompt === 'string' ? options.prompt : '';
  if (!prompt.trim()) return done('error', 'prompt_required', '');

  let rootReal;
  try {
    const resolved = path.resolve(String(options.worktree || ''));
    if (!fs.statSync(resolved).isDirectory()) return done('error', 'worktree_invalid', '');
    rootReal = fs.realpathSync(resolved);
  } catch {
    return done('error', 'worktree_invalid', '');
  }

  const requestFn = typeof options.request === 'function' ? options.request : null;
  const apiKey = typeof options.apiKey === 'string' && options.apiKey
    ? options.apiKey
    : (process.env.DEEPSEEK_API_KEY || '');
  if (!requestFn && !apiKey) return done('error', 'no_credentials', '');

  const worktreeModule = (() => {
    if (Object.prototype.hasOwnProperty.call(options, 'worktreeModule')) {
      const injected = options.worktreeModule;
      if (injected && typeof injected.validateWorktreeArgs === 'function'
        && typeof injected.runWorktreeInspection === 'function'
        && typeof injected.resolveInspectedWorktree === 'function') return injected;
      return null;
    }
    return worktreeInspector;
  })();
  const toolContext = { worktreeModule, selectedWorktree: rootReal, artifactRoot: options.worktree, signal: null };

  const parentSignal = options.signal;
  const controller = new AbortController();
  toolContext.signal = controller.signal;
  let timedOut = false;
  const abortFromParent = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else if (typeof parentSignal.addEventListener === 'function') {
      parentSignal.addEventListener('abort', abortFromParent, { once: true });
    }
  }
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, RUN_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();

  const usage = { input: null, output: null, cached: null };
  const addUsage = raw => {
    const tokens = tokensOf(raw);
    if (!tokens) return;
    for (const key of ['input', 'output', 'cached']) {
      if (tokens[key] !== null && tokens[key] !== undefined) usage[key] = (usage[key] || 0) + tokens[key];
    }
  };
  const usageOrNull = () => {
    if (usage.input === null && usage.output === null && usage.cached === null) return null;
    // The exact shape the cockpit's onUsage normaliser expects; a count the provider never
    // reported stays null rather than being invented as a zero.
    return { input: usage.input, output: usage.output, cached: usage.cached };
  };
  const stopped = () => (timedOut ? done('timeout', 'timeout', '', usageOrNull())
    : controller.signal.aborted ? done('cancelled', 'aborted', '', usageOrNull()) : null);

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: byteSlice(prompt, CONTEXT_BYTE_LIMIT) },
  ];

  const callModel = async (mode, maxTokens) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      return { error: 'timeout' };
    }
    const body = {
      model: MODEL,
      reasoning_effort: REASONING_EFFORT,
      stream: false,
      max_tokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : MAX_TOKENS,
      messages,
    };
    // 'tools' advertises the schema with choice auto; 'synthesis' keeps the schema declared but
    // sets tool_choice to none so the final turn cannot emit a pending call.
    body.tools = TOOL_DEFINITIONS;
    body.tool_choice = mode === 'synthesis' ? 'none' : 'auto';
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    let result;
    try {
      result = await (requestFn || httpsJson)({
        url: ENDPOINT,
        headers,
        body,
        signal: controller.signal,
        timeoutMs: Math.min(REQUEST_TIMEOUT_MS, remaining),
      });
    } catch (error) {
      if (controller.signal.aborted) return { error: timedOut ? 'timeout' : 'aborted' };
      return { error: 'request_failed', message: error && error.message ? String(error.message).slice(0, 200) : null };
    }
    if (controller.signal.aborted) return { error: timedOut ? 'timeout' : 'aborted' };
    return completionOf(result);
  };

  // A bounded, validated set of structured calls from one turn.
  const normalizeToolCalls = rawCalls => rawCalls.map(call => ({
    id: typeof call?.id === 'string' && call.id ? call.id : `call_${Math.random().toString(36).slice(2, 8)}`,
    name: typeof call?.function?.name === 'string' ? call.function.name : '',
    arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : '{}',
  }));

  try {
    const fail = kind => done('error', kind, '', usageOrNull());
    let finalText = '';
    let correctionUsed = false;
    // Run one model turn, bill its usage even when the turn is later refused, and translate a
    // transport failure into a fatal error the loop returns immediately.
    const takeTurn = async (mode, maxTokens) => {
      const reply = await callModel(mode, maxTokens);
      if (reply.error) {
        if (reply.error === 'timeout') return { fatal: 'timeout' };
        if (reply.error === 'aborted') return { fatal: 'aborted' };
        return { fatal: 'provider_error' };
      }
      addUsage(reply.usage);
      return { reply };
    };
    // At most ONE higher-budget retry per whole run, taken only after a length-truncated turn. The
    // retry re-runs the SAME mode from the last valid history: the truncated assistant turn is never
    // appended, so half-written tool-call JSON is never echoed back as an instruction and its
    // partial arguments are never executed. Every attempt's usage is still billed.
    let lengthRetryUsed = false;
    const withLengthRetry = async (turn, mode) => {
      if (turn.fatal || !turn.reply) return turn;
      if (turn.reply.finishReason !== 'length') return turn;
      if (lengthRetryUsed) return turn;
      lengthRetryUsed = true;
      emit({ phase: 'thinking', name: MODEL, summary: `retrying at ${RETRY_MAX_TOKENS} tokens`, status: 'running' });
      return await takeTurn(mode, RETRY_MAX_TOKENS);
    };
    const fatalResult = fatal => (fatal === 'timeout' ? done('timeout', 'timeout', '', usageOrNull())
      : fatal === 'aborted' ? done('cancelled', 'aborted', '', usageOrNull())
        : fail('provider_error'));
    // A truncated turn is never a success and its partial tool arguments are never executed. The
    // returned value is an error kind string, or the validated call list when the turn is usable.
    const refuseTurn = reply => {
      if (reply.finishReason === 'length') return 'truncated';
      if (reply.toolCalls.length > MAX_TOOL_CALLS_PER_TURN) return 'too_many_tool_calls';
      return normalizeToolCalls(reply.toolCalls);
    };
    // Echo the assistant turn, then run each validated call and append its coded tool result.
    const executeToolTurn = async (reply, calls) => {
      const assistant = {
        role: 'assistant',
        content: reply.text || null,
        tool_calls: calls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      };
      // A DeepSeek tool-call turn carries hidden reasoning that the next request must echo back.
      if (reply.reasoning) assistant.reasoning_content = reply.reasoning;
      messages.push(assistant);
      for (const call of assistant.tool_calls) {
        let parsed = null;
        try {
          parsed = JSON.parse(call.function.arguments || '{}');
        } catch {
          parsed = null;
        }
        if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) parsed = null;
        const outcome = parsed === null
          ? { name: call.function.name || 'unknown', ok: false, text: 'error: invalid_arguments', detail: 'invalid_arguments' }
          : await runTool(rootReal, call.function.name, parsed, toolContext);
        // Only a tool that genuinely executed contributes to the verified evidence block.
        if (outcome.evidence && (outcome.ok || outcome.name === ARTIFACT_TOOL_NAME)) evidence.push(outcome.evidence);
        emit({
          phase: 'tool',
          name: outcome.name || 'unknown',
          summary: outcome.ok ? outcome.detail : (outcome.event || `error: ${outcome.detail}`),
          status: outcome.ok ? 'ok' : 'error',
        });
        messages.push({ role: 'tool', tool_call_id: call.id, content: byteSlice(outcome.text, BYTE_LIMIT) });
      }
    };

    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration += 1) {
      const halt = stopped();
      if (halt) return halt;
      emit({ phase: 'thinking', name: MODEL, summary: `inspection pass ${iteration + 1}`, status: 'running' });
      let turn = await takeTurn('tools');
      if (turn.fatal) return fatalResult(turn.fatal);
      turn = await withLengthRetry(turn, 'tools');
      if (turn.fatal) return fatalResult(turn.fatal);
      const reply = turn.reply;
      const calls = refuseTurn(reply);
      if (typeof calls === 'string') return done('error', calls, '', usageOrNull());
      if (calls.length) {
        await executeToolTurn(reply, calls);
        continue;
      }
      if (!reply.markup) {
        finalText = reply.text;
        break;
      }
      // Exactly one bounded correction asks for genuine structured tool_calls, preserving tools.
      if (correctionUsed) return fail('malformed_tool_markup');
      correctionUsed = true;
      const echo = { role: 'assistant', content: reply.text || null };
      if (reply.reasoning) echo.reasoning_content = reply.reasoning;
      messages.push(echo, { role: 'user', content: CORRECTION_PROMPT });
      emit({ phase: 'thinking', name: MODEL, summary: 'requesting structured tool call', status: 'running' });
      let correctedTurn = await takeTurn('tools');
      if (correctedTurn.fatal) return fatalResult(correctedTurn.fatal);
      correctedTurn = await withLengthRetry(correctedTurn, 'tools');
      if (correctedTurn.fatal) return fatalResult(correctedTurn.fatal);
      const correctedCalls = refuseTurn(correctedTurn.reply);
      if (typeof correctedCalls === 'string') return done('error', correctedCalls, '', usageOrNull());
      // Still malformed after the one correction -> explicit error, never a claimed inspection.
      if (correctedTurn.reply.markup) return fail('malformed_tool_markup');
      if (correctedCalls.length) {
        await executeToolTurn(correctedTurn.reply, correctedCalls);
        continue;
      }
      // A plain, markup-free answer after the correction is a valid final report.
      finalText = correctedTurn.reply.text;
      break;
    }

    if (!finalText) {
      const halt = stopped();
      if (halt) return halt;
      emit({ phase: 'thinking', name: MODEL, summary: 'final synthesis', status: 'running' });
      messages.push({ role: 'user', content: SYNTHESIS_PROMPT });
      let turn = await takeTurn('synthesis');
      if (turn.fatal) return fatalResult(turn.fatal);
      turn = await withLengthRetry(turn, 'synthesis');
      if (turn.fatal) return fatalResult(turn.fatal);
      const reply = turn.reply;
      if (reply.finishReason === 'length') return fail('truncated');
      if (reply.toolCalls.length) return fail('pending_tool_calls');
      // A synthesis turn that still emits tool markup is a pending call, never a valid report.
      if (reply.markup) return fail('pending_tool_calls');
      finalText = reply.text;
    }

    if (!finalText.trim()) return done('error', 'empty', '', usageOrNull());
    return done('completed', null, finalText, usageOrNull());
  } finally {
    clearTimeout(timer);
    if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', abortFromParent);
    }
  }
}

const artifactSourcePolicy = Object.freeze({ fileReason: inspectabilityReason, bannedName: isCredentialFile, excludedDirs: EXCLUDED_DIRS });

module.exports = {
  ARTIFACT_TOOL_NAME,
  artifactSourcePolicy,
  runFlashInspection,
  MODEL,
  PROVIDER,
  ENDPOINT,
  REASONING_EFFORT,
  MAX_TOKENS,
  RETRY_MAX_TOKENS,
  VERIFIED_EVIDENCE_BYTE_LIMIT,
  WORKTREE_TOOL_NAME,
  MAX_TOOL_ITERATIONS,
  RUN_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  BYTE_LIMIT,
  CONTEXT_BYTE_LIMIT,
  SEARCH_MAX_MATCHES,
  SEARCH_MAX_FILES,
  SEARCH_MAX_BYTES,
  SEARCH_MAX_DEPTH,
  MAX_READ_LINES,
  DEFAULT_READ_LINES,
  MAX_TOOL_CALLS_PER_TURN,
  TOOL_DEFINITIONS,
  EXCLUDED_DIRS,
  SOURCE_EXTENSIONS,
  BANNED_BASENAMES: CREDENTIAL_BASENAMES,
  BANNED_RELPATHS,
  TOOLING_SOURCE_ALLOWLIST,
  looksLikeToolMarkup,
  renderVerifiedEvidence,
};
