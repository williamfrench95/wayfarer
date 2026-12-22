/* Wayfarer controls - the disclosure above the composer's route fields.

   Three jobs, all presentation, and no message state of its own:

     1. Fold #wf-controls-fields (provider / model / effort) behind
        #wf-controls-toggle, so the composer bar reads as Plan / Build plus one
        compact route pill. The default after enhancement is collapsed; the
        last choice is remembered in a component-owned localStorage key.
     2. Keep the pill's summary current. bridge-ui/wayfarer.js already rewrites
        #wf-route on every route change, so this file watches the control
        container and listens additively for input/change/click instead of
        touching a single handler: every listener and every id wayfarer.js owns
        stays exactly as it was, and this script never writes #wf-route itself.
     3. Keep keyboard focus. Collapsing with focus inside the field group
        returns it to the toggle; a keyboard toggle moves focus into the first
        field, Escape folds the group back, and nothing steals focus on load.

   No script means no change: the markup ships data-wf-controls="expanded" and
   the toggle hidden, so the fields stay open and usable. */
(function(){
  'use strict';

  var STORE_KEY = 'wayfarer.controls.v1';
  var STATES = ['collapsed','expanded'];
  var WRITE_ROUTES = ['auto','dsh'];

  var root = null;
  var toggle = null;
  var chip = null;
  var panel = null;
  var provider = null;
  var model = null;
  var effort = null;
  var modePlan = null;
  var modeBuild = null;
  var allowEdits = null;
  var editsRow = null;
  var frame = null;

  function read(){
    try {
      var stored = window.localStorage.getItem(STORE_KEY);
      if (stored && STATES.indexOf(stored) > -1) return stored;
    } catch (error) { /* private mode or a blocked store: fall back to collapsed */ }
    return '';
  }

  function write(value){
    try { window.localStorage.setItem(STORE_KEY, value); } catch (error) { /* not persisted, still applied */ }
  }

  function schedule(run){
    if (typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(run);
    return window.setTimeout(run, 16);
  }

  function currentMode(){
    if (modeBuild && modeBuild.getAttribute('aria-pressed') === 'true') return 'build';
    if (modePlan && modePlan.getAttribute('aria-pressed') === 'true') return 'plan';
    return 'plan';
  }

  function providerLabel(){
    var value = provider && provider.value ? provider.value : 'auto';
    if (value === 'auto') return 'Automatic';
    var option = provider && provider.selectedIndex > -1 ? provider.options[provider.selectedIndex] : null;
    var label = option && option.textContent ? option.textContent : value;
    /* The bridge labels a capability as "Codex · available"; the pill wants the name. */
    var note = label.indexOf(' · ');
    if (note > -1) label = label.slice(0, note);
    return label.trim() || value;
  }

  function summary(){
    var mode = currentMode();
    var parts = [mode === 'build' ? 'Build' : 'Plan'];
    parts.push(providerLabel());
    var name = model && model.value ? model.value.trim() : '';
    if (name) parts.push(name);
    var level = effort && !effort.disabled && effort.value ? effort.value : '';
    if (level) parts.push(level);
    var visibleEdits = editsRow && !editsRow.hidden;
    if (visibleEdits && allowEdits && allowEdits.checked) parts.push('edits');
    return parts.join(' · ');
  }

  function paint(){
    if (!root || !toggle) return;
    var text = summary();
    if (chip && chip.textContent !== text) chip.textContent = text;
    var label = 'Route controls: ' + text;
    if (toggle.getAttribute('aria-label') !== label) toggle.setAttribute('aria-label', label);
    /* A styling hook for this component only: the field group's write-capable
       route gets the accent. It never replaces what wayfarer.js reads. */
    var writes = currentMode() === 'build' && WRITE_ROUTES.indexOf(provider ? provider.value : 'auto') > -1;
    if (writes) root.setAttribute('data-wf-route-family', 'write');
    else root.removeAttribute('data-wf-route-family');
  }

  function scheduleP(){
    if (frame !== null) return;
    frame = schedule(function(){ frame = null; paint(); });
  }

  function setState(next, focusField){
    if (!root || !toggle || !panel) return;
    var collapsed = next === 'collapsed';
    root.setAttribute('data-wf-controls', collapsed ? 'collapsed' : 'expanded');
    toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    panel.hidden = collapsed;
    if (collapsed && panel.contains(document.activeElement)) toggle.focus();
    if (!collapsed && focusField) {
      var first = provider || panel.querySelector('select,input,button,textarea');
      if (first && typeof first.focus === 'function') first.focus();
    }
  }

  function onToggle(event){
    var expanded = root.getAttribute('data-wf-controls') === 'expanded';
    /* Enter / Space on a button surfaces as a click with detail 0, which is the
       case that should carry focus into the revealed field. */
    var keyboard = !!(event && event.detail === 0);
    setState(expanded ? 'collapsed' : 'expanded', !expanded && keyboard);
    if (!expanded) write('expanded'); else write('collapsed');
    paint();
  }

  function onEscape(event){
    if (event.key !== 'Escape') return;
    if (root.getAttribute('data-wf-controls') === 'collapsed') return;
    setState('collapsed', false);
    write('collapsed');
    toggle.focus();
  }

  function listen(element, type){
    if (!element || typeof element.addEventListener !== 'function') return;
    element.addEventListener(type, scheduleP);
  }

  function init(){
    root = document.getElementById('wf-controls');
    if (!root) return;
    toggle = document.getElementById('wf-controls-toggle');
    chip = document.getElementById('wf-controls-chip');
    panel = document.getElementById('wf-controls-fields');
    if (!toggle || !panel) return;
    provider = document.getElementById('wf-provider');
    model = document.getElementById('wf-model');
    effort = document.getElementById('wf-effort');
    modePlan = document.getElementById('wf-mode-plan');
    modeBuild = document.getElementById('wf-mode-build');
    allowEdits = document.getElementById('wf-allow-edits');
    editsRow = document.getElementById('wf-edits-row');

    /* From here on the disclosure exists; before this line the markup's open
       state was the only state a visitor ever saw. */
    toggle.hidden = false;
    toggle.addEventListener('click', onToggle);
    root.addEventListener('keydown', onEscape);

    /* Additive listeners: wayfarer.js keeps its own oninput/onchange/onclick
       properties untouched, and the observer catches the assignments it makes
       programmatically (a reset model, a mode set from elsewhere). */
    listen(provider, 'change');
    listen(model, 'input');
    listen(model, 'change');
    listen(effort, 'change');
    listen(modePlan, 'click');
    listen(modeBuild, 'click');
    listen(allowEdits, 'change');

    if (typeof window.MutationObserver === 'function') {
      var observer = new window.MutationObserver(scheduleP);
      observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['aria-pressed','disabled','hidden','selected']
      });
    }

    var stored = read();
    setState(stored === 'expanded' ? 'expanded' : 'collapsed', false);
    paint();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
