'use strict';

const crypto = require('node:crypto');
const projectExecution = require('../../workspace/cockpit-project-execution.cjs');
const { ChatError } = require('../core/errors.cjs');
const { PROJECT_LIMIT, PROJECT_NAME_LIMIT } = require('../core/limits.cjs');
const { publicProject } = require('../core/session-views.cjs');
const { textOf } = require('../core/values.cjs');

const ok = body => ({ status: 200, body });

/** Projects group chats; their development access is what grants a chat a workspace to build in. */
class ProjectHandlers {
  constructor({ sessions, projects, writer, protectedRoots }) {
    this.sessions = sessions;
    this.projects = projects;
    this.writer = writer;
    this.scopeOptions = { protectedRoots };
  }

  list() { return ok({ projects: this.sessions.state.projects.map(publicProject) }); }

  async create({ json }) {
    const name = textOf((await json()).name, PROJECT_NAME_LIMIT);
    const { projects } = this.sessions.state;
    if (!name) throw new ChatError(400, 'project_name_required', `A project name of 1 to ${PROJECT_NAME_LIMIT} characters is required.`);
    if (projects.some(project => project.name.toLowerCase() === name.toLowerCase())) {
      throw new ChatError(409, 'project_name_taken', 'A project with that name already exists.');
    }
    if (projects.length >= PROJECT_LIMIT) throw new ChatError(409, 'project_limit', `At most ${PROJECT_LIMIT} projects are kept.`);
    const now = Date.now();
    const project = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
    projects.unshift(project);
    await this.sessions.save();
    return ok({ project: publicProject(project) });
  }

  readAccess({ params }) { return ok({ execution: this.#project(params.projectId).execution || null }); }

  saveAccess(request) {
    return this.#updateAccess(request, body => {
      if (body.revoke === true && Object.keys(body).length === 1) return null;
      return body.workspacePaths ? projectExecution.fromPaths(body, this.scopeOptions)
        : projectExecution.validate(body, this.scopeOptions);
    });
  }

  provisionWorkspace(request) {
    return this.#updateAccess(request, (body, project) =>
      projectExecution.provision(project.execution, body, this.scopeOptions));
  }

  #project(id) {
    const project = this.sessions.projectById(id);
    if (!project) throw new ChatError(404, 'project_not_found', 'Project not found.');
    return project;
  }

  /** True while any turn, or a writer that outlived its turn, still works inside the project. */
  #isBusy(projectId) {
    const { sessions } = this.sessions.state;
    const { holder } = this.writer;
    return this.projects.updating.has(projectId)
      || sessions.some(session => session.projectId === projectId && session.activeTurn)
      || (holder && sessions.some(session => session.id === holder && session.projectId === projectId));
  }

  async #updateAccess({ params: { projectId }, json }, configure) {
    const project = this.#project(projectId);
    if (this.#isBusy(projectId)) throw new ChatError(409, 'project_busy', "Finish this project's active turns before changing development access.");
    this.projects.updating.add(projectId);
    try {
      const body = await json();
      let execution;
      try { execution = configure(body, project); }
      catch (error) { throw new ChatError(400, 'project_scope_invalid', error.message); }
      const before = { execution: project.execution, updatedAt: project.updatedAt };
      Object.assign(project, { execution, updatedAt: Date.now() });
      try { await this.sessions.save(); } catch (error) { Object.assign(project, before); throw error; }
      return ok({ execution });
    } finally { this.projects.updating.delete(projectId); }
  }
}

module.exports = { ProjectHandlers };
