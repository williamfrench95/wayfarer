/* Wayfarer conversation surface.
   Transport contract (the backend owns these routes; the UI follows them):
     GET    {base}/sessions                     -> {sessions:[{id,title,updatedAt,projectId?,archived?,pinned?,mode?,pending?}],capabilities:{...},projects?}
     POST   {base}/sessions                     body {title?,projectId?}          -> {session}
     GET    {base}/sessions/:id?limit=n         -> {session:{id,title,messages,activeTurn|turn,mode?,projectId?,pinned?,archived?},
                                                    pendingInteractions:[...],partialText,interactions:[...],storeError?}
     PATCH  {base}/sessions/:id                 body {title?,projectId?,pinned?,archived?,mode?} -> {session}
     POST   {base}/sessions/:id/turns           body {text,provider,model,mode,effort?,allowEdits?} -> 202 {turnId,sessionId}
     POST   {base}/sessions/:id/cancel          -> {session}
     POST   {base}/sessions/:id/branch          body {messageId}                   -> {session}
     POST   {base}/sessions/:id/clear           -> {session}
     POST   {base}/sessions/:id/interactions/:iid body {answers?|decision?}        -> {interaction,storeError?}
     GET    {base}/projects                     -> {projects:[{id,name}]}
     POST   {base}/projects                     body {name}                        -> {project}
   Every request, including every GET, carries x-dashboard-token; writes are
   same-origin so the browser sends Origin itself. The token is read from the
   templated <meta name="dashboard-token" content="__NONCE__"> element and is
   never written to storage, a log line, the DOM or an error message.
   Nothing here uses innerHTML and nothing auto-answers a server question.
   The session envelope is the contract: pendingInteractions and partialText are
   siblings of session on the detail/poll payload, and a question answer is an
   object keyed by question id whose values are the labels the backend declared
   (a string for a single choice, an array for multiSelect). */

import { boot } from './app/boot.js';
import { render } from './app/render.js';
import { wireControls } from './app/wiring.js';
import { renderComposer } from './composer/composer.js';
import { el } from './core/elements.js';
import { registerViews } from './core/repaint.js';
import { renderActions, renderCrumb } from './header/header.js';
import { mountQuestionDock } from './interactions/dock.js';
import { renderMemory, renderMemoryForm } from './memory/view.js';
import { renderNativeSessions } from './native/handoff.js';
import { renderNativeLibrary } from './native/library.js';
import { renderProjects } from './projects/projects.js';
import { renderSessions } from './sidebar/sessions.js';
import { renderThread } from './thread/render.js';
import { renderDelegateControls, renderWorkers } from './workers/panel.js';

registerViews({
  render, renderThread, renderComposer, renderActions, renderSessions, renderNativeLibrary,
  renderWorkers, renderDelegateControls, renderMemory, renderMemoryForm, renderProjects, renderCrumb,
  renderNativeSessions
});

/* Without a transcript and a text box there is nothing to drive. */
if (el.thread && el.input) {
  mountQuestionDock();
  wireControls();
  boot();
}
