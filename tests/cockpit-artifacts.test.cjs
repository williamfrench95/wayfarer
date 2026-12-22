'use strict';

/*
 * Focused regressions for cockpit-artifacts.cjs.
 *
 * The tests never open a viewer, never launch a process and never depend on the
 * applications installed on this machine: every open goes through an injected
 * launch recorder, and the only test that exercises `defaultLaunch` drives it
 * with a fake spawn. Temporary files live under the OS temp directory and are
 * removed afterwards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TOOL_NAME,
  artifactSchema,
  validateArtifactArgs,
  openArtifact,
  denialReason,
  classifyArtifact,
  isContainedIn,
  resolveTrustedWorktree,
  encodePowerShellScript,
  defaultLaunch,
  OPEN_WITH_DEFAULT_APP_SCRIPT,
  DEFAULTS,
} = require('../src/workspace/cockpit-artifacts.cjs');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-artifacts-'));
const worktree = path.join(tempRoot, 'worktree');
fs.mkdirSync(worktree, { recursive: true });

const OS_ROOT = process.env.SystemRoot || 'C:\\Windows';
// Point the app-local roots at a directory that does not exist so the VS Code
// candidates never resolve and the text fallback is deterministic.
const ENV = {
  SystemRoot: OS_ROOT,
  LOCALAPPDATA: path.join(tempRoot, 'no-vscode'),
  ProgramFiles: path.join(tempRoot, 'no-vscode'),
  'ProgramFiles(x86)': path.join(tempRoot, 'no-vscode'),
};

test.after(() => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

function makeFile(relative, contents) {
  const absolute = path.join(worktree, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents === undefined ? 'artifact body\n' : contents);
  return absolute;
}

function recorder(result) {
  const calls = [];
  const launch = async options => {
    calls.push(options);
    return result === undefined ? { ok: true, pid: 4242 } : result;
  };
  return { calls, launch };
}

function runOpen(args, options = {}) {
  const { launch, calls } = recorder(options.launchResult);
  return openArtifact(Object.assign({
    arguments: args,
    worktree,
    platform: 'win32',
    env: ENV,
    launch,
  }, options.overrides)).then(result => Object.assign(result, { calls }));
}

function errorOf(result) {
  assert.equal(result.status, 'error', 'expected an error result: ' + result.text);
  assert.equal(result.kind, TOOL_NAME);
  assert.equal(result.isError, true);
  return JSON.parse(result.text).error;
}

function codeOf(result) {
  return errorOf(result).code;
}

function valid(args) {
  const outcome = validateArtifactArgs(args);
  assert.equal(outcome.ok, true, 'expected valid args: ' + JSON.stringify(outcome));
  return outcome.value;
}

function invalid(args, code) {
  const outcome = validateArtifactArgs(args);
  assert.equal(outcome.ok, false, 'expected invalid args: ' + JSON.stringify(outcome));
  assert.equal(outcome.error.code, code);
  return outcome.error;
}

/* ----------------------------------------------------------------- schema -- */

test('artifactSchema is the closed {path} shape', () => {
  assert.equal(artifactSchema.title, 'open_artifact');
  assert.equal(artifactSchema.type, 'object');
  assert.equal(artifactSchema.additionalProperties, false);
  assert.deepEqual(artifactSchema.required, ['path']);
  assert.deepEqual(Object.keys(artifactSchema.properties), ['path']);
  assert.equal(artifactSchema.properties.path.type, 'string');
  assert.equal(artifactSchema.properties.path.maxLength, DEFAULTS.maxPathLength);
});

/* ------------------------------------------------------------- validation -- */

test('validateArtifactArgs accepts an ordinary worktree-relative file', () => {
  assert.deepEqual(valid({ path: 'docs/report.md' }), { path: 'docs/report.md' });
  assert.deepEqual(valid({ path: 'out\\final\\mix notes.txt' }), { path: 'out\\final\\mix notes.txt' });
  assert.deepEqual(valid({ path: 'C:\\dev\\wt\\docs\\report.pdf' }), { path: 'C:\\dev\\wt\\docs\\report.pdf' });
});

test('validateArtifactArgs rejects bad shapes', () => {
  assert.equal(invalid(null, 'invalid_arguments').code, 'invalid_arguments');
  assert.equal(invalid([], 'invalid_arguments').code, 'invalid_arguments');
  assert.equal(invalid({ path: 'a.md', command: 'calc' }, 'unknown_field').code, 'unknown_field');
  assert.equal(invalid({}, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: 7 }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: '' }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: 'a\u0000b.md' }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: ' docs/report.md' }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: 'docs/report.md' + 'x'.repeat(DEFAULTS.maxPathLength) }, 'path_too_long').code, 'path_too_long');
  assert.equal(invalid({ path: 'docs/evil.md.' }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: 'docs/evil.md:stream' }, 'invalid_path').code, 'invalid_path');
  assert.equal(invalid({ path: 'C:docs/report.md' }, 'url_denied').code, 'url_denied');
});

test('validateArtifactArgs rejects traversal, network, device and URL shapes', () => {
  assert.equal(invalid({ path: '../escape/report.md' }, 'path_traversal').code, 'path_traversal');
  assert.equal(invalid({ path: 'docs/../../escape.md' }, 'path_traversal').code, 'path_traversal');
  assert.equal(invalid({ path: '\\\\server\\share\\report.md' }, 'network_path').code, 'network_path');
  assert.equal(invalid({ path: '//server/share/report.md' }, 'network_path').code, 'network_path');
  assert.equal(invalid({ path: '\\\\?\\C:\\dev\\wt\\report.md' }, 'device_path').code, 'device_path');
  assert.equal(invalid({ path: '\\\\.\\PhysicalDrive0' }, 'device_path').code, 'device_path');
  assert.equal(invalid({ path: 'C:\\dev\\wt\\CON.txt' }, 'device_path').code, 'device_path');
  assert.equal(invalid({ path: 'https://example.com/report.pdf' }, 'url_denied').code, 'url_denied');
  assert.equal(invalid({ path: 'file:///C:/dev/wt/report.txt' }, 'url_denied').code, 'url_denied');
  assert.equal(invalid({ path: 'javascript:alert(1)' }, 'url_denied').code, 'url_denied');
  assert.equal(invalid({ path: 'ms-msdt:/id PCWDiagnostic' }, 'url_denied').code, 'url_denied');
});

test('validateArtifactArgs refuses executables, installers, shortcuts and live formats', () => {
  for (const file of [
    'tool.exe', 'lib.dll', 'driver.sys', 'installer.msi', 'setup.msix',
    'shortcut.lnk', 'bookmark.url', 'page.website', 'run.bat', 'run.cmd',
    'launcher.vbs', 'macro.docm', 'macro.xlsm', 'bundle.zip', 'image.iso',
    'clip.mp3', 'movie.mp4', 'art.psd', 'song.als', 'device.amxd',
    'patch.maxpat', 'project.toe', 'composition.resolume', 'project.flp',
    'key.pem', 'store.kdbx', 'cert.pfx', 'app.jar',
  ]) {
    assert.equal(invalid({ path: file }, 'refused_type').code, 'refused_type', file);
    assert.equal(invalid({ path: path.join('nested', file) }, 'refused_type').code, 'refused_type', file);
  }
});

test('validateArtifactArgs refuses secrets, runtime state and protected files', () => {
  for (const file of [
    '.env', '.env.local', 'secrets/token.txt', '.ssh/id_rsa',
    'id_rsa', 'credentials.json', '.netrc', '.git-credentials',
    '.git/config', '.codex/config.toml', '.claude/settings.json',
    '.handoff/note.md', '.handoff-runtime/state.json',
    '.selective-bridge-state/hosts.json', 'runtime/log.txt',
    'data/agent_config.json', 'nested/data/agent_config.json',
  ]) {
    const outcome = validateArtifactArgs({ path: file });
    assert.equal(outcome.ok, false, file);
    assert.equal(outcome.error.code, 'artifact_denied', file);
  }
});

test('validation is pure: it does not require the file to exist', () => {
  assert.deepEqual(valid({ path: 'nothing/here/report.md' }), { path: 'nothing/here/report.md' });
});

test('classifyArtifact separates default-app documents from editor data', () => {
  assert.equal(classifyArtifact('report.pdf').openWith, 'default-application');
  assert.equal(classifyArtifact('chart.PNG').media, 'image');
  assert.equal(classifyArtifact('sheet.xlsx').openWith, 'default-application');
  assert.equal(classifyArtifact('index.html').openWith, 'default-application');
  assert.equal(classifyArtifact('notes.md').openWith, 'text-editor');
  assert.equal(classifyArtifact('script.py').openWith, 'text-editor');
  assert.equal(classifyArtifact('script.ps1').openWith, 'text-editor');
  assert.equal(classifyArtifact('bundle.cjs').openWith, 'text-editor');
  assert.equal(classifyArtifact('LICENSE').openWith, 'text-editor');
});

test('isContainedIn folds case but never matches a sibling prefix', () => {
  assert.equal(isContainedIn('C:\\dev\\wt', 'c:\\DEV\\WT\\out\\a.md').ok, true);
  assert.equal(isContainedIn('C:\\dev\\wt', 'C:\\dev\\wt-extra\\a.md').ok, false);
  assert.equal(isContainedIn('C:\\dev\\wt', 'C:\\dev\\wt').ok, false);
  assert.equal(isContainedIn('C:\\dev\\wt', 'C:\\other\\a.md').ok, false);
});

test('denialReason reports the data/agent_config.json store by pair', () => {
  assert.match(denialReason('data/agent_config.json', 'agent_config.json'), /agent configuration/);
  assert.equal(denialReason('docs/agent_config.md', 'agent_config.md'), null);
});

/* ----------------------------------------------------------- openArtifact -- */

test('non-Windows hosts return an explicit unsupported refusal and never launch', async () => {
  const result = await openArtifact({
    arguments: { path: 'docs/report.md' },
    worktree,
    platform: 'linux',
    env: ENV,
    launch: () => { throw new Error('the launcher must not run'); },
  });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, TOOL_NAME);
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.text).error.code, 'unsupported_platform');
  assert.match(result.text, /Windows only/);
});

test('a missing or malformed trusted worktree is refused', async () => {
  const { calls, launch } = recorder();
  const base = { arguments: { path: 'docs/report.md' }, platform: 'win32', env: ENV, launch };
  assert.equal(codeOf(await openArtifact(base)), 'worktree_unavailable');
  assert.equal(codeOf(await openArtifact(Object.assign({ worktree: 'relative/dir' }, base))), 'worktree_untrusted');
  assert.equal(codeOf(await openArtifact(Object.assign({ worktree: '\\\\server\\share' }, base))), 'worktree_untrusted');
  const filePath = makeFile('not-a-dir.txt');
  assert.equal(codeOf(await openArtifact(Object.assign({ worktree: filePath }, base))), 'worktree_untrusted');
  assert.equal(calls.length, 0);
});

test('an invalid path is refused before the filesystem is touched', async () => {
  const result = await runOpen({ path: 'tool.exe' });
  assert.equal(codeOf(result), 'refused_type');
  assert.equal(result.calls.length, 0);
});

test('missing files, directories and escapes are refused', async () => {
  makeFile('docs/report.md');
  assert.equal(codeOf(await runOpen({ path: 'docs/missing.md' })), 'artifact_missing');
  assert.equal(codeOf(await runOpen({ path: 'docs' })), 'not_a_file');
  assert.equal(codeOf(await runOpen({ path: '../outside.md' })), 'path_traversal');

  const sibling = path.join(tempRoot, 'worktree-extra');
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'secret.md'), 'x');
  assert.equal(codeOf(await runOpen({ path: path.join(sibling, 'secret.md') })), 'path_escape');
});

test('a document opens through the fixed encoded PowerShell helper', async () => {
  const absolute = makeFile('out/summary.pdf');
  const result = await runOpen({ path: 'out/summary.pdf' });
  assert.equal(result.status, 'completed');
  assert.equal(result.kind, TOOL_NAME);
  assert.equal(result.isError, undefined);
  assert.equal(result.calls.length, 1);

  const call = result.calls[0];
  assert.equal(path.basename(call.exe).toLowerCase(), 'powershell.exe');
  assert.equal(path.isAbsolute(call.exe), true);
  assert.equal(call.windowsHide, true);
  assert.equal(call.waitForExit, true, 'the default-app helper is confirmed by its exit code');
  const index = call.argv.indexOf('-EncodedCommand');
  assert.ok(index > 0, 'the helper must use -EncodedCommand');
  const script = Buffer.from(call.argv[index + 1], 'base64').toString('utf16le');
  assert.equal(script, OPEN_WITH_DEFAULT_APP_SCRIPT);
  assert.match(script, /-ErrorAction Stop/, 'the fixed helper must fail loudly');
  assert.equal(script.includes('-Wait'), false, 'the helper must never wait for the viewer');
  assert.equal(script.includes(absolute), false, 'the path must never be script text');
  assert.equal(call.argv.join(' ').includes('summary.pdf'), false, 'the path must never be argv text');
  assert.equal(call.env.WAYFARER_OPEN_ARTIFACT, absolute);

  const payload = JSON.parse(result.text);
  assert.equal(payload.opened, true);
  assert.equal(payload.artifact, 'out/summary.pdf');
  assert.equal(result.text.includes(tempRoot), false, 'no absolute path may appear in the result');
});

test('an image is classified as an image deliverable', async () => {
  makeFile('shots/screen.PNG', 'not really an image');
  const result = await runOpen({ path: 'shots/screen.PNG' });
  assert.equal(result.status, 'completed');
  assert.equal(JSON.parse(result.text).media, 'image');
});

test('source and scripts open as data in an editor, never a shell or association', async () => {
  for (const file of ['app.py', 'hook.js', 'deploy.ps1', 'notes.md', 'Cargo.toml']) {
    const absolute = makeFile(file);
    const result = await runOpen({ path: file });
    assert.equal(result.status, 'completed', file);
    const call = result.calls[0];
    assert.deepEqual(call.argv, [absolute], file);
    assert.equal(Object.prototype.hasOwnProperty.call(call.env, 'WAYFARER_OPEN_ARTIFACT'), false, file);
    const base = path.basename(call.exe).toLowerCase();
    assert.equal(base, 'notepad.exe', file + ' should fall back to Notepad');
    assert.notEqual(base, 'cmd.exe', file);
    assert.notEqual(base, 'powershell.exe', file);
    assert.equal(call.windowsHide, true, file);
    assert.equal(call.waitForExit === undefined || call.waitForExit === false, true,
      file + ' is a long-running viewer and must complete on spawn acknowledgement');
  }
});

test('a verified fixed VS Code install is preferred for text', async () => {
  const local = path.join(tempRoot, 'vscode-local');
  const code = path.join(local, 'Programs', 'Microsoft VS Code', 'Code.exe');
  fs.mkdirSync(path.dirname(code), { recursive: true });
  fs.writeFileSync(code, 'stub');
  const env = Object.assign({}, ENV, { LOCALAPPDATA: local });
  const absolute = makeFile('docs/readme.md');
  const { calls, launch } = recorder();
  const result = await openArtifact({ arguments: { path: 'docs/readme.md' }, worktree, platform: 'win32', env, launch });
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, code);
  assert.deepEqual(calls[0].argv, [absolute]);
  assert.equal(JSON.parse(result.text).via, 'Visual Studio Code');
});

test('a trusted configured editor is used, but one inside the worktree is not', async () => {
  const editors = path.join(tempRoot, 'editors');
  fs.mkdirSync(editors, { recursive: true });
  const trusted = path.join(editors, 'trusted-editor.exe');
  fs.writeFileSync(trusted, 'stub');
  const absolute = makeFile('docs/notes.md');

  const first = await runOpen({ path: 'docs/notes.md' }, { overrides: { editor: trusted } });
  assert.equal(first.status, 'completed');
  assert.equal(first.calls[0].exe, trusted);
  assert.deepEqual(first.calls[0].argv, [absolute]);

  const inside = makeFile('tools/inside-editor.exe');
  const second = await runOpen({ path: 'docs/notes.md' }, { overrides: { editor: inside } });
  assert.equal(second.status, 'completed');
  assert.equal(path.basename(second.calls[0].exe).toLowerCase(), 'notepad.exe');

  const third = await runOpen({ path: 'docs/notes.md' }, { overrides: { editor: 'relative-editor.exe' } });
  assert.equal(path.basename(third.calls[0].exe).toLowerCase(), 'notepad.exe');
});

test('paths with spaces and shell metacharacters are passed as literal data', async () => {
  const name = 'weird & (final) 100% $#!@ name.md';
  const absolute = makeFile(path.join('out', name));
  const result = await runOpen({ path: 'out/' + name });
  assert.equal(result.status, 'completed');
  const call = result.calls[0];
  assert.equal(call.argv.length, 1);
  assert.equal(call.argv[0], absolute);
  assert.equal(call.shell === undefined || call.shell === false, true);
  const base = path.basename(call.exe).toLowerCase();
  assert.notEqual(base, 'cmd.exe');
  assert.equal(JSON.parse(result.text).artifact, 'out/' + name);
});

test('a document with metacharacters keeps the path out of the helper code and argv', async () => {
  const name = 'report & 50% (v2) $x.pdf';
  const absolute = makeFile(path.join('out', name));
  const result = await runOpen({ path: 'out/' + name });
  assert.equal(result.status, 'completed');
  const call = result.calls[0];
  assert.equal(call.waitForExit, true);
  const index = call.argv.indexOf('-EncodedCommand');
  const script = Buffer.from(call.argv[index + 1], 'base64').toString('utf16le');
  assert.equal(script, OPEN_WITH_DEFAULT_APP_SCRIPT);
  assert.equal(script.includes(name), false, 'no metacharacter path may reach script text');
  assert.equal(call.argv.join(' ').includes(name), false, 'no metacharacter path may reach argv');
  assert.equal(call.env.WAYFARER_OPEN_ARTIFACT, absolute, 'the literal path travels by environment');
  assert.equal(call.env.WAYFARER_OPEN_ARTIFACT.includes(name), true);
});

test('secrets, runtime state and live formats are refused even when the file exists', async () => {
  for (const file of ['secrets/token.txt', '.env', 'data/agent_config.json', 'live/show.als', 'draft.pem']) {
    makeFile(file);
    const result = await runOpen({ path: file });
    assert.equal(result.status, 'error', file);
    assert.equal(result.kind, TOOL_NAME, file);
    assert.equal(result.calls.length, 0, file + ' must not launch');
    assert.equal(result.text.includes(tempRoot), false, file + ' must not leak the absolute path');
  }
});

test('a symbolic link or junction target is refused', async t => {
  const outside = path.join(tempRoot, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'leak.md'), 'x');

  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(worktree, 'linkdir'), 'junction');
    linked = true;
  } catch {
    linked = false;
  }
  if (!linked) {
    t.skip('this host cannot create a junction');
    return;
  }
  const result = await runOpen({ path: 'linkdir/leak.md' });
  assert.equal(codeOf(result), 'link_denied');
  assert.equal(result.calls.length, 0);

  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, 'leak.md'), path.join(worktree, 'leak-link.md'), 'file');
    fileLink = true;
  } catch {
    fileLink = false;
  }
  if (fileLink) {
    const second = await runOpen({ path: 'leak-link.md' });
    assert.equal(codeOf(second), 'link_denied');
  }
});

test('the trusted worktree boundary is case-insensitive on Windows', async () => {
  makeFile('docs/report.md');
  const { calls, launch } = recorder();
  const result = await openArtifact({
    arguments: { path: 'docs/report.md' },
    worktree: worktree.toUpperCase(),
    platform: 'win32',
    env: ENV,
    launch,
  });
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 1);
});

test('a launch failure is reported honestly and never retried', async () => {
  makeFile('out/summary.pdf');
  const result = await runOpen({ path: 'out/summary.pdf' },
    { launchResult: { ok: false, code: 'launcher_unavailable', message: 'no association' } });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, TOOL_NAME);
  assert.equal(codeOf(result), 'launcher_unavailable');
  assert.equal(result.calls.length, 1, 'the launch must not be retried');
});

test('a launch timeout is reported as a timeout', async () => {
  makeFile('out/summary.pdf');
  const result = await runOpen({ path: 'out/summary.pdf' },
    { launchResult: { ok: false, code: 'launch_timeout', message: 'no acknowledgement' } });
  assert.equal(codeOf(result), 'launch_timeout');
  assert.equal(result.calls.length, 1);
});

test('a non-zero default-application helper exit is surfaced as an error', async () => {
  makeFile('out/summary.pdf');
  const result = await runOpen({ path: 'out/summary.pdf' },
    { launchResult: { ok: false, code: 'helper_failed', message: 'the launch helper exited with code 1' } });
  assert.equal(result.status, 'error');
  assert.equal(result.kind, TOOL_NAME);
  assert.equal(codeOf(result), 'helper_failed');
  assert.equal(result.calls.length, 1);
  assert.match(result.text, /helper/);
});

test('a launcher that throws is reported as a launch failure', async () => {
  makeFile('out/summary.pdf');
  const result = await openArtifact({
    arguments: { path: 'out/summary.pdf' },
    worktree,
    platform: 'win32',
    env: ENV,
    launch: () => { throw new Error('spawn refused'); },
  });
  assert.equal(codeOf(result), 'launch_failed');
});

test('an already-aborted signal refuses without launching', async () => {
  makeFile('out/summary.pdf');
  const controller = new AbortController();
  controller.abort();
  const result = await runOpen({ path: 'out/summary.pdf' }, { overrides: { signal: controller.signal } });
  assert.equal(codeOf(result), 'aborted');
  assert.equal(result.calls.length, 0);
});

test('an abort during the launch is reported as aborted', async () => {
  makeFile('out/summary.pdf');
  const controller = new AbortController();
  const launch = options => new Promise(resolve => {
    options.signal.addEventListener('abort', () => resolve({ ok: false, code: 'aborted', message: 'killed' }));
  });
  const pending = openArtifact({
    arguments: { path: 'out/summary.pdf' },
    worktree,
    platform: 'win32',
    env: ENV,
    launch,
    signal: controller.signal,
  });
  controller.abort();
  const result = await pending;
  assert.equal(codeOf(result), 'aborted');
});

test('the turn budget bounds a launch that never acknowledges', async () => {
  makeFile('out/summary.pdf');
  const result = await openArtifact({
    arguments: { path: 'out/summary.pdf' },
    worktree,
    platform: 'win32',
    env: ENV,
    budgetMs: 250,
    launch: () => new Promise(() => { /* never acknowledges */ }),
  });
  assert.equal(codeOf(result), 'budget_exceeded');
});

/* ---------------------------------------------------------- defaultLaunch -- */

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 777;
  child.killed = false;
  child.kill = () => { child.killed = true; child.emit('exit', null); };
  child.unref = () => { child.unrefCalled = true; };
  return child;
}

test('defaultLaunch resolves on the OS launch acknowledgement, does not wait for exit', async () => {
  const child = fakeChild();
  const seen = [];
  const pending = defaultLaunch({
    exe: 'notepad.exe',
    argv: ['C:\\wt\\a.md'],
    spawn: (exe, argv, options) => { seen.push({ exe, argv, options }); return child; },
  });
  setImmediate(() => child.emit('spawn'));
  const result = await pending;
  assert.deepEqual(result, { ok: true, pid: 777 });
  assert.equal(child.unrefCalled, true);
  assert.equal(child.killed, false);
  assert.equal(seen[0].exe, 'notepad.exe');
  assert.deepEqual(seen[0].argv, ['C:\\wt\\a.md']);
  assert.equal(seen[0].options.shell, false);
  assert.equal(seen[0].options.windowsHide, true);
  assert.equal(seen[0].options.detached, false);
});

test('helper mode resolves on a zero exit code and ignores the bare spawn event', async () => {
  const child = fakeChild();
  let settled = false;
  const pending = defaultLaunch({ exe: 'powershell.exe', argv: [], waitForExit: true, spawn: () => child })
    .then(result => { settled = true; return result; });
  setImmediate(() => child.emit('spawn'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'helper mode must not complete on the spawn event alone');
  child.emit('exit', 0, null);
  const result = await pending;
  assert.deepEqual(result, { ok: true, pid: 777, exitCode: 0 });
  assert.notEqual(child.unrefCalled, true, 'helper mode waits for the helper, so it must not unref early');
});

test('helper mode reports a non-zero helper exit as a failure', async () => {
  const child = fakeChild();
  const pending = defaultLaunch({ exe: 'powershell.exe', argv: [], waitForExit: true, spawn: () => child });
  setImmediate(() => child.emit('exit', 1, null));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'helper_failed');
  assert.match(result.message, /code 1/);
});

test('helper mode reports a signal-terminated helper as a failure', async () => {
  const child = fakeChild();
  const pending = defaultLaunch({ exe: 'powershell.exe', argv: [], waitForExit: true, spawn: () => child });
  setImmediate(() => child.emit('exit', null, 'SIGKILL'));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'helper_failed');
  assert.match(result.message, /SIGKILL/);
});

test('helper mode kills a helper that never exits, bounded by the timeout', async () => {
  const child = fakeChild();
  const result = await defaultLaunch({
    exe: 'powershell.exe', argv: [], waitForExit: true, timeoutMs: 250, spawn: () => child,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch_timeout');
  assert.equal(child.killed, true);
});

test('a real PowerShell helper is only driven through the injected spawn', async () => {
  // The suite must never launch a viewer or a helper: this test exists to make
  // the seam explicit and would fail if defaultLaunch ever ignored `spawn`.
  const child = fakeChild();
  const seen = [];
  const pending = defaultLaunch({
    exe: 'powershell.exe',
    argv: ['-NoProfile', '-EncodedCommand', 'AAAA'],
    waitForExit: true,
    spawn: (exe, argv, options) => { seen.push({ exe, argv, options }); return child; },
  });
  setImmediate(() => child.emit('exit', 0, null));
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].options.shell, false);
  assert.equal(seen[0].options.windowsHide, true);
});

test('defaultLaunch reports a missing launcher', async () => {
  const child = fakeChild();
  const pending = defaultLaunch({ exe: 'missing.exe', argv: [], spawn: () => child });
  setImmediate(() => {
    const error = new Error('not found');
    error.code = 'ENOENT';
    child.emit('error', error);
  });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'launcher_unavailable');
});

test('defaultLaunch kills a child the OS never acknowledges', async () => {
  const child = fakeChild();
  const result = await defaultLaunch({ exe: 'notepad.exe', argv: [], timeoutMs: 250, spawn: () => child });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'launch_timeout');
  assert.equal(child.killed, true);
});

test('defaultLaunch kills a child when the caller aborts', async () => {
  const child = fakeChild();
  const controller = new AbortController();
  const pending = defaultLaunch({ exe: 'notepad.exe', argv: [], signal: controller.signal, spawn: () => child });
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'aborted');
  assert.equal(child.killed, true);
});

test('defaultLaunch refuses a pre-aborted signal without spawning', async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  const result = await defaultLaunch({
    exe: 'notepad.exe',
    argv: [],
    signal: controller.signal,
    spawn: () => { spawned = true; return fakeChild(); },
  });
  assert.equal(result.code, 'aborted');
  assert.equal(spawned, false);
});

test('encodePowerShellScript round-trips a fixed script', () => {
  const encoded = encodePowerShellScript(OPEN_WITH_DEFAULT_APP_SCRIPT);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), OPEN_WITH_DEFAULT_APP_SCRIPT);
  assert.equal(OPEN_WITH_DEFAULT_APP_SCRIPT.includes('$env:WAYFARER_OPEN_ARTIFACT'), true);
});

test('resolveTrustedWorktree canonicalizes a real directory', () => {
  const resolved = resolveTrustedWorktree(worktree, fs);
  assert.equal(resolved.ok, true);
  assert.equal(typeof resolved.real, 'string');
  assert.equal(fs.statSync(resolved.real).isDirectory(), true);
});
