/* Operations - the read-mostly diagnostic surface beside the Wayfarer console.

   Three jobs, in this order:
     1. Read the one telemetry contract the bridge already publishes,
        GET /dashboard/api/snapshot, and paint it. No route is added here, no
        value is inferred from a field the worker never sent, and every number
        that has no reading stays a dash instead of a zero.
     2. Offer exactly the three actions the bridge already authenticates -
        POST /dashboard/api/refresh, /restart and /reset - each carrying the
        per-process token from <meta name="dashboard-token">. The two that act
        on the daemon or on a live request sit behind a closed fold, and each
        asks before it fires.
     3. Own the theme, from the same storage key the Wayfarer shell owns, so an
        operator's choice follows them between the two surfaces.

   Rendering rules for the strict CSP the bridge sends
   (default-src 'none'; script-src/style-src nonce; connect-src 'self'):
   every snapshot value reaches the DOM as textContent, never as markup, and
   nothing here writes a style attribute - state lives in classes and in
   progress element properties, which the document's own stylesheet keys on. */
(function(){
  'use strict';

  var doc = document;
  var SNAPSHOT = '/dashboard/api/snapshot';
  var ADMIN = '/dashboard/api/';
  var POLL_VISIBLE = 2000;
  var POLL_HIDDEN = 5000;
  var THEME_KEY = 'wayfarer.theme.v1';
  var THEMES = ['light','dark','system'];
  var ACTION_NOTE_MS = 8000;
  /* The same age bounds the resource worker publishes its own readings under:
     a Claude quota older than an hour, or a Codex limit older than six, is a
     reading an operator must not mistake for a fresh one. */
  var CLAUDE_STALE_MS = 3600000;
  var CODEX_STALE_MS = 21600000;
  var TOKEN = (meta('dashboard-token') || '').trim();
  var tokenRefresh = null;
  var authStale = !TOKEN;

  var timer = null;
  var running = false;
  var actionTimer = null;
  var noticeText = '';
  var themeMedia = null;
  var themePreference = 'light';
  var themeFrame = null;

  /* ---------------------------------------------------------------- helpers */

  function $(id){ return doc.getElementById(id); }

  function meta(name){
    var node = doc.querySelector('meta[name="' + name + '"]');
    return node ? node.getAttribute('content') : null;
  }

  function node(tag, cls, text){
    var element = doc.createElement(tag);
    if (cls) element.className = cls;
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }

  function clear(host){
    if (!host) return null;
    while (host.firstChild) host.removeChild(host.firstChild);
    return host;
  }

  function put(id, value){
    var element = $(id);
    if (element) element.textContent = value === undefined || value === null ? '' : String(value);
  }

  function isNum(value){ return typeof value === 'number' && Number.isFinite(value); }

  function message(error){
    return error && error.message ? error.message : String(error == null ? 'unknown error' : error);
  }

  function responseError(response, payload){
    var error = (payload && payload.error) || {};
    return new Error((error.message || 'HTTP ' + response.status) + (error.code ? ' · ' + error.code : ''));
  }

  /* The bridge rejects every admin action before reading its body with the
     exact 401 dashboard_auth contract. Only that response is safe to retry:
     a timeout, lost response or 5xx may have reached the daemon and mutated it,
     so this page never guesses. */
  function tokenRejected(response, payload){
    var error = (payload && payload.error) || {};
    return response.status === 401 && error.code === 'dashboard_auth';
  }

  function rememberToken(value){
    var next = String(value || '').trim();
    if (!next) return false;
    TOKEN = next;
    var node = doc.querySelector('meta[name="dashboard-token"]');
    if (node) node.setAttribute('content', next);
    return true;
  }

  function markTokenStale(){
    if (authStale) return;
    authStale = true;
    notice('The running bridge issued a new per-process token; reconnecting automatically.', 'warn');
  }

  async function refreshToken(){
    if (tokenRefresh) return tokenRefresh;
    tokenRefresh = (async function(){
      var wasStale = authStale;
      var response = await fetch('/dashboard', { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('Token refresh failed · HTTP ' + response.status);
      if (typeof DOMParser !== 'function') throw new Error('Token refresh could not parse the dashboard response.');
      var parsed = new DOMParser().parseFromString(await response.text(), 'text/html');
      var node = parsed && parsed.querySelector ? parsed.querySelector('meta[name="dashboard-token"]') : null;
      var next = node && node.getAttribute('content') ? node.getAttribute('content').trim() : '';
      if (!next) throw new Error('Token refresh returned no dashboard token.');
      rememberToken(next);
      authStale = false;
      if (wasStale) notice('');
      return next;
    })();
    try {
      return await tokenRefresh;
    } finally {
      tokenRefresh = null;
    }
  }

  function count(value, suffix){
    if (!isNum(value)) return '—';
    var text = Math.round(value).toLocaleString('en-US');
    return suffix ? text + ' ' + suffix : text;
  }

  function bytes(value){
    if (!isNum(value) || value < 0) return '—';
    if (value < 1024) return value + ' B';
    if (value < 1048576) return (value / 1024).toFixed(value < 10240 ? 1 : 0) + ' KB';
    if (value < 1073741824) return (value / 1048576).toFixed(1) + ' MB';
    return (value / 1073741824).toFixed(2) + ' GB';
  }

  function duration(ms){
    if (!isNum(ms) || ms < 0) return '—';
    if (ms < 1000) return Math.round(ms) + ' ms';
    if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
    var minutes = Math.floor(ms / 60000), seconds = Math.round((ms % 60000) / 1000);
    if (minutes < 60) return minutes + 'm ' + seconds + 's';
    var hours = Math.floor(minutes / 60);
    return hours + 'h ' + (minutes % 60) + 'm';
  }

  function age(at, now){
    if (!isNum(at)) return 'not reported';
    var span = Math.max(0, (isNum(now) ? now : Date.now()) - at);
    if (span < 1000) return 'just now';
    if (span < 60000) return Math.round(span / 1000) + 's ago';
    if (span < 3600000) return Math.round(span / 60000) + 'm ago';
    if (span < 86400000) return Math.round(span / 3600000) + 'h ago';
    return Math.round(span / 86400000) + 'd ago';
  }

  function clock(at){
    if (!isNum(at)) return '';
    return new Date(at).toLocaleTimeString();
  }

  function stamp(at){
    if (!isNum(at)) return 'not reported';
    return new Date(at).toLocaleString();
  }

  function percent(value){
    return isNum(value) ? Math.round(value) + '%' : '—';
  }

  function usd(value){
    if (!isNum(value)) return '—';
    var digits = Math.abs(value) >= 1 ? 2 : Math.abs(value) >= 0.01 ? 3 : 4;
    return '$' + value.toFixed(digits);
  }

  function sumStrict(rows, key){
    if (!Array.isArray(rows) || !rows.length) return null;
    var total = 0;
    for (var index = 0; index < rows.length; index += 1) {
      var value = rows[index] ? rows[index][key] : null;
      if (!isNum(value)) return null;
      total += value;
    }
    return total;
  }

  function firstNumber(rows, key){
    if (!Array.isArray(rows)) return null;
    for (var index = 0; index < rows.length; index += 1) {
      var value = rows[index] ? rows[index][key] : null;
      if (isNum(value)) return value;
    }
    return null;
  }

  /* ------------------------------------------------------------------ chrome */

  function setConnection(live, snapshot){
    var host = $('ops-status');
    if (host) host.classList.toggle('off', !live);
    put('ops-status-text', live ? 'Live' : 'Offline');
    var at = snapshot && isNum(snapshot.at) ? snapshot.at : null;
    put('ops-crumb', live
      ? 'Operations · connected · last reading ' + clock(at)
      : 'Operations · the snapshot endpoint did not answer; retrying automatically');
  }

  function notice(text, kind){
    if (text === noticeText) return;
    noticeText = text;
    var host = $('ops-notice');
    if (!host) return;
    host.textContent = text || '';
    host.classList.toggle('is-fail', kind === 'fail');
    host.classList.toggle('is-warn', kind === 'warn');
  }

  function actionNote(text){
    put('ops-action-note', text || '');
    clearTimeout(actionTimer);
    if (text) actionTimer = setTimeout(function(){ put('ops-action-note', ''); }, ACTION_NOTE_MS);
  }

  /* ------------------------------------------------------------------- theme */

  function readPreference(){
    try {
      var stored = window.localStorage.getItem(THEME_KEY);
      if (stored && THEMES.indexOf(stored) > -1) return stored;
    } catch (error) { /* a blocked store keeps the default */ }
    return 'light';
  }

  function resolvedTheme(){
    if (themePreference !== 'system') return themePreference;
    return themeMedia && themeMedia.matches ? 'dark' : 'light';
  }

  function applyTheme(){
    var theme = resolvedTheme();
    var root = doc.documentElement;
    if (root.getAttribute('data-wf-theme') !== theme) {
      root.setAttribute('data-wf-theme-swapping', '');
      root.setAttribute('data-wf-theme', theme);
      if (themeFrame === null) themeFrame = window.requestAnimationFrame || function(run){ return window.setTimeout(run, 16); };
      themeFrame(function(){ root.removeAttribute('data-wf-theme-swapping'); themeFrame = null; });
    }
    var select = $('ops-theme');
    if (select) {
      if (select.value !== themePreference) select.value = themePreference;
      select.setAttribute('aria-label', 'Theme: ' + themePreference + (themePreference === 'system' ? ' (now ' + theme + ')' : ''));
    }
  }

  function chooseTheme(value){
    if (THEMES.indexOf(value) < 0) return;
    themePreference = value;
    try { window.localStorage.setItem(THEME_KEY, value); } catch (error) { /* applied without persistence */ }
    applyTheme();
  }

  function wireTheme(){
    themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    themePreference = readPreference();
    if (themeMedia) {
      var listen = function(){ if (themePreference === 'system') applyTheme(); };
      if (themeMedia.addEventListener) themeMedia.addEventListener('change', listen);
      else if (themeMedia.addListener) themeMedia.addListener(listen);
    }
    var select = $('ops-theme');
    if (select) {
      select.addEventListener('change', function(event){
        if (event.target) chooseTheme(event.target.value);
      });
    }
    applyTheme();
  }

  /* ------------------------------------------------------------ health strip */

  function windowLabel(minutes){
    if (!isNum(minutes)) return 'Primary window';
    if (minutes === 10080) return 'Weekly window';
    if (minutes === 1440) return '1-day window';
    if (minutes === 300) return '5-hour window';
    if (minutes % 1440 === 0) return (minutes / 1440) + '-day window';
    if (minutes % 60 === 0) return (minutes / 60) + '-hour window';
    return minutes + '-minute window';
  }

  function meter(label, window, stale, cachedAt, now){
    var box = node('div', 'ops-meter' + (stale ? ' stale' : ''));
    var head = node('div', 'ops-meter-head');
    /* When the reading is stale or was never observed this cycle, a cached
       percentage is labelled as a last-observed value, never as a current
       reading: the plain "N% left" is reserved for a live window. */
    var value = isNum(window && window.remainingPercent) ? percent(window.remainingPercent) + ' left' : '—';
    if (stale) value = age(cachedAt, now) === 'not reported' ? '—' : 'Last observed ' + value;
    head.append(node('span', null, label), node('b', null, value));
    box.append(head);
    var bar = node('progress', 'ops-bar');
    bar.setAttribute('max', '100');
    bar.setAttribute('aria-label', label + ' remaining');
    if (isNum(window && window.remainingPercent)) {
      bar.setAttribute('value', String(Math.max(0, Math.min(100, window.remainingPercent))));
      bar.setAttribute('aria-valuetext', stale ? 'Last observed ' + percent(window.remainingPercent) + ' remaining' : percent(window.remainingPercent) + ' remaining');
      if (window.remainingPercent <= 15) bar.className = 'ops-bar pressure';
      else if (stale) bar.className = 'ops-bar stale';
    } else {
      bar.className = 'ops-bar';
      bar.removeAttribute('value');
      /* A bucket the backend never reported stays "Not reported" even while the
         overall reading is stale: a missing value is not a stale value. */
      bar.setAttribute('aria-valuetext', 'Not reported');
    }
    box.append(bar);
    return box;
  }

  function resetPassed(window, now){
    return !!(window && isNum(window.resetsAt) && window.resetsAt <= now);
  }

  function codexReading(resources, now){
    var codex = (resources && resources.codex) || {};
    var limits = Array.isArray(codex.limits) ? codex.limits : [];
    var entry = null;
    for (var index = 0; index < limits.length; index += 1) {
      if (limits[index] && limits[index].id === 'codex') { entry = limits[index]; break; }
    }
    if (!entry && limits.length) entry = limits[0];
    var window = entry ? (entry.primary || entry.secondary) : null;
    var resets = resetPassed(window, now);
    var stale = !entry || !window || resets || !isNum(entry.at) || now - entry.at > CODEX_STALE_MS;
    return {
      codex: codex, entry: entry, window: window, resets: resets, stale: stale,
      label: windowLabel(window && window.windowMinutes),
      remaining: window && isNum(window.remainingPercent) && !resets ? window.remainingPercent : null,
    };
  }

  function claudeReading(resources, now){
    var claude = (resources && resources.claude) || {};
    var quota = claude.quota || null;
    var windows = (quota && quota.windows) || {};
    var groups = claudeWindowGroups(windows);
    var window = windows.seven_day || windows.five_hour || null;
    var label = windows.seven_day ? 'Weekly allowance' : windows.five_hour ? '5-hour allowance' : 'Allowance';
    /* A shared window headline stays the account reading; when only a per-model
       window was reported, it is named as such instead of being shown as the
       shared allowance. */
    if (!window && groups.shared.length){ window = groups.shared[0].window; label = groups.shared[0].label + ' allowance'; }
    if (!window && groups.perModel.length){ window = groups.perModel[0].window; label = groups.perModel[0].label + ' allowance'; }
    var resets = resetPassed(window, now);
    var observed = !!(quota && quota.status === 'observed');
    var stale = !observed || !window || resets || !isNum(quota.at) || now - quota.at > CLAUDE_STALE_MS;
    return {
      claude: claude, quota: quota, windows: windows, groups: groups, window: window, resets: resets, stale: stale, observed: observed, label: label,
      remaining: window && isNum(window.remainingPercent) && !resets ? window.remainingPercent : null,
    };
  }
  /* Claude reports one shared account window and, where the local endpoint
     exposes them, separate per-model windows such as `seven_day_fable`. Each
     window is labelled from its own key, so a shared reading is never shown
     under a model name and a per-model reading is never shown as the shared
     allowance. A window the backend did not report reads "Not reported", never
     0: only keys the resource actually carries become meters. */
  function claudeWindowLabel(key){
    var raw = String(key || '').trim();
    var match = /^(five_hour|seven_day|one_day)(?:_(.+))?$/.exec(raw);
    if (!match) return raw.replace(/[_-]+/g, ' ') || 'Window';
    var base = match[1] === 'five_hour' ? '5-hour window' : match[1] === 'one_day' ? '1-day window' : 'Weekly window';
    if (!match[2]) return base;
    var model = match[2].replace(/_/g, ' ').replace(/\b[a-z]/g, function(character){ return character.toUpperCase(); });
    return base + ' · ' + model;
  }
  function claudeWindowGroups(windows){
    var shared = [];
    var perModel = [];
    var keys = windows && typeof windows === 'object' && !Array.isArray(windows) ? Object.keys(windows).sort() : [];
    for (var index = 0; index < keys.length; index += 1){
      var key = keys[index];
      var window = windows[key];
      if (!window) continue;
      var entry = { key: key, label: claudeWindowLabel(key), window: window };
      if (key === 'five_hour' || key === 'seven_day' || key === 'one_day') shared.push(entry);
      else perModel.push(entry);
    }
    return { shared: shared, perModel: perModel };
  }
  /* The reported extra-usage setting, as text. It is a setting, not a bill, so
     the note says so plainly, and a flag the backend did not report reads
     "not reported" instead of being guessed as disabled. */
  function extraUsageNote(extra){
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return '';
    var parts = ['extra usage ' + (extra.isEnabled === true ? 'enabled'
      : extra.isEnabled === false ? 'disabled' : 'not reported')];
    if (isNum(extra.usedPercent)) parts.push(percent(extra.usedPercent) + ' used');
    else if (isNum(extra.used)) parts.push(count(extra.used) + ' used');
    if (isNum(extra.limit)) parts.push(count(extra.limit) + ' limit');
    if (isNum(extra.remaining)) parts.push(count(extra.remaining) + ' remaining');
    if (isNum(extra.resetsAt)) parts.push('resets ' + stamp(extra.resetsAt));
    return 'Credit setting · ' + parts.join(' · ') + ' · the setting is not proof of what is currently billed';
  }

  function deepseekBalance(balance){
    if (!balance || balance.status !== 'observed' || !Array.isArray(balance.accounts)) return null;
    for (var index = 0; index < balance.accounts.length; index += 1) {
      var account = balance.accounts[index];
      if (account && account.currency === 'USD' && isNum(account.total)) return account;
    }
    return null;
  }

  function faults(resources, topology){
    var list = [];
    var errors = resources && Array.isArray(resources.errors) ? resources.errors : [];
    for (var index = 0; index < errors.length; index += 1) if (errors[index]) list.push(String(errors[index]));
    if (resources && resources.readerError) list.push(String(resources.readerError));
    var scanErrors = topology && Array.isArray(topology.errors) ? topology.errors : [];
    for (var other = 0; other < scanErrors.length; other += 1) if (scanErrors[other]) list.push(String(scanErrors[other]));
    return list;
  }

  function paintStrip(snapshot, resources, topology, now){
    var stats = snapshot.stats || {};
    put('ops-bridge-value', snapshot.version || '—');
    put('ops-bridge-note', isNum(snapshot.since)
      ? 'Up ' + duration(now - snapshot.since) + ' · started ' + stamp(snapshot.since)
      : 'Daemon start not reported');

    put('ops-requests-value', count(stats.requests));
    var outcomes = [count(stats.completed) + ' completed', count(stats.failed) + ' failed'];
    if (isNum(stats.cancelled) && stats.cancelled > 0) outcomes.push(stats.cancelled + ' cancelled');
    put('ops-requests-note', outcomes.join(' · '));

    put('ops-flight-value', count(stats.active));
    put('ops-flight-note', count(snapshot.socketCount, 'sockets') + (snapshot.chatBusy ? ' · chat turn running' : ' · chat idle'));

    put('ops-pending-value', count(snapshot.pendingRequests));
    put('ops-pending-note', isNum(snapshot.pendingRequests) && snapshot.pendingRequests > 0
      ? 'Requests still uploading a body'
      : 'Nothing pending');

    var codex = codexReading(resources, now);
    put('ops-codex-value', codex.remaining === null ? '—' : percent(codex.remaining));
    var codexNote = $('ops-codex-note');
    if (codexNote) {
      codexNote.textContent = !codex.entry
        ? 'No local rate-limit event yet'
        : codex.resets
          ? codex.label + ' · reset reached, awaiting a fresh reading'
          : codex.label + ' · reading ' + age(codex.entry.at, now);
      codexNote.classList.toggle('ops-stale', codex.stale);
    }
    var codexBar = $('ops-codex-meter');
    if (codexBar) {
      if (isNum(codex.remaining)) {
        codexBar.hidden = false;
        codexBar.setAttribute('value', String(Math.max(0, Math.min(100, codex.remaining))));
        codexBar.setAttribute('aria-valuetext', percent(codex.remaining) + ' remaining');
        codexBar.className = codex.remaining <= 15 ? 'ops-bar pressure' : codex.stale ? 'ops-bar stale' : 'ops-bar';
      } else {
        codexBar.hidden = true;
      }
    }

    var claude = claudeReading(resources, now);
    /* A stale or never-observed quota must not read as current capacity: the
       number gives way to an explicit not-current state, and the cached
       percentages stay available only where they are labelled last-observed. */
    put('ops-claude-value', claude.stale ? 'Not current' : claude.remaining === null ? '—' : percent(claude.remaining));
    var claudeNote = $('ops-claude-note');
    if (claudeNote) {
      if (claude.stale) {
        var claudeReason = (claude.quota && claude.quota.error ? String(claude.quota.error)
          : claude.quota && claude.quota.status ? 'status ' + String(claude.quota.status) : 'unavailable');
        claudeNote.textContent = claude.label + ' · last observed ' + age(claude.quota && claude.quota.at, now)
          + ' · ' + claudeReason;
      } else {
        claudeNote.textContent = !claude.window
          ? (claude.quota && claude.quota.error ? String(claude.quota.error) : 'No local quota reading yet')
          : claude.resets
            ? claude.label + ' · reset reached, awaiting a fresh reading'
            : claude.label + ' · reading ' + age(claude.quota && claude.quota.at, now)
              + (claude.groups.perModel.length ? ' · ' + count(claude.groups.perModel.length, 'per-model window') : '');
      }
      claudeNote.classList.toggle('ops-stale', claude.stale);
    }
    var claudeBar = $('ops-claude-meter');
    if (claudeBar) {
      if (isNum(claude.remaining)) {
        claudeBar.hidden = false;
        claudeBar.setAttribute('value', String(Math.max(0, Math.min(100, claude.remaining))));
        claudeBar.setAttribute('aria-valuetext', percent(claude.remaining) + ' remaining');
        claudeBar.className = claude.remaining <= 15 ? 'ops-bar pressure' : claude.stale ? 'ops-bar stale' : 'ops-bar';
      } else {
        claudeBar.hidden = true;
      }
    }

    var deepseek = (resources && resources.deepseek) || {};
    var account = deepseekBalance(deepseek.balance);
    put('ops-ds-value', account ? usd(account.total) : '—');
    var dsNote = $('ops-ds-note');
    if (dsNote) {
      dsNote.textContent = account
        ? count(deepseek.requests, 'requests') + ' · ' + usd(deepseek.estimatedUsd) + ' current-rate estimate'
        : (deepseek.balance && deepseek.balance.error) ? String(deepseek.balance.error) : 'Balance not observed';
      dsNote.classList.toggle('ops-stale', !account);
    }

    var list = faults(resources, topology);
    put('ops-faults-value', isNum(list.length) ? count(list.length) : '—');
    var index = resources && resources.index;
    var faultsNote = $('ops-faults-note');
    if (faultsNote) {
      faultsNote.textContent = list.length
        ? list.length + ' reported · first: ' + list[0]
        : index && isNum(index.files)
          ? count(index.files, 'indexed files') + ' · ' + count(index.pendingFiles, 'pending')
          : 'Local index not reported';
      faultsNote.classList.toggle('ops-stale', list.length > 0);
    }
  }

  /* ------------------------------------------------------------ the providers */

  function card(index, title){
    var section = node('section', 'ops-card');
    var head = node('div', 'ops-card-head');
    head.append(node('h3', 'ops-card-title', title), node('span', 'ops-card-index', index));
    section.append(head);
    return section;
  }

  function pairs(entries){
    var grid = node('div', 'ops-pairs');
    for (var index = 0; index < entries.length; index += 1) {
      var pair = node('div', 'ops-pair');
      pair.append(node('strong', null, entries[index][0]), node('span', null, entries[index][1]));
      grid.append(pair);
    }
    return grid;
  }

  function paintProviders(resources, now){
    var host = clear($('ops-providers'));
    if (!host) return;

    var codex = codexReading(resources, now);
    var codexCard = card('01 / Orchestrate', 'Codex');
    codexCard.append(node('span', 'ops-card-label', codex.label + ' remaining'));
    var codexValue = node('span', 'ops-card-value ops-data', codex.remaining === null ? '—' : percent(codex.remaining));
    if (codex.stale) codexValue.classList.add('ops-stale');
    codexCard.append(codexValue);
    codexCard.append(
      meter('Primary window', codex.entry && codex.entry.primary, codex.stale, codex.entry && codex.entry.at, now),
      meter('Secondary window', codex.entry && codex.entry.secondary, codex.stale, codex.entry && codex.entry.at, now)
    );
    codexCard.append(node('p', 'ops-card-note', codex.codex.source || 'Per-session cumulative counters reported by the local runtime.'));
    var codexSessions = Array.isArray(codex.codex.sessions) ? codex.codex.sessions.length : null;
    var codexModels = Array.isArray(codex.codex.models) ? codex.codex.models.length : null;
    codexCard.append(node('p', 'ops-card-note' + (codex.stale ? ' ops-stale' : ''),
      count(codexSessions, 'session counters') + ' · ' + count(codexModels, 'models observed')
      + (codex.entry && isNum(codex.entry.at) ? ' · reading ' + age(codex.entry.at, now) : ' · no reading yet')));
    host.append(codexCard);

    var claude = claudeReading(resources, now);
    var claudeCard = card('02 / Compose', 'Claude');
    claudeCard.append(node('span', 'ops-card-label', claude.label + ' remaining'));
    var claudeValue = node('span', 'ops-card-value ops-data', claude.stale ? 'Not current' : claude.remaining === null ? '—' : percent(claude.remaining));
    if (claude.stale) claudeValue.classList.add('ops-stale');
    claudeCard.append(claudeValue);
    if (claude.stale) {
      var claudeReason = (claude.quota && claude.quota.error ? String(claude.quota.error)
        : claude.quota && claude.quota.status ? 'status ' + String(claude.quota.status) : 'unavailable');
      claudeCard.append(node('p', 'ops-card-note ops-stale',
        'Last observed ' + age(claude.quota && claude.quota.at, now) + ' · ' + claudeReason));
    }
    /* The shared account windows are marked as shared, and a per-model bucket is
       always shown for Fable — even when the backend reported no Fable window —
       so a shared reading is never mistaken for a model bucket that simply is
       not there. An absent bucket reads "Not reported", never 0 or silence. */
    var perModel = claude.groups.perModel.slice();
    var hasFable = false;
    for (var fableIndex = 0; fableIndex < perModel.length; fableIndex += 1) {
      if (perModel[fableIndex].key === 'seven_day_fable') hasFable = true;
    }
    if (!hasFable) perModel.unshift({ key: 'seven_day_fable', label: claudeWindowLabel('seven_day_fable'), window: null });
    claudeCard.append(
      meter('5-hour window · shared', claude.windows.five_hour, claude.stale, claude.quota && claude.quota.at, now),
      meter('Weekly window · shared', claude.windows.seven_day, claude.stale, claude.quota && claude.quota.at, now)
    );
    claudeCard.append(node('p', 'ops-card-note', 'Per-model buckets, kept separate from the shared account window:'));
    for (var perModelIndex = 0; perModelIndex < perModel.length; perModelIndex += 1) {
      claudeCard.append(meter(perModel[perModelIndex].label, perModel[perModelIndex].window, claude.stale, claude.quota && claude.quota.at, now));
    }
    /* `quota.extraUsage` is a credit setting, not a bill: show its state, and
       say plainly that the setting is not proof of what is currently charged. */
    var extraNote = extraUsageNote(claude.quota && claude.quota.extraUsage);
    if (extraNote) claudeCard.append(node('p', 'ops-card-note', extraNote));
    claudeCard.append(node('p', 'ops-card-note', (claude.quota && claude.quota.source) || 'No local quota record yet'));
    var today = claude.claude.today;
    claudeCard.append(node('p', 'ops-card-note' + (claude.stale ? ' ops-stale' : ''),
      count(isNum(claude.claude.messages) ? claude.claude.messages : null, 'assistant messages indexed')
      + ' · today ' + count(today && today.input, 'in') + ' / ' + count(today && today.output, 'out')
      + (claude.quota && claude.quota.status ? ' · ' + String(claude.quota.status) : '')));
    host.append(claudeCard);

    var deepseek = (resources && resources.deepseek) || {};
    var deepseekCard = card('03 / Implement', 'DeepSeek');
    deepseekCard.append(node('span', 'ops-card-label', 'Official account balance'));
    var account = deepseekBalance(deepseek.balance);
    var dsValue = node('span', 'ops-card-value ops-data', account ? usd(account.total) : '—');
    if (!account) dsValue.classList.add('ops-stale');
    deepseekCard.append(dsValue);
    var models = Array.isArray(deepseek.models) ? deepseek.models : [];
    deepseekCard.append(pairs([
      [usd(deepseek.estimatedUsd), 'Observed cost estimate'],
      [count(deepseek.requests), 'Reported requests'],
      [count(sumStrict(models, 'cached'), 'tokens'), 'Cache read'],
      [count(deepseek.unpricedRequests), 'Unpriced requests'],
    ]));
    deepseekCard.append(node('p', 'ops-card-note', deepseek.source || 'Recorded usage only; current-rate estimate, not an invoice.'));
    deepseekCard.append(node('p', 'ops-card-note' + (account ? '' : ' ops-stale'),
      account ? 'Account read ' + age(deepseek.balance.at, now)
        : (deepseek.balance && deepseek.balance.error ? String(deepseek.balance.error) : 'Balance not observed')));
    host.append(deepseekCard);

    var agy = (resources && resources.agy) || {};
    var agyModels = Array.isArray(agy.models) ? agy.models : [];
    var agyCard = card('04 / Workers', 'AGY');
    agyCard.append(node('span', 'ops-card-label', 'Actual reported tokens'));
    var agyInput = sumStrict(agyModels, 'input'), agyOutput = sumStrict(agyModels, 'output');
    var agyTotal = sumStrict(agyModels, 'total');
    var agyValue = node('span', 'ops-card-value ops-data', agyTotal === null ? '—' : agyTotal.toLocaleString('en-US'));
    if (agyTotal === null) agyValue.classList.add('ops-stale');
    agyCard.append(agyValue);
    agyCard.append(pairs([
      [count(agyInput, 'tokens'), 'Input tokens'],
      [count(agyOutput, 'tokens'), 'Output tokens'],
      [count(sumStrict(agyModels, 'cached'), 'tokens'), 'Cache read'],
      [count(isNum(agy.calls) ? agy.calls : null), 'Indexed calls'],
    ]));
    agyCard.append(node('p', 'ops-card-note', agy.source || 'Reported tool-result usage only; quota and billed cost are not exposed.'));
    var lastCall = firstNumber(agyModels, 'lastAt');
    agyCard.append(node('p', 'ops-card-note' + (agyTotal === null ? ' ops-stale' : ''),
      agyTotal === null ? 'No completed report indexed yet · not observed' : 'Last call ' + age(lastCall, now)));
    var agyQuota = agy.quota || {};
    var quotaStale = agyQuota.status !== 'observed' || !isNum(agyQuota.at) || now - agyQuota.at > 600000;
    var quotaGroups = Array.isArray(agyQuota.groups) ? agyQuota.groups : [];
    var gemini = quotaGroups.find(function (group) { return group.name === 'Gemini Models'; });
    agyCard.append(node('span', 'ops-card-label', 'Gemini included quota'));
    if (!gemini || !Array.isArray(gemini.buckets) || !gemini.buckets.length) {
      agyCard.append(node('p', 'ops-card-note ops-stale', 'Quota unknown · no current AGY reading'));
    } else {
      for (var bucket of gemini.buckets) {
        var expired = resetPassed(bucket, now);
        agyCard.append(meter(bucket.window === '5h' ? 'Five-hour window' : bucket.window === 'weekly' ? 'Weekly window' : bucket.name,
          expired ? null : bucket, quotaStale || expired, agyQuota.at, now));
      }
      agyCard.append(node('p', 'ops-card-note' + (quotaStale ? ' ops-stale' : ''),
        (quotaStale ? 'Not current · last observed ' : 'AGY /usage · updated ') + age(agyQuota.at, now)));
    }
    agyCard.append(node('p', 'ops-card-note', 'Quota is separate from token totals. Other models inside AGY share their own AGY bucket; allowances in your other apps are separate.'));
    host.append(agyCard);
  }

  /* ------------------------------------------------------------- active work */

  function activeRow(row, snapshot, now){
    var element = node('article', 'ops-row');
    var body = node('div', 'ops-row-body');
    body.append(node('div', 'ops-row-title', (row.provider || 'unknown') + (row.model ? ' · ' + row.model : '')));
    var details = [row.id, row.endpoint].filter(Boolean).join(' · ');
    body.append(node('div', 'ops-row-sub', details || 'Details not reported'));
    var facts = [];
    if (isNum(row.bytes)) facts.push(bytes(row.bytes));
    if (row.metered === true) facts.push(count(row.input, 'in') + ' / ' + count(row.output, 'out'));
    if (isNum(row.started)) facts.push('started ' + clock(row.started));
    body.append(node('div', 'ops-row-sub', facts.join(' · ')));
    element.append(body);

    var aside = node('div', 'ops-row-aside');
    aside.append(node('span', 'ops-row-time', duration(isNum(snapshot.at) && isNum(row.started) ? snapshot.at - row.started : null)));
    if (row.stalled === true) {
      var reset = node('button', 'ops-btn tiny danger', 'Reset stalled');
      reset.type = 'button';
      reset.setAttribute('aria-label', 'Reset stalled request ' + (row.id || ''));
      reset.addEventListener('click', function(){ resetRequest(row.id, reset); });
      aside.append(reset);
      element.classList.add('fail');
    }
    element.append(aside);
    return element;
  }

  function finishedRow(row, snapshot){
    var element = node('article', 'ops-row');
    var body = node('div', 'ops-row-body');
    var outcome = String(row.outcome || 'finished');
    body.append(node('div', 'ops-row-title', outcome + (row.code ? ' · ' + row.code : '') + (isNum(row.status) ? ' · HTTP ' + row.status : '')));
    body.append(node('div', 'ops-row-sub',
      [(row.provider || 'unknown') + (row.model ? ' · ' + row.model : ''), row.endpoint || 'endpoint not reported'].join(' · ')));
    element.append(body);
    var aside = node('div', 'ops-row-aside');
    aside.append(node('span', 'ops-row-time', duration(row.durationMs) + (isNum(row.started) ? ' · ' + clock(row.started) : '')));
    element.append(aside);
    if (outcome !== 'completed') element.classList.add('fail');
    return element;
  }

  function paintActive(snapshot, now){
    var host = clear($('ops-active'));
    if (!host) return;
    var rows = Array.isArray(snapshot.active) ? snapshot.active : [];
    host.className = rows.length > 6 ? 'ops-list scroll' : 'ops-list';
    if (!rows.length) host.append(node('p', 'ops-empty', 'No bridge requests are in flight.'));
    for (var index = 0; index < rows.length; index += 1) host.append(activeRow(rows[index] || {}, snapshot, now));

    var box = $('ops-recent-box');
    var recentHost = clear($('ops-recent'));
    var recent = Array.isArray(snapshot.recent) ? snapshot.recent.slice(0, 8) : [];
    if (box) box.hidden = recent.length === 0;
    put('ops-recent-note', recent.length ? 'last ' + recent.length : '');
    if (recentHost) {
      recentHost.className = 'ops-list';
      for (var other = 0; other < recent.length; other += 1) recentHost.append(finishedRow(recent[other] || {}, snapshot));
    }

    var stats = snapshot.stats || {};
    put('ops-active-note', count(stats.active, 'in flight')
      + ' · ' + count(snapshot.socketCount, 'sockets')
      + ' · ' + count(snapshot.pendingRequests, 'pending'));
  }

  /* -------------------------------------------------------- failures, events */

  function eventTitle(event){
    if (event.event === 'compaction') return 'Compaction ' + (event.ok === true ? 'accepted' : event.ok === false ? 'rejected' : 'reported');
    if (event.event === 'failed') return 'Failed' + (event.code ? ' · ' + event.code : '');
    return String(event.event || 'event') + (event.code ? ' · ' + event.code : '');
  }

  function eventDetail(event){
    var parts = [];
    if (event.provider) parts.push(String(event.provider));
    if (event.protocol) parts.push(String(event.protocol));
    if (event.endpoint) parts.push(String(event.endpoint));
    if (isNum(event.status)) parts.push('HTTP ' + event.status);
    if (isNum(event.compactionItems)) parts.push(event.compactionItems + ' compaction items');
    if (isNum(event.outputItems)) parts.push(event.outputItems + ' output items');
    if (event.opaque === true) parts.push('opaque stream');
    if (event.truncated === true) parts.push('truncated frame');
    if (event.id) parts.push(String(event.id));
    return parts.join(' · ') || 'No details reported';
  }

  function isFailure(event){
    return event.event === 'failed' || event.event === 'cancelled' || event.ok === false;
  }

  function paintEvents(snapshot){
    var host = clear($('ops-events'));
    if (!host) return;
    var events = Array.isArray(snapshot.events) ? snapshot.events : [];
    host.className = events.length > 8 ? 'ops-list scroll' : 'ops-list';
    if (!events.length) {
      host.append(node('p', 'ops-empty', 'No transport events in this session yet.'));
      put('ops-events-note', 'Nothing reported');
      return;
    }
    var failures = 0, shown = Math.min(events.length, 40);
    for (var index = 0; index < shown; index += 1) {
      var event = events[index] || {};
      if (isFailure(event)) failures += 1;
      var element = node('article', 'ops-row' + (isFailure(event) ? ' fail' : ''));
      var body = node('div', 'ops-row-body');
      body.append(node('div', 'ops-row-title', eventTitle(event)));
      body.append(node('div', 'ops-row-sub', eventDetail(event)));
      var record = node('details', 'ops-record');
      record.append(node('summary', null, 'Raw record'));
      record.append(node('pre', null, JSON.stringify(event, null, 2)));
      body.append(record);
      element.append(body);
      var aside = node('div', 'ops-row-aside');
      aside.append(node('span', 'ops-row-time', clock(event.at)));
      element.append(aside);
      host.append(element);
    }
    put('ops-events-note', failures + (failures === 1 ? ' failure' : ' failures') + ' · '
      + events.length + (events.length === 1 ? ' event' : ' events') + ' this session'
      + (shown < events.length ? ' · showing the newest ' + shown : ''));
  }

  /* ---------------------------------------------------------------- topology */

  function gitChip(git){
    if (!git || git.state === 'unknown' || typeof git.state !== 'string') {
      var unknown = node('span', 'ops-chip unknown', 'unknown');
      if (git && git.error) unknown.setAttribute('title', String(git.error));
      return unknown;
    }
    var parts = [git.state];
    if (isNum(git.staged) && git.staged) parts.push(git.staged + ' staged');
    if (isNum(git.unstaged) && git.unstaged) parts.push(git.unstaged + ' unstaged');
    if (isNum(git.untracked) && git.untracked) parts.push(git.untracked + ' untracked');
    if (isNum(git.conflicts) && git.conflicts) parts.push(git.conflicts + ' conflicts');
    if (isNum(git.ahead) && git.ahead) parts.push('ahead ' + git.ahead);
    if (isNum(git.behind) && git.behind) parts.push('behind ' + git.behind);
    if (git.detached === true) parts.push('detached');
    var chip = node('span', 'ops-chip ' + (git.state === 'clean' ? 'clean' : git.state === 'dirty' ? 'dirty' : 'unknown'), parts.join(' · '));
    if (git.stale === true) {
      chip.classList.add('unknown');
      chip.setAttribute('title', 'Cached reading; the next background pass refreshes it');
    }
    return chip;
  }

  function paintTopology(snapshot, now){
    var topology = snapshot.topology || {};
    var worktrees = Array.isArray(topology.worktrees) ? topology.worktrees : [];
    var files = Array.isArray(topology.files) ? topology.files : [];
    var errors = Array.isArray(topology.errors) ? topology.errors : [];
    put('ops-topology-note', (isNum(topology.at) ? 'Last scan ' + age(topology.at, now) : 'Not scanned yet')
      + ' · ' + worktrees.length + (worktrees.length === 1 ? ' worktree' : ' worktrees')
      + ' · ' + files.length + (files.length === 1 ? ' file' : ' files'));
    put('ops-topology-hint', errors.length
      ? 'The scan reported: ' + errors.join(' · ')
      : 'Read-only listing of the ecosystem the bridge was started with. Git state comes from a bounded background pass, so a fresh checkout can read as unknown until that pass lands.');

    var body = clear($('ops-worktrees'));
    if (body) {
      if (!worktrees.length) {
        var empty = node('tr');
        var cell = node('td', 'path', 'No worktrees reported for this bridge.');
        cell.setAttribute('colspan', '4');
        empty.append(cell);
        body.append(empty);
      }
      for (var index = 0; index < worktrees.length; index += 1) {
        var entry = worktrees[index] || {};
        var row = node('tr');
        row.append(node('td', 'branch', entry.branch ? String(entry.branch) : 'detached'));
        row.append(node('td', 'mono', typeof entry.head === 'string' && entry.head ? entry.head.slice(0, 10) : '—'));
        var state = node('td');
        state.append(gitChip(entry.git));
        row.append(state);
        row.append(node('td', 'path', typeof entry.path === 'string' && entry.path ? entry.path : '—'));
        body.append(row);
      }
    }

    var fileHost = clear($('ops-files'));
    if (fileHost) {
      if (!files.length) fileHost.append(node('p', 'ops-empty', 'No handoff or runtime files reported.'));
      for (var other = 0; other < files.length; other += 1) {
        var file = files[other] || {};
        var element = node('article', 'ops-row');
        var fileBody = node('div', 'ops-row-body');
        fileBody.append(node('div', 'ops-row-title', file.name ? String(file.name) : 'unnamed'));
        fileBody.append(node('div', 'ops-row-sub',
          String(file.area || 'unknown area') + (file.directory === true ? ' · directory' : isNum(file.size) ? ' · ' + bytes(file.size) : '')));
        element.append(fileBody);
        var aside = node('div', 'ops-row-aside');
        aside.append(node('span', 'ops-row-time', age(file.modified, now)));
        element.append(aside);
        fileHost.append(element);
      }
    }
  }

  /* ------------------------------------------------------------------ daemon */

  function fact(list, term, value){
    var box = node('div');
    box.append(node('dt', null, term), node('dd', null, value));
    list.append(box);
  }

  function paintDaemon(snapshot, now){
    var host = clear($('ops-daemon-facts'));
    if (!host) return;
    fact(host, 'Version', snapshot.version || '—');
    fact(host, 'Started', isNum(snapshot.since) ? stamp(snapshot.since) : '—');
    fact(host, 'Uptime', isNum(snapshot.since) ? duration(now - snapshot.since) : '—');
    fact(host, 'Restart supervisor', snapshot.restartSupported === true ? 'Configured' : 'Not configured');
    fact(host, 'Live sockets', count(snapshot.socketCount));
    fact(host, 'Snapshot clock', isNum(snapshot.at) ? clock(snapshot.at) : '—');
    put('ops-daemon-note', 'Bridge ' + (snapshot.version || 'unknown')
      + (snapshot.restartSupported === true ? ' · restart supervised' : ' · no restart supervisor'));
  }

  function syncRestart(snapshot){
    var button = $('ops-restart');
    if (!button) return;
    var stats = (snapshot && snapshot.stats) || {};
    var busy = (isNum(stats.active) && stats.active > 0)
      || (isNum(snapshot && snapshot.pendingRequests) && snapshot.pendingRequests > 0)
      || (snapshot && snapshot.chatBusy === true);
    var supported = !!(snapshot && snapshot.restartSupported === true);
    button.disabled = !supported || busy;
    button.setAttribute('title', !supported
      ? 'No restart supervisor is configured for this bridge, so the listener cannot be relaunched.'
      : busy
        ? 'Wait for the requests in flight and any running chat turn to finish.'
        : 'Closes the listener when idle; the supervisor relaunches the bridge.');
  }

  /* ------------------------------------------------------------------ render */

  function render(snapshot){
    var failures = [];
    var now = isNum(snapshot.at) ? snapshot.at : Date.now();
    var resources = snapshot.resources || {};
    var topology = snapshot.topology || {};
    function attempt(label, run){
      try { run(); } catch (error) { failures.push(label + ': ' + message(error)); }
    }
    attempt('summary', function(){ paintStrip(snapshot, resources, topology, now); });
    attempt('providers', function(){ paintProviders(resources, now); });
    attempt('active work', function(){ paintActive(snapshot, now); });
    attempt('events', function(){ paintEvents(snapshot); });
    attempt('topology', function(){ paintTopology(snapshot, now); });
    attempt('daemon', function(){ paintDaemon(snapshot, now); });
    attempt('actions', function(){ syncRestart(snapshot); });
    put('ops-providers-note', resources && resources.index && isNum(resources.index.files)
      ? 'Local index: ' + count(resources.index.files, 'files') + ' · ' + count(resources.index.primedFiles, 'primed')
      : 'Reported counters and quota windows from the local index');
    put('ops-foot', [snapshot.coverage, 'Telemetry excludes prompts and credentials; every value here is a field the bridge already publishes.']
      .filter(Boolean).join(' '));
    if (failures.length) throw new Error(failures.join(' · '));
  }

  /* ----------------------------------------------------------------- actions */

  async function admin(kind, body){
    var request = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dashboard-token': TOKEN },
      body: JSON.stringify(body || {}),
    };
    var response = await fetch(ADMIN + kind, request);
    var payload = await response.json().catch(function(){ return {}; });
    if (tokenRejected(response, payload)) {
      markTokenStale();
      await refreshToken();
      request.headers['x-dashboard-token'] = TOKEN;
      response = await fetch(ADMIN + kind, request);
      payload = await response.json().catch(function(){ return {}; });
    }
    if (!response.ok) {
      throw responseError(response, payload);
    }
    return payload;
  }

  async function resetRequest(id, button){
    if (!id) return;
    if (!window.confirm('Abort request ' + id + '? The bridge only resets a request that has been idle for at least five minutes.')) return;
    button.disabled = true;
    actionNote('Resetting ' + id + '…');
    try {
      await admin('reset', { id: id });
      actionNote('Reset requested for ' + id + '.');
    } catch (error) {
      actionNote('Reset refused · ' + message(error));
    } finally {
      button.disabled = false;
    }
  }

  async function refreshReadings(button){
    button.disabled = true;
    actionNote('Local refresh requested…');
    try {
      await admin('refresh', {});
      actionNote('Local refresh requested. Account checks retain the five-minute minimum.');
    } catch (error) {
      actionNote('Refresh refused · ' + message(error));
    } finally {
      button.disabled = false;
    }
  }

  async function restartDaemon(button){
    if (!window.confirm('Restart the bridge now? It only closes an idle listener, and the configured supervisor relaunches it.')) return;
    button.disabled = true;
    actionNote('Restart requested…');
    try {
      await admin('restart', {});
      actionNote('Restart accepted · the supervisor relaunches the bridge.');
    } catch (error) {
      actionNote('Restart refused · ' + message(error));
      button.disabled = false;
    }
  }

  function wireActions(){
    var reload = $('ops-reload');
    if (reload) reload.addEventListener('click', function(){ poll(); });
    var refresh = $('ops-refresh');
    if (refresh) refresh.addEventListener('click', function(){ refreshReadings(refresh); });
    var restart = $('ops-restart');
    if (restart) restart.addEventListener('click', function(){ restartDaemon(restart); });
  }

  /* ------------------------------------------------------------------- polling */

  async function poll(){
    if (running) return;
    running = true;
    var snapshot = null;
    try {
      var response = await fetch(SNAPSHOT, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      snapshot = await response.json();
    } catch (error) {
      snapshot = null;
    }
    if (snapshot) {
      setConnection(true, snapshot);
      try {
        render(snapshot);
        notice('');
      } catch (error) {
        notice('Snapshot rendered partially · ' + message(error), 'fail');
      }
    } else {
      setConnection(false, null);
      notice('Snapshot unavailable · the bridge may be restarting; this page keeps retrying.', 'fail');
      syncRestart(null);
    }
    running = false;
    clearTimeout(timer);
    timer = setTimeout(poll, doc.hidden ? POLL_HIDDEN : POLL_VISIBLE);
  }

  function start(){
    wireTheme();
    wireActions();
    if (!TOKEN) notice('This page is missing its per-process token, so the daemon actions will be refused.', 'fail');
    doc.addEventListener('visibilitychange', function(){
      if (doc.hidden) return;
      clearTimeout(timer);
      poll();
    });
    poll();
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();
})();
