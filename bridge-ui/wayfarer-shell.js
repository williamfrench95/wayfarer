/* Wayfarer shell - the layout controller above the conversation surface.

   Three jobs, all presentation:
     1. Theme. One explicit preference, Light / Dark / System, persisted under
        a shell-owned localStorage key. Light is the first-visit default. The
        resolved theme lands on html[data-wf-theme], which wayfarer-shell.css
        reads; while the preference is System the OS media query is watched
        live.
     2. Screen. .wf-app carries data-screen="chat"|"map". The shell swaps the
        hidden attribute on #wf-body and #wf-workmap, so the conversation is
        never re-rendered, never reset and never cancelled by a tab change.
     3. Announce the change: document CustomEvent('wayfarer:screen',{detail:
        {screen}}). The map controller listens for it and paints nothing until
        the Work map screen is actually shown.

   No message state, no draft state, no fetch and no storage beyond the theme
   preference: bridge-ui/wayfarer.js keeps owning every draft, session and
   request, and this file never touches its ids. */
(function(){
  'use strict';

  var STORE_KEY = 'wayfarer.theme.v1';
  var THEMES = ['light','dark','system'];
  var screen = null;
  var media = null;
  var preference = 'light';
  var frame = null;

  function app(){ return document.querySelector('.wf-app'); }

  function readPreference(){
    try {
      var stored = window.localStorage.getItem(STORE_KEY);
      if (stored && THEMES.indexOf(stored) > -1) return stored;
    } catch (error) { /* private mode or a blocked store: stay on the default */ }
    return 'light';
  }

  function writePreference(value){
    try { window.localStorage.setItem(STORE_KEY, value); } catch (error) { /* not persisted, still applied */ }
  }

  function systemTheme(){
    /* The media query asks "is the OS dark?"; a match means dark. */
    return media && media.matches ? 'dark' : 'light';
  }

  function resolvedTheme(){
    return preference === 'system' ? systemTheme() : preference;
  }

  function apply(){
    var theme = resolvedTheme();
    var root = document.documentElement;
    if (root.getAttribute('data-wf-theme') !== theme) {
      root.setAttribute('data-wf-theme-swapping', '');
      root.setAttribute('data-wf-theme', theme);
      if (frame === null) frame = window.requestAnimationFrame || function(run){ return window.setTimeout(run, 16); };
      frame(function(){ root.removeAttribute('data-wf-theme-swapping'); frame = null; });
    }
    var switcher = document.getElementById('wf-theme');
    if (switcher) {
      if (switcher.value !== preference) switcher.value = preference;
      switcher.setAttribute('data-resolved', theme);
      switcher.setAttribute('aria-label', 'Theme: ' + preference + (preference === 'system' ? ' (now ' + theme + ')' : ''));
    }
  }

  function choose(value){
    if (THEMES.indexOf(value) < 0 || value === preference) { apply(); return; }
    preference = value;
    writePreference(preference);
    apply();
  }

  function wireTheme(){
    var switcher = document.getElementById('wf-theme');
    if (!switcher) return;
    /* One native <select id="wf-theme">: the browser owns the focus ring,
       arrow keys and the announced value, and the shell only persists it. */
    switcher.addEventListener('change', function(event){
      var target = event.target;
      if (target) choose(target.value);
    });
    apply();
  }

  function setScreen(next, options){
    if (next !== 'chat' && next !== 'map') return false;
    var root = app();
    if (!root) return false;
    /* The document's own data-screen is the source of truth: the first call
       adopts it silently, and only a real change is announced. */
    var shown = root.getAttribute('data-screen');
    var changed = shown !== next;
    screen = next;
    if (changed) root.setAttribute('data-screen', next);
    var body = document.getElementById('wf-body');
    var map = document.getElementById('wf-workmap');
    if (body) body.hidden = next !== 'chat';
    if (map) map.hidden = next !== 'map';
    var chatTab = document.getElementById('wf-tab-chat');
    var mapTab = document.getElementById('wf-tab-map');
    if (chatTab) chatTab.setAttribute('aria-pressed', String(next === 'chat'));
    if (mapTab) mapTab.setAttribute('aria-pressed', String(next === 'map'));
    /* The crumb stays available to assistive tech as the current location,
       even though the visual header hides it in favour of the tabs. */
    var crumb = document.getElementById('wf-crumb');
    if (crumb) crumb.textContent = next === 'map' ? 'Work map' : 'Chat';
    /* Announce changes only. The first call adopts the document's own
       data-screen without firing, so a listener that subscribes later still
       asks for the current screen instead of chasing a startup event. */
    if (changed) {
      try {
        document.dispatchEvent(new CustomEvent('wayfarer:screen', { detail: { screen: next } }));
      } catch (error) { /* an older engine without CustomEvent: the swapped panels still stand */ }
    }
    return true;
  }

  function wireScreen(){
    var chatTab = document.getElementById('wf-tab-chat');
    var mapTab = document.getElementById('wf-tab-map');
    if (chatTab) chatTab.addEventListener('click', function(){ setScreen('chat'); });
    if (mapTab) mapTab.addEventListener('click', function(){ setScreen('map'); });
  }

  function start(){
    if (!app()) return;
    media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    preference = readPreference();
    if (media) {
      if (media.addEventListener) media.addEventListener('change', function(){ if (preference === 'system') apply(); });
      else if (media.addListener) media.addListener(function(){ if (preference === 'system') apply(); });
    }
    wireTheme();
    wireScreen();
    var initial = app().getAttribute('data-screen');
    setScreen(initial === 'map' ? 'map' : 'chat', { announce: false });
  }

  /* Exposed for the map script and for a standalone check; the shell remains
     the only writer of both the theme and the screen. */
  window.wayfarerShell = {
    getScreen: function(){ return screen; },
    setScreen: setScreen,
    getTheme: resolvedTheme,
    getThemePreference: function(){ return preference; },
    setThemePreference: choose
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
