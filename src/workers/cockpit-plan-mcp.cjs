'use strict';

// Thin stdio MCP shim for the cockpit planning tool. It owns no child process, no
// persistence, and no filesystem policy: the parent backend decides what a turn may do.
const http = require('node:http');
const readline = require('node:readline');
const relay = require('../chat/cockpit-relay.cjs');
const { validateWorkerTask, workerSchema } = require('../chat/cockpit-worker-routing.cjs');
const artifactsModule = require('../workspace/cockpit-artifacts.cjs');
const servicesModule = require('../workspace/cockpit-services.cjs');
const claudeReviewModule = require('./cockpit-claude-review.cjs');
const {
  MCP_TOOL_TIMEOUT_ENV, MODE, PLANNING_TOOLS, SEAM_ENV, SEAM_PATH, isSeamToken, parseSeamUrl, planningModeOf, toolNamesFor,
} = require('../shared/planning-tools.cjs');

const FLASH_INSPECT = 'flash_inspect';
const AGY_RESEARCH = 'agy_research';
const SERVICE_READ = 'service_read';
const SERVICE_WRITE = 'service_write';
const DSH_IMPLEMENT = 'dsh_implement';
const OPEN_ARTIFACT = 'open_artifact';
const CLAUDE_REVIEW = 'claude_review';

// The shim advertises what the parent authorized by handing it a mode in its environment, never by
// a tool argument, and the parent re-validates every call against the live capability. A claimed
// mode therefore only changes which tools are listed. The reviewer scope is exactly the two
// read-only helpers.
const TOOL_NAMES = toolNamesFor(MODE.plan);
const BUILD_TOOL_NAMES = toolNamesFor(MODE.build);
const REVIEW_TOOL_NAMES = toolNamesFor(MODE.review);
// The reviewer's helper transport budget, handed to the shim by the review runner's own env.
const MCP_TOOL_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000;

const PROMPT_LIMIT = 8000;
const RESPONSE_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT_MS = PLANNING_TOOLS.flash_inspect.transportMs;
const SERVER_NAME = 'cockpit-plan-mcp';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const promptSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: Object.freeze({
    prompt: Object.freeze({ type: 'string', minLength: 1, maxLength: PROMPT_LIMIT }),
  }),
});
// dsh_implement's own schema: the shared promptSchema plus an optional target worktree, kept
// separate so the extra field never leaks into flash_inspect/agy_research's identical-looking calls.
const dshImplementSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: Object.freeze({
    prompt: Object.freeze({ type: 'string', minLength: 1, maxLength: PROMPT_LIMIT }),
    worktree: Object.freeze({ type: 'string', minLength: 1, maxLength: 4096 }),
  }),
});

function planModeOf(env) {
  return planningModeOf(env?.[SEAM_ENV.mode]);
}

// Each long budget is injectable on its own so a test can prove the split without waiting minutes.
const TRANSPORT_OVERRIDES = Object.freeze({
  worker_dispatch: null,
  dsh_implement: 'dshImplementTimeoutMs',
  claude_review: 'reviewTimeoutMs',
  service_write: 'serviceWriteTimeoutMs',
});

/** How long one call waits for the parent. Tools without a long budget share `options.timeoutMs`. */
function transportTimeoutFor(tool, options = {}) {
  const option = Object.hasOwn(TRANSPORT_OVERRIDES, tool) ? TRANSPORT_OVERRIDES[tool] : 'timeoutMs';
  const override = option ? Number(options[option]) : NaN;
  if (Number.isFinite(override) && override > 0) return override;
  return (PLANNING_TOOLS[tool] || PLANNING_TOOLS.flash_inspect).transportMs;
}

// The exact raw fields the review schema defines, in one place: the shim forwards only these.
const REVIEW_ARGUMENT_KEYS = Object.freeze(['prompt', 'files', 'model', 'effort']);

/** A deep clone of one JSON argument value, so nothing shared can be mutated by the transport. */
function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const FLASH_DEFINITION = Object.freeze({
  name: FLASH_INSPECT,
  description:
    'Delegates a bounded read-only inspection task to the actual DeepSeek Flash worker. It can '
    + 'search and read source, and inspect registered Git worktrees (status and local ancestry) '
    + 'plus their registered-sibling source; results name the canonical worktree. No shell, no '
    + 'migration and no write. Use for codebase inspection or targeted lookup; the parent owns run '
    + 'policy and persistence.',
  inputSchema: promptSchema,
  annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: false }),
});
const AGY_DEFINITION = Object.freeze({
  name: AGY_RESEARCH,
  description:
    'Delegates bounded public research to AGY. Results must include citations with exact source URLs; the parent owns run policy and persistence.',
  inputSchema: promptSchema,
  annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true }),
});

function reviewDefinition(reviews = claudeReviewModule) {
  return Object.freeze({
    name: CLAUDE_REVIEW,
    description:
      'Hands one bounded read-only audit of a supplied review packet to the real Claude review model '
      + '(Opus by default), which runs a clean no-tools CLI over the packet and the guarded files and '
      + 'returns its review text. The parent owns the run policy, the timeout and persistence.',
    inputSchema: reviews.reviewSchema,
    annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: false }),
  });
}

// `services`, `artifacts` and `reviews` own their tools' schemas and validators; a test may replace
// any of them with the same shape.
function toolDefinitions(services = servicesModule, mode, artifacts = artifactsModule, reviews = claudeReviewModule) {
  const resolvedMode = planningModeOf(mode);
  // The reviewer scope is the two helpers only: nothing else is ever advertised to a reviewer.
  if (resolvedMode === MODE.review) return Object.freeze([FLASH_DEFINITION, AGY_DEFINITION]);
  const serviceDefinition = Object.freeze({
    name: SERVICE_READ,
    description:
      'Reads one bounded, parent-authorized service surface and returns its text. Read-only: the '
      + 'parent owns endpoint policy, credentials, authorization and persistence.',
    inputSchema: services.serviceSchema,
    annotations: Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true }),
  });
  const artifactDefinition = Object.freeze({
    name: OPEN_ARTIFACT,
    description:
      'Opens one finished local file inside this worktree in its desktop application (default app '
      + 'for documents/images, an editor for source and text). The parent supplies the trusted '
      + 'worktree and the module enforces containment; no approval is required for an '
      + 'already-approved artifact, and no write, shell or arbitrary program is reachable.',
    inputSchema: artifacts.artifactSchema,
    annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false, openWorldHint: true }),
  });
  const workerDefinition = {name:'worker_dispatch',description:'Delegate a bounded task. Without `worker`, routing is AGY-first with capability/quota-aware fallback to Flash (inspect) or DSH (implement/test). Name `worker: "codex"` or `worker: "claude"` for a Plan-only frontier leaf that runs as a child chat with its native tools and its own approval cards (research or inspect kinds only; DSH implements). The lead may continue with native tools when a worker cannot progress.',inputSchema:workerSchema(resolvedMode),annotations:{readOnlyHint:resolvedMode!==MODE.build,destructiveHint:false,openWorldHint:true}};
  const inventoryDefinition = {name:'workspace_inspect',description:'List folders and repository indicators under approved read roots, including independent repositories. No file contents or writes.',inputSchema:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string',maxLength:4096},depth:{type:'integer',minimum:0,maximum:2},cursor:{type:'string',maxLength:12000}}},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}};
  const definitions = [workerDefinition, inventoryDefinition, ...relay.definitions, FLASH_DEFINITION, AGY_DEFINITION, serviceDefinition, artifactDefinition,
    reviewDefinition(reviews)];
  if (resolvedMode === MODE.build) {
    definitions.push(Object.freeze({
      name: DSH_IMPLEMENT,
      description:
        'Delegates one bounded, user-requested local implementation or test task to the verified '
        + 'write-capable DSH worker, with allowEdits and a fixed 1800 s ceiling. Runs in this chat\'s '
        + 'default worktree unless an optional worktree (absolute path to an existing, isolated git '
        + 'worktree - never a primary checkout) names a different one, so the same chat can drive '
        + 'bounded implementation work across several different repos, branches or worktrees over '
        + 'time. The parent owns the model, the timeout and the writer lease; the caller supplies '
        + 'the task text and, optionally, which worktree. Scope is exactly the authorized task in '
        + 'that worktree - it is not a whole-machine migration, and it cannot reach outside it.',
      inputSchema: dshImplementSchema,
      annotations: Object.freeze({ readOnlyHint: false, destructiveHint: true, openWorldHint: false }),
    }));
    definitions.push(Object.freeze({
      name: SERVICE_WRITE,
      description:
        'Performs one bounded, parent-authorized GitHub or Netlify mutation (pull request '
        + 'create/update/merge, Netlify build) after the parent has obtained an explicit user '
        + 'approval for that exact action. The parent owns credentials, authorization, approval and '
        + 'idempotency; the tool refuses any unsolicited write.',
      inputSchema: services.serviceWriteSchema,
      annotations: Object.freeze({ readOnlyHint: false, destructiveHint: true, openWorldHint: true }),
    }));
  }
  return Object.freeze(definitions);
}

class PlanShimError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PlanShimError';
    this.code = code;
  }
}

const PUBLIC_ERRORS = Object.freeze({
  invalid_url: 'planning tool URL is not configured correctly',
  missing_token: 'planning tool authorization is not configured',
  invalid_arguments: 'invalid tool arguments',
  unknown_tool: 'unknown tool',
  timeout: 'planning tool request timed out',
  response_too_large: 'planning tool response exceeded the size limit',
  invalid_response: 'planning tool returned an invalid response',
  redirect: 'planning tool redirects are not allowed',
  transport: 'planning tool request failed',
  stdio_closed: 'planning tool request aborted because stdio closed',
  parse_error: 'parse error',
  invalid_request: 'invalid request',
  method_not_found: 'method not found',
});

const publicErrorText = (error) =>
  error instanceof PlanShimError && PUBLIC_ERRORS[error.code] ? PUBLIC_ERRORS[error.code] : PUBLIC_ERRORS.transport;

function validatePlanUrl(raw) {
  const url = parseSeamUrl(raw);
  if (!url) throw new PlanShimError('invalid_url', 'invalid URL');
  return url;
}

function configuredTarget(env) {
  const url = validatePlanUrl(env && env[SEAM_ENV.url]);
  const token = env && env[SEAM_ENV.token];
  if (!isSeamToken(token)) {
    throw new PlanShimError('missing_token', 'missing token');
  }
  return { url, token };
}

/**
 * Validate one tool's arguments and return the exact object to send to the parent endpoint:
 * `{ prompt }` for the two prompt tools, the RAW schema fields for `claude_review` (the backend
 * re-validates and normalizes once for the runner), or the service module's validated structured
 * arguments for `service_read`. Throws PlanShimError for anything the parent must refuse.
 */
function validateToolArguments(name, args, services = servicesModule, mode, artifacts = artifactsModule,
  reviews = claudeReviewModule) {
  const resolvedMode = planningModeOf(mode);
  if (!toolNamesFor(resolvedMode).includes(name)) throw new PlanShimError('unknown_tool', 'unknown tool');
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new PlanShimError('invalid_arguments', 'invalid arguments');
  }
  if (name === 'worker_dispatch') {
    try { return validateWorkerTask(args,resolvedMode); } catch { throw new PlanShimError('invalid_arguments','invalid worker task'); }
  }
  if (name === 'workspace_inspect') {
    if (Object.keys(args).some(k=>!['path','depth','cursor'].includes(k)) || typeof args.path!=='string' || args.path.length>4096 || (args.depth!=null && (!Number.isInteger(args.depth)||args.depth<0||args.depth>2)) || (args.cursor!=null && (typeof args.cursor!=='string'||args.cursor.length>12000))) throw new PlanShimError('invalid_arguments','invalid inventory request');
    return cloneJson(args);
  }
  if (relay.NAMES.includes(name)) {
    try { return relay.validate(name, args); } catch { throw new PlanShimError('invalid_arguments', 'invalid relay arguments'); }
  }
  if (name === CLAUDE_REVIEW) {
    // The sibling review module owns the closed schema and the exact validator; the shim only
    // proves the RAW arguments valid and relays them onward. It deliberately never forwards the
    // validator's normalized `value`: that value carries internal keys the closed raw schema (the
    // backend's own `validateReviewArgs`) rejects, so forwarding it would turn a legitimately valid
    // review into a spurious argument fault. The backend normalizes once, for the runner.
    let validated;
    try {
      validated = reviews.validateReviewArgs(args);
    } catch {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    if (validated && typeof validated === 'object'
      && Object.prototype.hasOwnProperty.call(validated, 'ok') && validated.ok !== true) {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    // Forward a deep clone of exactly the four raw fields the schema defines, so no normalized or
    // unknown key can ever travel over MCP and no caller can smuggle an extra one past the shim.
    const forwarded = {};
    for (const key of REVIEW_ARGUMENT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(args, key)) forwarded[key] = cloneJson(args[key]);
    }
    return forwarded;
  }
  if (name === OPEN_ARTIFACT) {
    let validated;
    try {
      validated = artifacts.validateArtifactArgs(args);
    } catch {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    if (validated && typeof validated === 'object' && Object.prototype.hasOwnProperty.call(validated, 'ok')) {
      if (validated.ok !== true) throw new PlanShimError('invalid_arguments', 'invalid arguments');
      validated = validated.value;
    }
    if (validated === null || typeof validated !== 'object' || Array.isArray(validated)) {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    return validated;
  }
  if (name === SERVICE_READ || name === SERVICE_WRITE) {
    let validated;
    try {
      validated = name === SERVICE_WRITE ? services.validateServiceWriteArgs(args)
        : services.validateServiceArgs(args);
    } catch {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    // The sibling validator reports `{ok:true,value}` or `{ok:false,error}`; a validator that
    // returns the value directly (or throws) is tolerated the same way.
    if (validated && typeof validated === 'object' && Object.prototype.hasOwnProperty.call(validated, 'ok')) {
      if (validated.ok !== true) throw new PlanShimError('invalid_arguments', 'invalid arguments');
      validated = validated.value;
    }
    if (validated === null || typeof validated !== 'object' || Array.isArray(validated)) {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    return validated;
  }
  if (name === DSH_IMPLEMENT) {
    // Its own shape: prompt, plus an optional explicit target worktree. The generic exactly-one-key {prompt} tail below is for flash_inspect/
    // agy_research, which never take a second field.
    const keys = Object.keys(args);
    const extra = keys.filter(key => key !== 'prompt' && key !== 'worktree');
    const prompt = args.prompt;
    const validPrompt = typeof prompt === 'string' && prompt.length > 0 && prompt.length <= PROMPT_LIMIT;
    const validWorktree = !Object.hasOwn(args, 'worktree') || (typeof args.worktree === 'string'
      && args.worktree.length > 0 && args.worktree.length <= 4096 && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(args.worktree));
    if (extra.length || !keys.includes('prompt') || !validPrompt || !validWorktree) {
      throw new PlanShimError('invalid_arguments', 'invalid arguments');
    }
    return Object.hasOwn(args, 'worktree') ? { prompt, worktree: args.worktree } : { prompt };
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'prompt') {
    throw new PlanShimError('invalid_arguments', 'invalid arguments');
  }
  const prompt = args.prompt;
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > PROMPT_LIMIT) {
    throw new PlanShimError('invalid_arguments', 'invalid arguments');
  }
  return { prompt };
}

function readBoundedBody(response, maxBytes) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const contentLength = Number(response.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      response.destroy();
      fail(new PlanShimError('response_too_large', 'response too large'));
      return;
    }
    response.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        response.destroy();
        fail(new PlanShimError('response_too_large', 'response too large'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    response.on('error', (error) => {
      fail(error instanceof PlanShimError ? error : new PlanShimError('transport', 'transport failure'));
    });
  });
}

function postPlanningTool({
  url,
  token,
  tool,
  args,
  prompt,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = RESPONSE_LIMIT,
  httpModule = http,
  registerRequest,
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    // The caller passes the already-validated argument object; `prompt` stays accepted for the
    // two prompt tools whose payload is exactly one string.
    const toolArguments = args !== undefined ? args : { prompt };
    const body = JSON.stringify({ tool, arguments: toolArguments });
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    let request;
    try {
      request = httpModule.request(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (response) => {
          const status = response.statusCode || 0;
          if (status >= 300 && status < 400) {
            response.resume();
            done(new PlanShimError('redirect', 'redirect'));
            return;
          }
          readBoundedBody(response, maxBytes)
            .then((raw) => {
              let parsed = null;
              try {
                parsed = JSON.parse(raw);
              } catch {
                parsed = null;
              }
              if (status < 200 || status >= 300) {
                if (parsed && typeof parsed.text === 'string') {
                  done(null, { text: parsed.text, isError: true });
                } else {
                  // Refusals are tool results, not broken transports. Never echo arbitrary
                  // backend text, but tell the parent which recoverable limit it actually hit.
                  const code = parsed && parsed.error && parsed.error.code;
                  const reasons = {
                    session_limit: 'The durable chat history limit for this category is reached. Chats and archives were preserved. Archiving does not free capacity; ask the operator to expand history storage. Do not retry this tool in the same turn.',
                    planning_budget: 'The planning delegation budget for this turn is exhausted. Use the evidence already returned; do not retry this tool in the same turn.',
                    planning_service_budget: 'The service-call budget for this turn is exhausted. Continue from the results already returned.',
                    planning_busy: 'Other planning tools are still running. Wait for their results before requesting another tool.',
                    planning_forbidden: 'This tool capability has expired or does not authorize the requested action.',
                    planning_arguments_invalid: 'The tool arguments were invalid. Follow the advertised tool schema.',
                    planning_tool_unknown: 'The requested tool is not available in this mode.',
                    relay_arguments_invalid: 'Invalid relay arguments; use the exact advertised schema.',
                    relay_request_conflict: 'This requestId already names different text or a different target. Do not replay it with changed arguments.',
                    relay_scope: 'Relay requires ordinary existing main chats and a live root Plan/Build sender; no reviewers, subagents, archives or native external control.',
                    relay_self: 'Sending to the same chat is refused.',
                    relay_hop_limit: 'The relay chain budget is exhausted. Do not forward replies or retry.',
                    relay_full: 'The bounded relay queue or journal is full. No message was evicted.',
                  };
                  done(null, { text: (typeof code === 'string' && Object.hasOwn(reasons, code))
                      ? `[${code}] ${reasons[code]}` : `The planning service refused the request (HTTP ${status}).`, isError: true,
                    ...(typeof code === 'string' && Object.hasOwn(reasons, code) ? { serverError: { code } } : {}) });
                }
                return;
              }
              if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') {
                done(new PlanShimError('invalid_response', 'invalid response'));
                return;
              }
              done(null, { text: parsed.text, ...(parsed.isError ? { isError: true } : {}) });
            })
            .catch((error) => done(error));
        }
      );
    } catch {
      done(new PlanShimError('transport', 'transport failure'));
      return;
    }
    if (typeof registerRequest === 'function') registerRequest(request);
    timer = setTimeout(() => {
      try {
        request.destroy();
      } catch {
        // The request is already gone.
      }
      done(new PlanShimError('timeout', 'timeout'));
    }, timeoutMs);
    request.on('error', (error) => {
      done(error instanceof PlanShimError ? error : new PlanShimError('transport', 'transport failure'));
    });
    request.end(body);
  });
}

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolResult = (text, isError, serverError) => ({
  content: [{ type: 'text', text: String(text) }],
  ...(serverError ? { structuredContent: { serverError } } : {}),
  ...(isError ? { isError: true } : {}),
});

async function handleMessage(message, options) {
  const env = options.env;
  const timeoutMs = options.timeoutMs;
  const serviceWriteTimeoutMs = options.serviceWriteTimeoutMs;
  const httpModule = options.httpModule;
  const registerRequest = options.registerRequest;
  const services = options.services;
  const artifacts = options.artifacts;
  const reviews = options.reviews;
  const reviewTimeoutMs = options.reviewTimeoutMs;
  const dshImplementTimeoutMs = options.dshImplementTimeoutMs;
  const mode = options.mode === MODE.build || options.mode === MODE.plan || options.mode === MODE.review
    ? options.mode : planModeOf(env);
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, PUBLIC_ERRORS.invalid_request);
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : null;
  const method = message.method;
  const params = message.params;

  if (method === 'notifications/initialized') return hasId ? rpcResult(id, {}) : null;
  if (!hasId) return null;
  if (typeof method !== 'string') return rpcError(id, -32600, PUBLIC_ERRORS.invalid_request);

  if (method === 'initialize') {
    const protocolVersion =
      params && typeof params === 'object' && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
    return rpcResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    });
  }
  if (method === 'ping') return rpcResult(id, {});
  if (method === 'tools/list') return rpcResult(id, { tools: toolDefinitions(services, mode, artifacts, reviews) });
  if (method === 'tools/call') {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      return rpcError(id, -32602, PUBLIC_ERRORS.invalid_arguments);
    }
    let toolArguments;
    try {
      toolArguments = validateToolArguments(params.name, params.arguments, services, mode, artifacts, reviews);
    } catch (error) {
      // A missing service module is a server-side gap, not a client mistake: report it as a
      // sanitized tool error instead of a JSON-RPC argument fault.
      if (error instanceof PlanShimError
        && (error.code === 'service_unavailable' || error.code === 'review_unavailable')) {
        return rpcResult(id, toolResult(publicErrorText(error), true));
      }
      return rpcError(id, -32602, publicErrorText(error));
    }
    let target;
    try {
      target = configuredTarget(env);
    } catch (error) {
      return rpcResult(id, toolResult(publicErrorText(error), true));
    }
    try {
      const response = await postPlanningTool({
        url: target.url,
        token: target.token,
        tool: params.name,
        args: toolArguments,
        timeoutMs: transportTimeoutFor(params.name,
          { timeoutMs, serviceWriteTimeoutMs, reviewTimeoutMs, dshImplementTimeoutMs }),
        httpModule,
        registerRequest,
      });
      return rpcResult(id, toolResult(response.text, Boolean(response.isError), response.serverError));
    } catch (error) {
      return rpcResult(id, toolResult(publicErrorText(error), true));
    }
  }
  return rpcError(id, -32601, PUBLIC_ERRORS.method_not_found);
}

function createPlanMcpServer(options = {}) {
  const env = options.env || process.env;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const serviceWriteTimeoutMs = options.serviceWriteTimeoutMs;
  const reviewTimeoutMs = options.reviewTimeoutMs;
  const dshImplementTimeoutMs = options.dshImplementTimeoutMs;
  const httpModule = options.httpModule || http;
  const services = options.services;
  const artifacts = options.artifacts;
  const reviews = options.reviews;
  const mode = options.mode === MODE.build || options.mode === MODE.plan || options.mode === MODE.review
    ? options.mode : planModeOf(env);
  const pending = new Set();
  let closed = false;

  const registerRequest = (request) => {
    pending.add(request);
    request.once('close', () => pending.delete(request));
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const request of pending) {
      try {
        request.destroy(new PlanShimError('stdio_closed', 'stdio closed'));
      } catch {
        // The request is already gone.
      }
    }
    pending.clear();
  };
  const server = {
    get closed() {
      return closed;
    },
    handleMessage: (message) =>
      handleMessage(message, { env, timeoutMs, serviceWriteTimeoutMs, reviewTimeoutMs,
        dshImplementTimeoutMs, httpModule, registerRequest, services, artifacts, reviews, mode }),
    handleLine: async (line) => {
      const value = String(line == null ? '' : line);
      if (value.trim() === '') return null;
      let message;
      try {
        message = JSON.parse(value);
      } catch {
        return rpcError(null, -32700, PUBLIC_ERRORS.parse_error);
      }
      return server.handleMessage(message);
    },
    close,
  };
  return server;
}

function runStdio(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const env = options.env || process.env;
  // The review runner hands its helper transport budget out of band in `MCP_TOOL_TIMEOUT`; only a
  // bounded positive number is accepted, and an explicit in-process option still wins. This keeps
  // the reviewer's helper calls on the caller's own budget instead of the shim's fixed default.
  const fromEnv = Number(env ? env[MCP_TOOL_TIMEOUT_ENV] : NaN);
  const configuredTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout
    : Number.isFinite(fromEnv) && fromEnv > 0 ? Math.min(Math.floor(fromEnv), MCP_TOOL_TIMEOUT_MAX_MS)
      : DEFAULT_TIMEOUT_MS;
  const server = createPlanMcpServer({ ...options, env, timeoutMs });
  const write = (response) => {
    if (!server.closed && response) output.write(`${JSON.stringify(response)}\n`);
  };
  const rl = readline.createInterface({ input, terminal: false, crlfDelay: Infinity });
  rl.on('line', (line) => {
    server.handleLine(line).then(write, () => write(rpcError(null, -32603, PUBLIC_ERRORS.transport)));
  });
  rl.on('close', () => server.close());
  input.once('end', () => server.close());
  input.once('close', () => server.close());
  return server;
}

if (require.main === module) runStdio();

module.exports = {
  AGY_RESEARCH,
  FLASH_INSPECT,
  SERVICE_READ,
  SERVICE_WRITE,
  DSH_IMPLEMENT,
  OPEN_ARTIFACT,
  CLAUDE_REVIEW,
  TOOL_NAMES,
  BUILD_TOOL_NAMES,
  MODE_REVIEW: MODE.review,
  MODE_ENV: SEAM_ENV.mode,
  MCP_TOOL_TIMEOUT_ENV,
  planModeOf,
  toolNamesFor,
  REVIEW_TOOL_NAMES,
  REVIEW_ARGUMENT_KEYS,
  TOOL_DEFINITIONS: toolDefinitions(),
  PROMPT_LIMIT,
  RESPONSE_LIMIT,
  DEFAULT_TIMEOUT_MS,
  SERVICE_WRITE_TIMEOUT_MS: PLANNING_TOOLS.service_write.transportMs,
  CLAUDE_REVIEW_TIMEOUT_MS: PLANNING_TOOLS.claude_review.transportMs,
  transportTimeoutFor,
  PLAN_PATH: SEAM_PATH,
  PlanShimError,
  PUBLIC_ERRORS,
  reviewDefinition,
  toolDefinitions,
  validatePlanUrl,
  configuredTarget,
  validateToolArguments,
  postPlanningTool,
  createPlanMcpServer,
  runStdio,
};
