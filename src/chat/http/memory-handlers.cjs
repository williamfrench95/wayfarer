'use strict';

const { ChatError } = require('../core/errors.cjs');
const { MEMORY_PROPOSAL_STATUSES, MEMORY_PROVIDERS, MEMORY_SCOPES } = require('../core/limits.cjs');
const { isUuid, textOf } = require('../core/values.cjs');
const { memoryErrorOf, memorySearchPlan, publicMemory, publicProposal } = require('./memory-requests.cjs');

const optional = value => (value === undefined || value === null || value === '' ? null : value);
const ownerFilter = ({ projectId, sessionId }) => ({
  ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}) });

function requiredId(body) {
  const memoryId = textOf(body.memoryId, 200);
  if (!memoryId) throw new ChatError(400, 'memory_id_required', 'A memoryId is required.');
  return memoryId;
}

/** Who and what a written memory is about. Every id must name something this chat knows. */
function memoryTargetOf(body, { projects, sessions }) {
  const scope = typeof body.scope === 'string' ? body.scope : null;
  if (scope === null || !MEMORY_SCOPES.has(scope)) {
    throw new ChatError(400, 'memory_scope_invalid', 'scope must be one of ' + [...MEMORY_SCOPES].join(', ') + '.');
  }
  const provider = optional(body.provider) === null ? null : String(body.provider);
  if (provider !== null && !MEMORY_PROVIDERS.has(provider)) throw new ChatError(400, 'memory_provider_invalid', 'Unknown memory provider.');
  const projectId = optional(body.projectId);
  if (projectId !== null && !isUuid(projectId)) throw new ChatError(400, 'memory_project_invalid', 'projectId must be a project UUID.');
  if (projectId !== null && !projects.some(project => project.id === projectId)) {
    throw new ChatError(404, 'memory_project_unknown', 'Unknown project.');
  }
  const sessionId = optional(body.sessionId);
  if (sessionId !== null && !isUuid(sessionId)) throw new ChatError(400, 'memory_session_invalid', 'sessionId must be a session UUID.');
  if (sessionId !== null && !sessions.some(session => session.id === sessionId)) {
    throw new ChatError(404, 'memory_session_unknown', 'Unknown session.');
  }
  if (scope === 'project_fact' && projectId === null) throw new ChatError(400, 'memory_project_required', 'A project fact needs a projectId.');
  if (scope === 'session_state' && sessionId === null) throw new ChatError(400, 'memory_session_required', 'Session state needs a sessionId.');
  if (scope === 'provider_resume' && provider === null) throw new ChatError(400, 'memory_provider_required', 'A provider resume point needs a provider.');
  return { scope, projectId, sessionId, provider };
}

/**
 * The memory API: every write is an explicit user action and every response is bounded. A missing
 * ledger is answered with memory_unavailable, never with an empty list that looks like an empty store.
 */
class MemoryHandlers {
  constructor({ memory, sessions }) {
    this.memory = memory;
    this.sessions = sessions;
  }

  async #answer(run) {
    if (!this.memory.available) throw new ChatError(503, 'memory_unavailable', 'The cockpit memory ledger is unavailable.');
    try {
      const body = await run(this.memory.ledger);
      return { status: 200, body: { memory: this.memory.publicState(), ...body } };
    } catch (error) { throw memoryErrorOf(error); }
  }

  snapshot() { return this.#answer(ledger => ({ snapshot: ledger.snapshot() })); }

  /** A named query searches; without one the newest memories of one scope, or of every scope. */
  list({ url }) {
    return this.#answer(ledger => {
      const plan = memorySearchPlan(url);
      const query = textOf(url.searchParams.get('query'), 512) || '.';
      const scopes = plan.scope === null ? [...MEMORY_SCOPES] : [plan.scope];
      const rows = scopes.flatMap(scope => ledger.search({ query, scopes: [scope], limit: plan.limit, ...ownerFilter(plan) }));
      return { memories: rows.slice(0, plan.limit).map(publicMemory) };
    });
  }

  search({ url }) {
    return this.#answer(ledger => {
      const plan = memorySearchPlan(url);
      const query = textOf(url.searchParams.get('query'), 512);
      if (!query) throw new ChatError(400, 'memory_query_required', 'A query of 1 to 512 characters is required.');
      const rows = ledger.search({ query, scopes: plan.scope ? [plan.scope] : [...MEMORY_SCOPES],
        limit: plan.limit, ...ownerFilter(plan) });
      return { query, matches: rows.length, memories: rows.map(publicMemory) };
    });
  }

  proposals({ url }) {
    return this.#answer(ledger => {
      const status = url.searchParams.get('status');
      if (status !== null && !MEMORY_PROPOSAL_STATUSES.has(status)) throw new ChatError(400, 'memory_status_invalid', 'Unknown proposal status.');
      const plan = memorySearchPlan(url);
      const rows = ledger.listProposals({ ...(status ? { status } : {}), ...(plan.scope ? { scope: plan.scope } : {}),
        limit: plan.limit, ...ownerFilter(plan) });
      return { proposals: rows.map(publicProposal) };
    });
  }

  remember({ json }) {
    return this.#answer(async ledger => {
      const body = await json();
      const row = ledger.remember({ ...memoryTargetOf(body, this.sessions.state), content: body.content,
        source: 'user', confidence: 1, userConfirmed: true });
      return { memoryId: row.id, record: publicMemory(row) };
    });
  }

  propose({ json }) {
    return this.#answer(async ledger => {
      const body = await json();
      const target = memoryTargetOf(body, this.sessions.state);
      const memoryId = optional(body.memoryId);
      const proposal = ledger.propose({ ...target, content: body.content,
        source: textOf(body.source, 200) || 'user', confidence: Number.isFinite(body.confidence) ? body.confidence : 0.5,
        userConfirmed: body.userConfirmed === true, note: textOf(body.note, 1000),
        memoryId: memoryId === null ? null : String(memoryId) });
      return { proposal: publicProposal(proposal) };
    });
  }

  #review({ json }, decide) {
    return this.#answer(async ledger => {
      const body = await json();
      return decide(ledger, requiredId(body), { reviewer: 'user', note: textOf(body.note, 1000) });
    });
  }

  accept(request) {
    return this.#review(request, (ledger, id, review) => {
      const { proposal, memory } = ledger.acceptProposal(id, review);
      return { accepted: true, proposal: publicProposal(proposal), record: publicMemory(memory) };
    });
  }

  reject(request) {
    return this.#review(request, (ledger, id, review) =>
      ({ accepted: false, proposal: publicProposal(ledger.rejectProposal(id, review)) }));
  }

  forget({ json }) {
    return this.#answer(async ledger => {
      const body = await json();
      const row = ledger.forget(requiredId(body), textOf(body.reason, 200) || 'user forgot');
      return { memoryId: row.id, record: publicMemory(row) };
    });
  }
}

module.exports = { MemoryHandlers };
