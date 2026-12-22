'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createCockpitChat } = require('../../chat/cockpit-chat.cjs');
const { createAnthropicRoute } = require('../cockpit-anthropic-route.cjs');
const { createAgentRoute } = require('../cockpit-model-agents.cjs');
const { secureEqual } = require('../proxy/request.cjs');

const DEFAULT_PORT = 4000;
const AGENT_TURN_MS = 30 * 60 * 1000;
const STATE_DIRECTORY = '.selective-bridge-state';

/**
 * Authorize a chat request by the per-process token. Anything that is not a read must also carry
 * the exact same origin; a read may omit Origin, but one that is present and wrong is refused.
 */
function chatAuthorizer(secret) {
  return (req, level) => {
    if (!secureEqual(req.headers['x-dashboard-token'], secret)) return false;
    const sameOrigin = req.headers.origin === 'http://' + (req.headers.host || '');
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (!readOnly || level === 'write') return sameOrigin;
    return !req.headers.origin || sameOrigin;
  };
}

/**
 * The worktree chat runs in, or null when it must not be mounted. Chat never runs in the protected
 * ecosystem root, and needs either a verified installation or a real git worktree. Only options from
 * the launcher are read here, so no request, header, cwd or environment value can choose the path.
 */
function chatWorktreeFor({ chatInstallationContext, chatWorktree, resourceStateRoot, ecosystemRoot }) {
  const stateRoot = resourceStateRoot ? path.resolve(resourceStateRoot) : null;
  const beside = stateRoot && path.basename(stateRoot) === STATE_DIRECTORY ? path.dirname(stateRoot) : stateRoot;
  const worktree = chatInstallationContext ? chatInstallationContext.workspace
    : chatWorktree ? path.resolve(chatWorktree) : beside;
  if (!worktree || (ecosystemRoot && worktree === path.resolve(ecosystemRoot))) return null;
  return chatInstallationContext || fs.existsSync(path.join(worktree, '.git')) ? worktree : null;
}

function createChat(worktree, { options, secret, resources }) {
  const protectedRoot = options.ecosystemRoot ? path.resolve(options.ecosystemRoot) : null;
  return createCockpitChat({
    stateRoot: options.resourceStateRoot ? path.resolve(options.resourceStateRoot) : null,
    worktree,
    getResources: resources.current,
    authorize: chatAuthorizer(secret),
    // A launcher or a test may replace the runners, so the question and approval flow can be
    // exercised without reaching a provider. The authorizer above still gates every chat route.
    interactiveRunners: options.chatInteractiveRunners,
    runners: options.chatRunners,
    memory: options.chatMemory,
    memoryContext: options.chatMemoryContext === true,
    installationContext: options.chatInstallationContext,
    executionProfile: options.chatExecutionProfile || (options.chatInteractiveRunners ? 'restricted' : 'native'),
    readRoots: options.chatReadRoots || [protectedRoot ? path.dirname(protectedRoot) : worktree],
    protectedRoots: options.chatProtectedRoots || (protectedRoot ? [protectedRoot] : []),
    // The chat backend has already normalized this usage; the reader prices and persists it.
    onUsage: event => resources.post({ type: 'usage', ...event }),
  });
}

/**
 * Mount the chat backend and the two routes that expose it as a model: one for Codex, one for
 * Claude Code. All three are null when chat is not mounted, and the proxy then intercepts nothing.
 */
function mountChat({ options, secret, resources }) {
  const worktree = chatWorktreeFor(options);
  if (!worktree) return { chat: null, agentRoute: null, anthropicRoute: null };
  const chat = createChat(worktree, { options, secret, resources });
  const agentRoute = createAgentRoute({ chat, token: secret, host: '127.0.0.1:' + (options.port || DEFAULT_PORT),
    timeoutMs: options.agentTurnTimeoutMs || AGENT_TURN_MS });
  const anthropicRoute = createAnthropicRoute({ driver: agentRoute.driver, target: options.anthropicTarget });
  return { chat, agentRoute, anthropicRoute };
}

module.exports = { mountChat };
