'use strict';

const crypto = require('node:crypto');
const { publicAttemptEntry } = require('../core/activity.cjs');
const { ChatError } = require('../core/errors.cjs');
const { DEFAULT_TITLE, INTERACTION_LIMIT, TEXT_LIMIT } = require('../core/limits.cjs');
const { childIdentityOf, publicInteraction, publicSessionSummary } = require('../core/session-views.cjs');
const { isUuid } = require('../core/values.cjs');
const { historyLimit } = require('./io.cjs');

const ok = body => ({ status: 200, body });
const newestFirst = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);

/** Reading and editing stored chats. Nothing here starts a turn. */
class SessionHandlers {
  constructor({ sessions, live, presenter, sessionSettings, prompts, capabilityReport, installationContext, worktree }) {
    this.sessions = sessions;
    this.live = live;
    this.presenter = presenter;
    this.sessionSettings = sessionSettings;
    this.prompts = prompts;
    this.capabilityReport = capabilityReport;
    this.installationContext = installationContext;
    this.worktree = worktree;
  }

  list() {
    return ok({ sessions: [...this.sessions.state.sessions].sort(newestFirst).map(publicSessionSummary),
      capabilities: this.capabilityReport.describe(),
      ...(this.installationContext ? { workspace: { kind: this.installationContext.kind,
        path: this.worktree, selection: 'launch-default', projectGroupsSelectWorkspace: true } } : {}) });
  }

  async create({ json }) {
    const metadata = this.sessionSettings.metadata(await json());
    // A new UI call carries a mode or a project and defaults to the read-only Plan mode; a
    // legacy call carries neither and keeps the version-1 session shape untouched.
    const session = { id: crypto.randomUUID(), title: DEFAULT_TITLE, updatedAt: Date.now(), messages: [],
      activeTurn: null, mode: metadata.mode || (metadata.projectId ? 'plan' : null),
      projectId: metadata.projectId, parentSessionId: null, archived: false, pinned: false, interactions: [] };
    this.sessions.admit(session);
    await this.sessions.save();
    return ok({ session: this.presenter.session(session) });
  }

  detail({ params, url }) {
    const session = this.sessions.requireSession(params.sessionId);
    // A request still being persisted is not published: reads only ever see what the store owns.
    const interactions = (session.interactions || []).filter(interaction => !this.live.publishing.has(interaction.id));
    return ok({ session: this.presenter.session(session, historyLimit(url)),
      // What the next turn's prompt would carry: counts, the character budget and the unit only.
      context: this.prompts.contextMetadataOf(session),
      interactions: interactions.slice(-INTERACTION_LIMIT).map(publicInteraction),
      pendingInteractions: interactions.filter(interaction => interaction.status === 'pending').map(publicInteraction),
      partialText: session.activeTurn?.partialText ? session.activeTurn.partialText.slice(0, TEXT_LIMIT) : null,
      storeError: this.sessions.fault() });
  }

  async patch({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    return ok(await this.sessionSettings.patch(session, await json()));
  }

  /** Only linked child chats: a session that merely shares a project id is never a child. */
  children({ params }) {
    const parent = this.sessions.requireSession(params.sessionId);
    return ok({ children: this.sessions.state.sessions
      .filter(session => session.parentSessionId === parent.id && session.relation === 'subagent')
      .sort(newestFirst)
      // Only this route adds the identity, so every other session shape stays as it was.
      .map(child => ({ ...publicSessionSummary(child), ...childIdentityOf(child) })) });
  }

  async clear({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    await json();
    this.#requireIdle(session);
    session.messages = [];
    // An empty transcript means a child's recorded context size is zero, not a stale claim.
    if (Number.isInteger(session.contextMessageCount)) session.contextMessageCount = 0;
    session.title = DEFAULT_TITLE;
    // Every recorded watermark is unusable now, so the link to the native session goes with it.
    session.nativeSessions = {};
    session.updatedAt = Date.now();
    await this.sessions.save();
    return ok({ session: this.presenter.session(session), storeError: this.sessions.fault() });
  }

  /** Clone everything up to one message into a new chat; the source keeps its full history. */
  async branch({ params, json }) {
    const session = this.sessions.requireSession(params.sessionId);
    const { messageId } = await json();
    this.#requireIdle(session);
    const index = session.messages.findIndex(message => message.id === messageId);
    if (!isUuid(messageId) || index < 0) throw new ChatError(404, 'message_not_found', 'Unknown message.');
    const branch = { id: crypto.randomUUID(), title: session.title, updatedAt: Date.now(), activeTurn: null,
      mode: session.mode, projectId: session.projectId, parentSessionId: session.id,
      archived: false, pinned: false, interactions: [],
      // The source's native link and handoff pause belong to the source alone.
      nativeSessions: {}, nativeControl: 'dashboard',
      messages: session.messages.slice(0, index + 1).map(message => ({ ...message,
        trajectory: (message.trajectory || []).map(publicAttemptEntry) })) };
    this.sessions.admit(branch);
    await this.sessions.save();
    return ok({ session: this.presenter.session(branch), storeError: this.sessions.fault() });
  }

  #requireIdle(session) {
    if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before changing history.');
  }
}

module.exports = { SessionHandlers };
