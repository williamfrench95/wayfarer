'use strict';

// The Wayfarer console formats model output and trajectory metadata in the
// browser, inside its own IIFE. This suite drives that IIFE through a small
// offscreen document, so the rich Markdown formatter, the trajectory pane and
// the Context native section are exercised without a bridge, a provider or a
// socket: every request is answered from a literal envelope. The point of the
// suite is safety and honesty — DOM-only formatting, an http(s) link allowlist
// and no invented subagent chat, resume command or desktop URL.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'bridge-ui', 'wayfarer.js'), 'utf8');
const TOKEN = 'a'.repeat(64);
// The page carries three separate metas; the console reads the token, the API base
// and the Operations URL from one each, so the fixture answers them one by one.
const BASE = '/dashboard/api/chat';
const OPERATIONS = '/dashboard?view=operations';
const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const NATIVE_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LAST_MESSAGE_ID = '99999999-8888-4777-8666-555555555555';

class FakeText {
  constructor(value) {
    this.nodeType = 3;
    this.parentNode = null;
    this._text = String(value);
  }
  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); }
}

// A deliberately small element: only the surface wayfarer.js touches, with
// textContent as a real child list so `clear()` and `lastChild` behave.
class FakeElement {
  constructor(tag, owner) {
    this.nodeType = 1;
    this.ownerDocument = owner;
    this.localName = String(tag).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.childNodes = [];
    this.attributes = {};
    this.parentNode = null;
    this.className = '';
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.type = '';
    this.onclick = null;
  }
  get children() { return this.childNodes.filter(child => child.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get textContent() { return this.childNodes.map(child => child.textContent).join(''); }
  set textContent(value) {
    this.childNodes = [];
    if (value !== '') this.appendChild(new FakeText(value));
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    const at = this.childNodes.indexOf(reference);
    child.parentNode = this;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    return child;
  }
  removeChild(child) {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) this.childNodes.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name, value) { this.attributes[String(name)] = String(value); }
  getAttribute(name) {
    const key = String(name);
    return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null;
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  select() {}
  click() { return typeof this.onclick === 'function' ? this.onclick() : undefined; }
  descendants() {
    const found = [];
    for (const child of this.childNodes) {
      if (child.nodeType !== 1) continue;
      found.push(child, ...child.descendants());
    }
    return found;
  }
  querySelector(selector) {
    return this.descendants().find(element => element.localName === String(selector).toLowerCase()) || null;
  }
  querySelectorAll(selector) {
    return this.descendants().filter(element => element.localName === String(selector).toLowerCase());
  }
}

const findAll = (root, predicate) => {
  const found = [];
  for (const element of root.descendants()) if (predicate(element)) found.push(element);
  return found;
};
const byClass = (root, className) => findAll(root, element => element.className === className);
const byTag = (root, tag) => findAll(root, element => element.localName === tag);
const buttonLabelled = (root, label) =>
  findAll(root, element => element.localName === 'button' && element.textContent === label);
/* The fake element stores attributes in a plain map, so a tooltip can be read
   back the same way the browser exposes it on the real DOM. */
const attrsOf = element => Object.assign({}, element.attributes);

function withTimeout(promise, ms, message) {
  let timer = null;
  const guard = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function assistant(content, trajectory) {
  return {
    id: LAST_MESSAGE_ID,
    role: 'assistant',
    content,
    provider: 'codex',
    model: 'gpt-6-astra',
    createdAt: 1700000000000,
    trajectory: trajectory || []
  };
}

// One offscreen console per fixture. The session list holds a single
// conversation, so boot() opens it and renders the detail envelope.
function createHarness(options = {}) {
  const settings = Object.assign({
    messages: [],
    partialText: '',
    nativeControl: null,
    nativeSessions: [],
    lastMessageId: LAST_MESSAGE_ID,
    turn: null
  }, options);

  const doc = {
    hidden: false,
    _ids: new Map(),
    _meta: new Map(),
    createElement: tag => new FakeElement(tag, doc),
    createElementNS: (_namespace, tag) => new FakeElement(tag, doc),
    createTextNode: value => new FakeText(value),
    getElementById: id => doc._ids.get(id) || null,
    // Answer the exact meta name that was asked for. Handing every
    // `meta[name=...]` query the token element made wayfarer-base read the
    // nonce, so every request went to /<nonce>/sessions/... instead of the
    // page's own /dashboard/api/chat.
    querySelector: selector => {
      const named = /^meta\[name="([^"]+)"\]$/.exec(String(selector));
      return named ? doc._meta.get(named[1]) || null : null;
    },
    addEventListener() {}
  };

  // Every id the console looks up exists, and each one carries the icon and
  // label children the real document's buttons ship with.
  const lookup = /getElementById\(\s*['"]([^'"]+)['"]/g;
  let matched = lookup.exec(SOURCE);
  while (matched) {
    const element = new FakeElement('div', doc);
    element.appendChild(new FakeElement('span', doc));
    element.appendChild(new FakeElement('span', doc));
    doc._ids.set(matched[1], element);
    matched = lookup.exec(SOURCE);
  }
  doc.body = new FakeElement('body', doc);
  const composerHost = new FakeElement('section', doc);
  composerHost.appendChild(doc.getElementById('wf-composer'));
  const addMeta = (name, content) => {
    const element = new FakeElement('meta', doc);
    element.setAttribute('name', name);
    element.setAttribute('content', content);
    doc._meta.set(name, element);
    return element;
  };
  addMeta('dashboard-token', TOKEN);
  addMeta('wayfarer-base', BASE);
  addMeta('wayfarer-operations', OPERATIONS);

  const requests = [];
  const clipboard = [];
  const session = {
    id: SESSION_ID,
    title: 'Fixture conversation',
    mode: 'plan',
    updatedAt: 1700000000000,
    messages: settings.messages,
    turn: settings.turn,
    projectId: settings.projectId || null, workspaceId: settings.workspaceId || null,
    nativeControl: settings.nativeControl,
    nativeSessions: settings.nativeSessions,
    lastMessageId: settings.lastMessageId
  };
  const envelope = {
    session,
    pendingInteractions: settings.pendingInteractions || [],
    partialText: settings.partialText,
    interactions: []
  };

  let detailServed = null;
  const served = new Promise(resolve => { detailServed = resolve; });
  const respond = payload => Promise.resolve({ ok: true, status: 200, json: async () => payload });

  const fetchStub = async (url, init) => {
    const target = String(url);
    requests.push({
      url: target,
      method: (init && init.method) || 'GET',
      body: init && init.body ? JSON.parse(init.body) : null
    });
    // A handoff POST records the native session and answers with the session as
    // it stood: the console offers its own deep link only after this accepted
    // POST, and a conversation that is handed to the provider shows up as
    // externally controlled on the payload that follows, not on this reply.
    if (target.endsWith('/handoff')) return respond({ session: Object.assign({}, session, { nativeControl: 'external' }) });
    if (target.endsWith('/reclaim')) return respond({ session: Object.assign({}, session, { nativeControl: null }) });
    if (target.indexOf('/sessions/') >= 0) { detailServed(); return respond(envelope); }
    if (target.endsWith('/sessions')) {
      return respond({
        sessions: [{ id: SESSION_ID, title: session.title, updatedAt: session.updatedAt, mode: 'plan', projectId: session.projectId, workspaceId: session.workspaceId, pending: 0 }],
        capabilities: { codex: true, claude: true, deepseek: true, agy: true, dsh: true, projectExecution: true }
      });
    }
    if (target.endsWith('/projects')) return respond({ projects: settings.projects || [] });
    return respond({});
  };

  const window_ = {
    __WAYFARER__: { token: TOKEN },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { reload() { throw new Error('the console must not reload itself here'); } },
    prompt: () => null,
    confirm: () => true,
    addEventListener() {}
  };

  const context = {
    window: window_,
    document: doc,
    navigator: { clipboard: { writeText: async value => { clipboard.push(value); } } },
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: fetchStub,
    AbortController
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'bridge-ui/wayfarer.js' });

  return {
    doc,
    window: window_,
    requests,
    clipboard,
    el: id => doc.getElementById(id),
    thread: () => doc.getElementById('wf-thread'),
    context_: () => doc.getElementById('wf-context'),
    // The console answers a click with an awaited request, so a test that
    // reads the drawer right after a click owes the fixture a bounded flush.
    async settle() {
      for (let turn = 0; turn < 15; turn += 1) await new Promise(resolve => setImmediate(resolve));
    },
    async ready() {
      await withTimeout(served, 4000, 'the console never asked for the conversation detail');
      await this.settle();
    }
  };
}

const MARKDOWN = [
  '# Release notes',
  '',
  'A paragraph with **bold**, *emphasis*, `code`, and a [link](https://example.com/x).',
  'A bare https://example.com/plain URL.',
  '',
  'Unsafe [click](javascript:alert) and a parenthesised [odd](javascript:alert(1)) target.',
  '',
  '- first',
  '- [x] done task',
  '- [ ] open task',
  '',
  '1. one',
  '2. two',
  '',
  '> quoted line',
  '',
  '| col | val |',
  '| --- | --- |',
  '| a | 1 |',
  '',
  '```js',
  'const answer = 42; // note',
  '```',
  '',
  '![diagram](https://example.com/diagram.png)',
  '',
  '<script>alert(1)</script>'
].join('\n');

test('the formatter builds DOM nodes and never trusts the message as HTML', async () => {
  const ui = createHarness({ messages: [assistant(MARKDOWN)] });
  await ui.ready();
  const thread = ui.thread();

  const headings = byTag(thread, 'h3');
  assert.equal(headings.length, 1);
  assert.equal(headings[0].textContent, 'Release notes');
  assert.equal(byTag(thread, 'strong')[0].textContent, 'bold');
  assert.equal(byTag(thread, 'em')[0].textContent, 'emphasis');
  assert.ok(byClass(thread, 'wf-md-code').some(element => element.textContent === 'code'));

  // Raw markup and image syntax stay inert: no element is created from them.
  assert.equal(byTag(thread, 'script').length, 0);
  assert.equal(byTag(thread, 'img').length, 0);
  assert.equal(byTag(thread, 'iframe').length, 0);
  assert.ok(thread.textContent.includes('<script>alert(1)</script>'));
  assert.ok(thread.textContent.includes('[image not shown: diagram]'));
});

test('only http(s) targets become links, and the rest keeps its text', async () => {
  const ui = createHarness({ messages: [assistant(MARKDOWN)] });
  await ui.ready();
  const thread = ui.thread();
  const anchors = byTag(thread, 'a');

  assert.deepEqual(anchors.map(anchor => anchor.getAttribute('href')),
    ['https://example.com/x', 'https://example.com/plain']);
  assert.ok(anchors.every(anchor => anchor.getAttribute('target') === '_blank'
    && anchor.getAttribute('rel') === 'noopener noreferrer'));
  assert.ok(anchors.every(anchor => /^https:\/\//.test(anchor.getAttribute('href'))));
  assert.ok(thread.textContent.includes('click (javascript:alert)'));
  assert.ok(thread.textContent.includes('[odd](javascript:alert(1))'));
});

test('lists, task lists, quotes and tables are real elements', async () => {
  const ui = createHarness({ messages: [assistant(MARKDOWN)] });
  await ui.ready();
  const thread = ui.thread();

  const bullets = byTag(thread, 'ul');
  assert.equal(bullets.length, 1);
  const items = byTag(bullets[0], 'li');
  assert.deepEqual(items.map(item => item.className), ['', 'wf-md-task', 'wf-md-task']);
  assert.equal(items[0].textContent, 'first');

  const boxes = byTag(thread, 'input');
  assert.equal(boxes.length, 2);
  assert.deepEqual(boxes.map(box => box.getAttribute('type')), ['checkbox', 'checkbox']);
  assert.deepEqual(boxes.map(box => box.checked), [true, false]);
  assert.deepEqual(boxes.map(box => box.disabled), [true, true]);

  const ordered = byTag(thread, 'ol');
  assert.equal(ordered.length, 1);
  assert.deepEqual(byTag(ordered[0], 'li').map(item => item.textContent), ['one', 'two']);

  const quotes = byTag(thread, 'blockquote');
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].className, 'wf-md-quote');
  assert.equal(quotes[0].textContent, 'quoted line');

  const tables = byTag(thread, 'table');
  assert.equal(tables.length, 1);
  assert.equal(tables[0].className, 'wf-md-table');
  assert.deepEqual(byTag(tables[0], 'th').map(cell => cell.textContent), ['col', 'val']);
  assert.deepEqual(byTag(tables[0], 'td').map(cell => cell.textContent), ['a', '1']);
});

test('a fenced block keeps its language, its bytes, its tokens and its copy control', async () => {
  const ui = createHarness({ messages: [assistant(MARKDOWN)] });
  await ui.ready();
  const box = byClass(ui.thread(), 'wf-code')[0];

  assert.ok(byTag(box, 'span').some(span => span.textContent === 'js'));
  const code = byTag(box, 'code')[0];
  assert.equal(code.textContent, 'const answer = 42; // note');
  assert.deepEqual(byClass(box, 'wf-tok-k').map(span => span.textContent), ['const']);
  assert.deepEqual(byClass(box, 'wf-tok-c').map(span => span.textContent), ['// note']);
  assert.deepEqual(byClass(box, 'wf-tok-n').map(span => span.textContent), ['42']);

  const copy = byTag(box, 'button')[0];
  assert.equal(copy.textContent, 'Copy');
  await copy.onclick();
  assert.deepEqual(ui.clipboard, ['const answer = 42; // note']);
  assert.equal(copy.textContent, 'Copied');
});

test('an open fence in a streaming partial still renders as a code block', async () => {
  const ui = createHarness({ partialText: '```js\nconst streaming = true\n' });
  await ui.ready();
  const stream = byClass(ui.thread(), 'wf-stream')[0];

  assert.ok(stream, 'the streaming node must render');
  const code = byTag(stream, 'code')[0];
  assert.equal(code.textContent, 'const streaming = true\n');
  assert.equal(byClass(stream, 'wf-caret').length, 1);
  assert.equal(byClass(stream, 'wf-tok-k')[0].textContent, 'const');
});

const TRAJECTORY = [
  {
    id: 'step-1',
    model: 'gpt-6-astra',
    status: 'completed',
    kind: 'tool',
    startedAt: 1700000000000,
    durationMs: 1200
  },
  {
    id: 'step-2',
    model: 'gpt-6-astra',
    status: 'completed',
    kind: 'tool',
    startedAt: 1700000000500,
    durationMs: 800,
    messages: [{ role: 'assistant', content: 'child says **hello**' }]
  }
];

test('the trajectory pill opens the right pane and never invents a child chat', async () => {
  const ui = createHarness({ messages: [assistant('Answer', TRAJECTORY)] });
  await ui.ready();

  const pill = buttonLabelled(ui.thread(), 'Trajectory · 2')[0];
  assert.ok(pill, 'the message must carry a trajectory pill');
  /* One message opens one inspector: exactly one activity pill, and no second
     full-width step list duplicating the pane the pill reaches. */
  assert.equal(buttonLabelled(ui.thread(), 'Trajectory · 2').length, 1, 'the message must expose exactly one activity pill');
  assert.equal(byClass(ui.thread(), 'wf-steps').length, 0, 'an ordinary message must not duplicate the steps as a full-width list');
  assert.equal(pill.className, 'wf-btn ghost');
  assert.equal(pill.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.context_().hidden, true);

  pill.onclick();
  assert.equal(ui.el('wf-body').getAttribute('data-context'), 'open');
  assert.equal(ui.context_().hidden, false);
  // The drawer carries the pane under a label header, and the pill in the thread
  // is the control that reports the selection, so both halves are checked here.
  const paneHead = byClass(ui.context_(), 'wf-panel-head')
    .find(candidate => candidate.textContent.includes('Trajectory'));
  assert.ok(paneHead, 'the Context drawer must carry the Trajectory pane header');
  assert.equal(buttonLabelled(ui.thread(), 'Trajectory · 2')[0].getAttribute('aria-pressed'), 'true');

  const panel = byClass(ui.context_(), 'wf-panel')
    .find(candidate => candidate.textContent.includes('Recorded by the bridge for'));
  assert.ok(panel, 'the trajectory panel must land in the Context drawer');
  assert.ok(panel.textContent.includes('gpt-6-astra'));
  assert.ok(panel.textContent.includes('completed'));
  // The step with no recorded child chat says so instead of inventing one.
  assert.ok(panel.textContent.includes('Tool event details only — this step reports no child chat'));
  // The step that does carry a child message renders exactly that message.
  assert.ok(panel.textContent.includes('Child chat recorded on this step (messages)'));
  assert.ok(panel.textContent.includes('child says hello'));
  assert.equal(byTag(panel, 'strong').length, 1);
});

test('a poll that rewrites the Context panels keeps the selected trajectory', async () => {
  const ui = createHarness({ messages: [assistant('Answer', TRAJECTORY)] });
  await ui.ready();
  buttonLabelled(ui.thread(), 'Trajectory · 2')[0].onclick();
  const panel = byClass(ui.context_(), 'wf-panel')
    .find(candidate => candidate.textContent.includes('Recorded by the bridge for'));
  assert.ok(panel);

  // "All conversations" is a render() path that rewrites every auto-rendered
  // Context panel, which is what a polling refresh does.
  const all = byClass(ui.el('wf-projects'), 'wf-project')[0];
  all.onclick();

  const after = byClass(ui.context_(), 'wf-panel')
    .find(candidate => candidate.textContent.includes('Recorded by the bridge for'));
  assert.equal(after, panel, 'the trajectory panel must survive the re-render');
  assert.equal(ui.context_().hidden, false);
  assert.equal(buttonLabelled(ui.thread(), 'Trajectory · 2')[0].getAttribute('aria-pressed'), 'true');
});

// A stored assistant message can be empty when its turn ended in a terminal
// failure. The thread then owes the reader fixed safe wording instead of a
// blank bubble, and the wording is decided by the status word alone.
test('an empty failed assistant message renders the fixed failure text', async () => {
  const failed = assistant('');
  failed.trajectory = [
    { id: 'step-1', status: 'completed' },
    { id: 'step-2', status: 'error', error: 'provider exploded: sk-secret-token', detail: 'raw diagnostic' }
  ];
  const ui = createHarness({ messages: [failed] });
  await ui.ready();

  const line = byClass(ui.thread(), 'wf-msg-fail')[0];
  assert.ok(line, 'an empty failed assistant message must carry the fixed failure text');
  assert.equal(line.textContent, 'This turn failed without a recorded reply. Your messages are saved; try sending again.');
  assert.ok(ui.thread().textContent.includes('Trajectory · 2'), 'the recorded steps stay visible');
});

test('a timed-out empty message says so and partial output is never replaced', async () => {
  const timedOut = assistant('');
  timedOut.trajectory = [{ id: 'step-1', status: 'timeout' }];
  const ui = createHarness({ messages: [timedOut] });
  await ui.ready();

  assert.equal(
    byClass(ui.thread(), 'wf-msg-fail')[0].textContent,
    'This turn timed out without a recorded reply. Your messages are saved; try sending again.'
  );

  const partial = assistant('Partial output so far');
  partial.trajectory = [{ id: 'step-1', status: 'error' }];
  const partialUi = createHarness({ messages: [partial] });
  await partialUi.ready();

  assert.equal(byClass(partialUi.thread(), 'wf-msg-fail').length, 1);
  assert.match(byClass(partialUi.thread(), 'wf-msg-fail')[0].textContent, /stopped before completion/);
  assert.ok(partialUi.thread().textContent.includes('Partial output so far'));
  assert.ok(!partialUi.thread().textContent.includes('failed without a recorded reply'));
});

test('the failure wording is fixed in source and never reads the step error or detail', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'bridge-ui', 'wayfarer.js'), 'utf8');
  const helper = source.slice(source.indexOf('function messageFailure'), source.indexOf('function messageNode'));
  assert.ok(helper.includes('This turn failed without a recorded reply. Your messages are saved; try sending again.'));
  assert.ok(helper.includes('This turn timed out without a recorded reply. Your messages are saved; try sending again.'));
  assert.ok(!helper.includes('step.error'));
  assert.ok(!helper.includes('step.detail'));
});

test('a non-empty or non-terminal assistant message is left exactly as stored', async () => {
  const empty = assistant('');
  empty.trajectory = [{ id: 'step-1', status: 'completed' }];
  const ui = createHarness({ messages: [empty] });
  await ui.ready();

  assert.equal(byClass(ui.thread(), 'wf-msg-fail').length, 0);
  assert.ok(buttonLabelled(ui.thread(), 'Trajectory · 1')[0], 'the empty completed message still shows its steps');
});

test('the Context native section shows the reported ids and offers only a real command', async () => {
  const ui = createHarness({
    messages: [assistant('Answer')],
    nativeSessions: [{ provider: 'codex', id: NATIVE_UUID }]
  });
  await ui.ready();
  const pane = ui.context_();

  assert.ok(pane.textContent.includes('Native local session'));
  assert.ok(pane.textContent.includes('unverified'));
  assert.ok(pane.textContent.includes(NATIVE_UUID));
  assert.ok(pane.textContent.includes('Last message id: ' + LAST_MESSAGE_ID));
  assert.ok(pane.textContent.includes('codex resume ' + NATIVE_UUID));
  // The deep link only exists after a handoff was accepted.
  assert.equal(byTag(pane, 'a').filter(anchor => String(anchor.getAttribute('href')).startsWith('codex://')).length, 0);

  const copy = byClass(pane, 'wf-link').find(element => element.textContent === 'Copy');
  await copy.onclick();
  assert.deepEqual(ui.clipboard, ['codex resume ' + NATIVE_UUID]);
});

test('an id that could smuggle a shell flag is shown but never turned into a command', async () => {
  const ui = createHarness({
    messages: [assistant('Answer')],
    nativeSessions: [{ provider: 'codex', id: '--help; rm -rf /' }]
  });
  await ui.ready();
  const pane = ui.context_();

  assert.ok(pane.textContent.includes('--help; rm -rf /'));
  assert.ok(pane.textContent.includes('no command'));
  assert.ok(!pane.textContent.includes('codex resume'));
  assert.ok(pane.textContent.includes('No provider session with a known handoff'));
});

test('the Codex handoff posts first and only then offers the deep link', async () => {
  const ui = createHarness({
    messages: [assistant('Answer')],
    nativeSessions: [{ provider: 'codex', id: NATIVE_UUID }]
  });
  await ui.ready();
  const pane = ui.context_();

  const action = buttonLabelled(pane, 'Open in Codex…')[0];
  assert.ok(action, 'the Codex handoff control must exist before the handoff');
  assert.equal(ui.requests.filter(request => request.url.endsWith('/handoff')).length, 0);
  assert.equal(byTag(pane, 'a').length, 0);

  await action.onclick();
  await ui.settle();

  const posted = ui.requests.filter(request => request.url.endsWith('/handoff'));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].method, 'POST');
  assert.deepEqual(posted[0].body, { provider: 'codex' });
  assert.equal(posted[0].url, BASE + '/sessions/' + SESSION_ID + '/handoff');

  const links = byTag(ui.context_(), 'a');
  assert.deepEqual(links.map(anchor => anchor.getAttribute('href')), ['codex://threads/' + NATIVE_UUID]);
  // The page never follows the link itself, and never opens anything else.
  assert.equal(ui.requests.filter(request => request.url.startsWith('codex://')).length, 0);
});

test('external control blocks turns and offers a reclaim checkpoint', async () => {
  const ui = createHarness({
    messages: [assistant('Answer')],
    nativeSessions: [{ provider: 'codex', id: NATIVE_UUID }],
    nativeControl: 'external'
  });
  await ui.ready();
  const pane = ui.context_();

  assert.equal(ui.el('wf-send').disabled, true);
  assert.match(ui.el('wf-status').textContent, /Controlled outside the dashboard/);
  assert.ok(pane.textContent.includes('not imported'));
  assert.ok(pane.textContent.includes('external'));
  assert.equal(buttonLabelled(pane, 'Open in Codex…').length, 0);

  const reclaim = buttonLabelled(pane, 'Start new dashboard checkpoint')[0];
  assert.ok(reclaim, 'the reclaim control must carry its own wording');
  await reclaim.onclick();
  await ui.settle();
  const posted = ui.requests.filter(request => request.url.endsWith('/reclaim'));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].method, 'POST');
  assert.equal(posted[0].url, BASE + '/sessions/' + SESSION_ID + '/reclaim');
});

// The message head keeps the raw provider and model: the compact treatment may
// hide them behind a tooltip, but it must never drop what the bridge reported.
test('a message head names the reported provider and model in the DOM', async () => {
  const ui = createHarness({ messages: [assistant('Ready.')] });
  await ui.ready();
  const head = byClass(ui.thread(), 'wf-msg-head')[0];
  assert.ok(head, 'the message must carry a head');
  const text = head.textContent;
  const searchable = [text, JSON.stringify(attrsOf(head))].join(' | ')
    + head.descendants().map(node => JSON.stringify(attrsOf(node))).join(' | ');
  assert.ok(/codex/i.test(searchable), 'the head must name the reported provider, got ' + searchable);
  assert.ok(/gpt-6-astra/i.test(searchable), 'the head must name the reported model, got ' + searchable);
  assert.ok(/Assistant/.test(text), 'the head must still name the role, got ' + text);
});

// The compact head may quiet the model down, but not behind a second click:
// the role, provider and full model all have to stay in the head's own tooltip
// and accessible name, and the short label has to carry the full id it stands
// for. Nothing reported by the bridge may be dropped by the compaction.
test('a compact message head carries its full metadata as tooltip and accessible name', async () => {
  const ui = createHarness({ messages: [assistant('Ready.')] });
  await ui.ready();
  const head = byClass(ui.thread(), 'wf-msg-head')[0];
  assert.ok(head, 'the message must carry a head');
  for (const key of ['title', 'aria-label']) {
    const meta = String(head.getAttribute(key) || '');
    assert.ok(/Assistant/.test(meta), 'the head ' + key + ' must carry the role, got ' + meta);
    assert.ok(/codex/i.test(meta), 'the head ' + key + ' must carry the provider, got ' + meta);
    assert.ok(/gpt-6-astra/i.test(meta), 'the head ' + key + ' must carry the full model, got ' + meta);
  }
  const model = byClass(head, 'wf-msg-model')[0];
  assert.ok(model, 'the compact head must keep the dedicated model span');
  assert.equal(model.textContent, 'Astra', 'a known model family must read as its short label');
  assert.match(String(model.getAttribute('title') || ''), /gpt-6-astra/, 'the short label must carry the full id as a tooltip');
  assert.match(String(model.getAttribute('aria-label') || ''), /gpt-6-astra/, 'the short label must carry the full id as an accessible name');
  assert.equal(byClass(head, 'wf-msg-when').length, 1, 'the head must keep the time as its own span');
});

// The trajectory inspector is the one place a step is shown, and the single
// activity pill is the control that opens it. The pill must reach the same
// existing pane the thread has always exposed, and a failed turn must stay
// visible in the thread.
test('a recorded trajectory is reachable through its pill, and a failed turn stays visible', async () => {
  const ui = createHarness({ messages: [assistant('Answer', TRAJECTORY)] });
  await ui.ready();
  const pill = buttonLabelled(ui.thread(), 'Trajectory · 2')[0];
  assert.ok(pill, 'the message must carry a trajectory pill');
  await pill.onclick();
  await ui.settle();
  assert.equal(pill.getAttribute('aria-pressed'), 'true', 'the pill must read as pressed once its pane is open');
  const paneHead = byClass(ui.context_(), 'wf-panel-head')
    .find(head => head.descendants().some(node => node.textContent === 'Trajectory'));
  assert.ok(paneHead, 'the trajectory pane must open in the Context drawer');
  const pane = byClass(ui.context_(), 'wf-panel')
    .find(panel => panel.descendants().some(node => node.textContent === 'Trajectory'));
  assert.ok(pane && /Trajectory|Recorded by the bridge/.test(pane.textContent), 'the pane must carry the recorded steps');

  const failed = createHarness({ messages: [assistant('', [{ id: 'step-1', status: 'error' }])] });
  await failed.ready();
  const line = byClass(failed.thread(), 'wf-msg-fail')[0];
  assert.ok(line, 'a terminal failure must leave a visible line in the thread');
  assert.ok(/failed without a recorded reply/i.test(line.textContent), 'the failure must be named in words, got ' + line.textContent);
});


test('permission card exposes the exact scope and submits an offered session decision once', async () => {
  const card = { id: 'approval-1', kind: 'approval', provider: 'codex', action: 'permissions',
    details: { canAllowSession: true, requestedAccess: '{"fileSystem":{"write":["/fixture"]}}', reason: 'Run tests in the approved fixture' } };
  const ui = createHarness({ messages: [], pendingInteractions: [card] });
  await ui.ready();
  const dock = byClass(ui.el('wf-composer').parentNode, 'wf-question-dock')[0];
  assert.ok(dock.textContent.includes('/fixture'));
  assert.ok(dock.textContent.includes('Technical details'));
  const button = byTag(dock, 'button').find(b => b.textContent === 'Allow for session');
  assert.ok(button);
  button.onclick();
  await ui.settle();
  const posts = ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/interactions/approval-1'));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { decision: 'allow_session' });
});

test('ordinary approval cards do not invent session approval', async () => {
  const ui = createHarness({ messages: [], pendingInteractions: [{ id: 'approval-2', kind: 'approval', provider: 'codex',
    action: 'commandExecution', details: { command: 'node --test' } }] });
  await ui.ready();
  const dock = byClass(ui.el('wf-composer').parentNode, 'wf-question-dock')[0];
  assert.ok(dock.textContent.includes('node --test'));
  assert.ok(!byTag(dock, 'button').some(b => b.textContent === 'Allow for session'));
});

test('project development access keeps full paths and sends only explicit scope choices', async () => {
 const project={id:'project-fixture',name:'Project fixture',execution:{defaultWorkspaceId:'one',workspaces:[{id:'one',label:'One',path:'C:\\dev\\trees\\one'},{id:'two',label:'Two',path:'C:\\dev\\trees\\two'}],repositories:[{id:'repo',path:'C:\\dev\\source',worktreeRoot:'C:\\dev\\trees'}],cacheRoots:['C:\\dev\\cache'],networkAccess:true}};
 const ui=createHarness({projectId:project.id,workspaceId:'two',projects:[project]});await ui.ready();
 const access=byTag(ui.el('wf-projects'),'button').find(x=>x.getAttribute('aria-label')==='Development access for Project fixture');
 assert.ok(access,'project has compact access control');access.onclick();
 const panel=byClass(ui.doc.body,'wf-project-access-panel')[0];assert.ok(panel);
 const areas=byTag(panel,'textarea');assert.equal(areas[0].value,'C:\\dev\\trees\\one\nC:\\dev\\trees\\two');
 const save=byTag(panel,'button').find(x=>x.textContent==='Trust these workspaces');await save.onclick();
 const sent=ui.requests.find(x=>x.url.endsWith('/projects/'+project.id+'/access'));
 assert.deepEqual(sent.body.workspacePaths,project.execution.workspaces.map(w=>w.path));
 assert.deepEqual(sent.body.cacheRoots,project.execution.cacheRoots);assert.equal(sent.body.networkAccess,true);
 const select=byTag(ui.el('wf-composer'),'select').find(x=>x.getAttribute('aria-label')==='Workspace for the next message');
 assert.ok(select);assert.equal(select.value,'two');
});

test('current running mode and workspace are separate from next-message selection', async () => {
 const ui=createHarness({turn:{id:NATIVE_UUID,mode:'build',status:'running',workspace:{id:'one',label:'Licensing app',path:'C:\\dev\\trees\\one'},trajectory:[]}});await ui.ready();
 const badge=byClass(ui.el('wf-status'),'wf-running-scope')[0];assert.ok(badge);
 assert.equal(badge.textContent,'Current: build · Licensing app');assert.equal(badge.title,'C:\\dev\\trees\\one');
});
