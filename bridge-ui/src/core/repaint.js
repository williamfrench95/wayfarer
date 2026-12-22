// Lets any module ask for a repaint without importing the views.

/* Views import actions, because a button calls one; an action that imported a
   view back would close an import cycle. main.js registers the views here
   once, before anything runs. */
const views = {};

export function registerViews(painters) {
  Object.assign(views, painters);
}

export const render = (...args) => views.render(...args);
export const renderThread = (...args) => views.renderThread(...args);
export const renderComposer = (...args) => views.renderComposer(...args);
export const renderActions = (...args) => views.renderActions(...args);
export const renderSessions = (...args) => views.renderSessions(...args);
export const renderNativeLibrary = (...args) => views.renderNativeLibrary(...args);
export const renderWorkers = (...args) => views.renderWorkers(...args);
export const renderDelegateControls = (...args) => views.renderDelegateControls(...args);
export const renderMemory = (...args) => views.renderMemory(...args);
export const renderMemoryForm = (...args) => views.renderMemoryForm(...args);
export const renderProjects = (...args) => views.renderProjects(...args);
export const renderCrumb = (...args) => views.renderCrumb(...args);
export const renderNativeSessions = (...args) => views.renderNativeSessions(...args);
