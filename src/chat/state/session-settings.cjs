'use strict';

const { ChatError } = require('../core/errors.cjs');
const { MODES, TITLE_LIMIT } = require('../core/limits.cjs');
const { isUuid, textOf } = require('../core/values.cjs');

class SessionSettings {
  constructor({ sessions, projects, presenter }) {
    this.sessions = sessions;
    this.projects = projects;
    this.presenter = presenter;
  }

  /** Validate the project/mode metadata shared by session creation and the PATCH endpoint. */
  metadata(body) {
    const rawMode = body.mode === undefined || body.mode === null ? null : String(body.mode).trim().toLowerCase();
    if (rawMode !== null && !MODES.has(rawMode)) throw new ChatError(400, 'mode_unknown', 'Mode must be plan or build.');
    const rawProject = body.projectId === undefined || body.projectId === null || body.projectId === '' ? null : body.projectId;
    if (rawProject !== null && !isUuid(rawProject)) throw new ChatError(400, 'project_invalid', 'projectId must be a project UUID.');
    if (rawProject !== null && !this.sessions.projectById(rawProject)) throw new ChatError(404, 'project_not_found', 'Unknown project.');
    return { mode: rawMode, projectId: rawProject };
  }

  /** Session metadata is validated completely before a single field is applied, or half-saved. */
  async patch(session, patch) {
    const known = ['title', 'projectId', 'workspaceId', 'mode', 'archived', 'pinned'];
    const fields = Object.keys(patch);
    if (!fields.length) throw new ChatError(400, 'patch_invalid', `Accepted session fields: ${known.join(', ')}.`);
    const unknown = fields.find(field => !known.includes(field));
    if (unknown) throw new ChatError(400, 'patch_invalid', `Unknown session field: ${unknown.slice(0, 40)}.`);
    const next = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      const title = textOf(patch.title, TITLE_LIMIT);
      if (!title) throw new ChatError(400, 'title_invalid', `A title of 1 to ${TITLE_LIMIT} characters is required.`);
      next.title = title;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'projectId')) {
      const projectId = this.metadata({ projectId: patch.projectId }).projectId;
      /* Re-sending the project the chat already belongs to is not a move, so a no-op keeps
         working while a turn runs; an actual move would re-file a chat whose provider is
         still writing into it, so it is refused before any field is applied. */
      if (session.activeTurn && projectId !== (session.projectId || null)) {
        throw new ChatError(409, 'chat_busy', 'Finish the active turn before moving the chat to another project.');
      }
      next.projectId = projectId;
      if (projectId !== session.projectId) next.workspaceId = null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'mode')) {
      if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before changing the mode.');
      next.mode = this.metadata({ mode: patch.mode }).mode;
    }
    if (Object.hasOwn(patch, 'workspaceId')) {
      if (session.activeTurn) throw new ChatError(409, 'chat_busy', 'Finish the active turn before changing its workspace.');
      const selected = this.projects.executionFor({ ...session, ...next }, patch.mode || session.mode || 'plan', patch.workspaceId);
      if (!selected) throw new ChatError(400, 'workspace_unconfigured', 'Configure project access first.');
      next.workspaceId = selected.workspace.id;
    }
    for (const flag of ['archived', 'pinned']) {
      if (!Object.prototype.hasOwnProperty.call(patch, flag)) continue;
      if (typeof patch[flag] !== 'boolean') throw new ChatError(400, 'flag_invalid', `${flag} must be true or false.`);
      next[flag] = patch[flag];
    }
    Object.assign(session, next);
    session.updatedAt = Date.now();
    await this.sessions.save();
    return { session: this.presenter.session(session), storeError: this.sessions.fault() };
  }
}

module.exports = { SessionSettings };
