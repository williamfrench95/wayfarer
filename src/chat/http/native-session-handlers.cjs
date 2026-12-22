'use strict';

const { ChatError } = require('../core/errors.cjs');
const { nativeHandlesOf } = require('../core/native-handles.cjs');
const { nativeLimit, nativeProvider } = require('./io.cjs');

/**
 * The read-only catalog of sessions the provider CLIs keep. A chat is linked, never copied, and a
 * provider that cannot be read answers `available: false` instead of an empty list that would look
 * like "this provider has no sessions".
 */
class NativeSessionHandlers {
  constructor({ nativeHistory, sessions }) {
    this.nativeHistory = nativeHistory;
    this.sessions = sessions;
  }

  /** Adds the chat a native session is linked to, read from the chats' own state only. */
  #linker() {
    const links = new Map();
    for (const session of this.sessions.state.sessions) {
      for (const [provider, handle] of Object.entries(nativeHandlesOf(session.nativeSessions))) {
        links.set(`${provider}:${handle.id}`, session.id);
      }
    }
    return session => ({ ...session, linkedSessionId: links.get(`${session.provider}:${session.id}`) || null });
  }

  async list({ url }) {
    const provider = nativeProvider(url);
    const limit = nativeLimit(url);
    const view = await this.nativeHistory.list(provider, {
      cursor: url.searchParams.get('cursor'),
      // Internal/child native sessions are only listed when the caller asks explicitly.
      includeInternal: url.searchParams.get('includeInternal') === 'true',
      ...(limit ? { limit } : {}) });
    return { status: 200, body: { provider: view.provider, source: view.source, available: view.available,
      sessions: view.sessions.map(this.#linker()), nextCursor: view.nextCursor,
      ...(view.error ? { error: view.error } : {}) } };
  }

  async read({ params }) {
    const view = await this.nativeHistory.read(params.nativeProvider, params.nativeId);
    if (view.error?.code === 'native_not_found') throw new ChatError(404, 'native_not_found', 'Unknown native session.');
    return { status: 200, body: { provider: view.provider, source: view.source, available: view.available,
      session: view.session ? this.#linker()(view.session) : null, truncated: view.truncated === true,
      ...(view.error ? { error: view.error } : {}) } };
  }
}

module.exports = { NativeSessionHandlers };
