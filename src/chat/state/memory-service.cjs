'use strict';

const path = require('node:path');
const { createContextCompiler } = require('../cockpit-context-compiler.cjs');
const { createMemoryLedger } = require('../cockpit-memory.cjs');
const { recentMessages } = require('../core/history.cjs');
const { DEFAULT_MEMORY_TOKENS, MEMORY_FILE_NAME, MEMORY_OMISSION_SAMPLE } = require('../core/limits.cjs');

/**
 * One memory ledger and one context compiler per chat. The ledger lives beside the chat's own state
 * file, never inside the worktree, and a failure to open it is a named unavailable state: a chat
 * never depends on its memory. Nothing enters the ledger without an explicit user request.
 */
class MemoryService {
  closed = false;
  detail = null;
  ledger = null;
  compiler = null;

  /**
   * `contextEnabled` is an explicit opt-in: the memory metadata is always recorded for the
   * inspector, but the envelope only joins a provider prompt when this deployment asks for it.
   */
  constructor({ stateRoot, enabled, ledger, dbPath, maxTokens, contextEnabled,
    createLedger = createMemoryLedger, createCompiler = createContextCompiler }) {
    this.defaultPath = path.join(stateRoot, MEMORY_FILE_NAME);
    this.maxTokens = Number.isFinite(maxTokens) && maxTokens > 0
      ? Math.max(1, Math.floor(maxTokens)) : DEFAULT_MEMORY_TOKENS;
    this.contextEnabled = contextEnabled;
    if (!enabled) {
      this.ledger = ledger;
      this.detail = 'memory_disabled';
      return;
    }
    this.#open(ledger, { dbPath: dbPath == null ? this.defaultPath : String(dbPath), createLedger, createCompiler });
  }

  #open(injected, { dbPath, createLedger, createCompiler }) {
    let created = null;
    try {
      this.ledger = injected || (created = createLedger({ dbPath }));
      this.compiler = createCompiler({ ledger: this.ledger });
    } catch {
      // A ledger created here and then abandoned half-wired is closed again, so a failed
      // compiler load never leaks a file handle; memory simply reads unavailable.
      if (created) { try { created.close(); } catch { /* already gone */ } }
      this.ledger = null;
      this.detail = 'memory_unavailable';
    }
  }

  get available() { return !!(this.ledger && !this.closed); }

  publicState() {
    return {
      available: this.available,
      ...(this.detail ? { code: this.detail } : {}),
      ...(this.available ? { path: this.defaultPath } : {}),
      compiler: !!(this.compiler && !this.closed),
      maxTokens: this.maxTokens,
    };
  }

  /**
   * The compiled envelope one turn carries. Every reported field is content-free: the ids that
   * travelled, the estimated tokens and the reasons a candidate was refused.
   */
  bundleFor(session, plan, query, { includeRecent = false } = {}) {
    if (!this.available || !this.compiler) return { available: false, code: this.detail || 'memory_unavailable' };
    try {
      const compiled = this.compiler.compile({
        query,
        maxTokens: this.maxTokens,
        projectId: session.projectId || null,
        sessionId: session.id,
        provider: plan.provider || null,
        recentMessages: includeRecent ? recentMessages(session) : [],
      });
      return { available: true, memoryIds: compiled.memoryIds, estimatedTokens: compiled.estimatedTokens,
        maxTokens: compiled.maxTokens,
        sections: compiled.sections.map(({ id, included, tokens }) => ({ id, included, tokens })),
        omitted: compiled.omissions.length,
        omissions: compiled.omissions.slice(0, MEMORY_OMISSION_SAMPLE).map(entry => ({
          kind: entry.kind || null, memoryId: entry.memoryId || null, section: entry.section || null,
          reason: entry.reason || null })),
        text: compiled.text };
    } catch (error) {
      // An unusable ledger degrades to memory unavailable for this turn while the turn itself
      // proceeds exactly as it would without memory.
      return { available: false, code: (error && error.code) ? String(error.code) : 'memory_unavailable' };
    }
  }

  /** What a turn records about its bundle, or null when it ran without a memory store. */
  metadataOrNull(bundle) {
    if (!bundle?.available) return null;
    return { available: true, code: bundle.code || null,
      memoryIds: Array.isArray(bundle.memoryIds) ? bundle.memoryIds.slice() : [],
      estimatedTokens: Number.isFinite(bundle.estimatedTokens) ? bundle.estimatedTokens : 0,
      maxTokens: Number.isFinite(bundle.maxTokens) ? bundle.maxTokens : this.maxTokens,
      sections: Array.isArray(bundle.sections) ? bundle.sections : [],
      omitted: Number.isFinite(bundle.omitted) ? bundle.omitted : 0,
      omissions: Array.isArray(bundle.omissions) ? bundle.omissions : [] };
  }

  /** The envelope goes in front of the provider prompt, for this turn only. */
  prepend(bundle, prompt) {
    return this.contextEnabled && bundle.available && bundle.text ? bundle.text + '\n\n' + prompt : prompt;
  }

  /** Close the ledger exactly once; every later request answers memory_unavailable. */
  close() {
    if (!this.available) return;
    this.closed = true;
    try { this.ledger.close(); } catch { /* the ledger is already gone */ }
  }
}

module.exports = { MemoryService };
