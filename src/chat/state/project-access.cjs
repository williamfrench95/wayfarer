'use strict';

const projectExecution = require('../../workspace/cockpit-project-execution.cjs');
const { ChatError } = require('../core/errors.cjs');

/** Which workspace and policy a session's project grants it, and which projects are being changed. */
class ProjectAccess {
  updating = new Set(); // project ids whose development access is being saved

  constructor({ sessions, protectedRoots }) {
    this.sessions = sessions;
    this.protectedRoots = protectedRoots;
  }

  executionFor(session, mode, workspaceId) {
    if (this.updating.has(session?.projectId)) throw new ChatError(409, 'project_busy', 'Project access is being saved; retry after it completes.');
    const project = session?.projectId && this.sessions.projectById(session.projectId);
    if (!project?.execution) {
      if (workspaceId) throw new ChatError(400, 'workspace_unconfigured', 'Configure project development access before selecting a workspace.');
      return null;
    }
    try {
      return projectExecution.resolve(project.execution, workspaceId || session.workspaceId, mode,
        { protectedRoots: this.protectedRoots });
    } catch (error) { throw new ChatError(409, 'project_scope_invalid', error.message); }
  }
}

module.exports = { ProjectAccess };
