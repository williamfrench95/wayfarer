'use strict';

// Reading the version-1 JSON store from disk.

const fs = require('node:fs');

/**
 * Read the persisted chat store before anything can write to it. Only a file that does not exist is
 * an empty store: every write replaces the whole file, so treating a locked, truncated or
 * hand-edited one as empty would erase the history it still holds. Any other fault refuses to start
 * and leaves the file untouched.
 */
function readChatStore(file) {
  const refuse = (code, reason, cause) => {
    throw Object.assign(new Error(`The chat history at ${file} ${reason}. It was left unchanged; `
      + 'repair it or move it aside, then start again.', { cause }), { code });
  };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { sessions: [], projects: [] };
    refuse('chat_store_unreadable', `could not be read (${error.code || 'unknown error'})`, error);
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (error) { refuse('chat_store_corrupt', 'is not valid JSON', error); }
  if (!parsed || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.projects ?? [])) {
    refuse('chat_store_corrupt', 'does not have the expected shape');
  }
  return { ...parsed, projects: parsed.projects ?? [] };
}

module.exports = { readChatStore };
