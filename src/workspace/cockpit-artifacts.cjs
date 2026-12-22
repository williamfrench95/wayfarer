'use strict';

/*
 * cockpit-artifacts.cjs - the one bounded, safe "open a finished artifact"
 * tool for the cockpit.
 *
 * Problem
 * -------
 * A user asked, plainly, that a finished local deliverable be opened on the
 * computer for convenience: "there are the files, open them for me". The safe
 * way to do that is not to give a model a shell. It is to give it one tool that
 * can only name an existing regular file inside the trusted worktree the parent
 * already owns, refuse everything else, and hand that one path to a fixed,
 * non-shell launcher.
 *
 * Contract
 * --------
 *   artifactSchema               JSON schema for the single tool `open_artifact`
 *   validateArtifactArgs(args)   {ok:true,value:{path}} | {ok:false,error:{code,message}}
 *   openArtifact({...})          {text,isError?,status:'completed'|'error',kind:'open_artifact'}
 *
 * `arguments` carries exactly `{path}`. There is no command, no executable, no
 * argv, no URL and no browser option: the model chooses a file, never a
 * program. Everything else - the launcher, the editor, the budget - is a fixed
 * policy in this module or a trusted option supplied by the parent.
 *
 * Policy
 * ------
 * The path must be a string without control characters, without a URL scheme,
 * without a UNC/network/device prefix, without an alternate-data-stream colon,
 * without a `..` segment and without a segment that ends in a dot or space.
 * The final target must exist as a regular file whose canonical real path is
 * contained in the trusted worktree, compared case-insensitively on Windows so
 * `C:\wt` and `c:\WT` are the same root but `C:\wt-extra` never is. A symbolic
 * link or junction anywhere between the worktree root and the file is refused,
 * so a link cannot smuggle a file past the containment check.
 * Environment files, credential stores, private keys, the runtime/agent state
 * locations (`.git`, `.codex`, `.claude`, `.handoff`, `.selective-bridge-state`,
 * secrets and credentials), `data/agent_config.json`, executables, installers,
 * shortcuts, URL files, macro-enabled Office files, archives, media and live
 * project/device formats (`.als`, `.amxd`, `.maxpat`, `.toe`, `.resolume`, ...)
 * are refused before any launcher is selected.
 *
 * Launching
 * ---------
 * A document, image, HTML/PDF or Office file goes to the operating system's
 * default application through a fixed PowerShell helper that reads the path
 * from an environment variable: the path is never interpolated into script
 * text, never a shell command and never an argv the model wrote. That helper is
 * short lived - it starts the viewer and exits - so its own bounded exit code is
 * awaited (`-ErrorAction Stop`, exit 0 means the handoff really happened) while
 * the viewer is never waited for. Source and text files are opened as DATA in an
 * editor (a verified VS Code install, a trusted editor path supplied by the
 * parent, otherwise Notepad), never through the default association that could
 * execute a `.py`, `.js` or `.ps1`; a long-running editor completes on the
 * process spawn acknowledgement.
 *
 * Every launcher is a fixed executable with a fixed argv, spawned with
 * `shell:false` and `windowsHide:true`. The call never waits for a viewer to
 * exit: the editor path resolves on the process spawn acknowledgement, and the
 * default-application path resolves on the short-lived helper's own exit code.
 * Either way the result reports the handoff honestly, not a rendered file. The
 * whole call is bounded by `budgetMs` and by the caller's AbortSignal, and both
 * kill a child that has not finished. A failed or ambiguous launch is reported
 * as an error and is never retried, so one tool call can never produce two OS
 * launches.
 *
 * Host
 * ----
 * Windows only. Any other platform returns an explicit `unsupported_platform`
 * error instead of executing anything.
 *
 * Everything external is injectable (`fileSystem`, `launch`, `platform`, `env`,
 * `editor`, `signal`, `budgetMs`) so the unit tests never spawn a process, never
 * open a viewer and never depend on the machine's installed applications.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isObject } = require('../shared/validate.cjs');

const TOOL_NAME = 'open_artifact';

const DEFAULTS = Object.freeze({
  budgetMs: 15000,
  launchTimeoutMs: 10000,
  maxPathLength: 1024,
  maxTextChars: 2048,
});

const LIMITS = Object.freeze({
  budgetMs: [250, 60000],
  launchTimeoutMs: [250, 60000],
});

const CONTROL = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const RESERVED_DEVICE_NAMES = Object.freeze([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

/* -------------------------------------------------------- classification -- */

// Opened through the operating system's default application. These are the
// user-visible deliverables a viewer is meant to render.
const IMAGE_EXTENSIONS = Object.freeze([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff',
  '.ico', '.svg', '.avif', '.heic', '.heif',
]);

const DOCUMENT_EXTENSIONS = Object.freeze([
  '.pdf', '.html', '.htm', '.xhtml', '.mhtml', '.rtf', '.epub',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.odt', '.ods', '.odp', '.odg', '.csv', '.tsv',
]);

const DEFAULT_APP_EXTENSIONS = Object.freeze(
  IMAGE_EXTENSIONS.concat(DOCUMENT_EXTENSIONS));

// Opened as data. The list is documentation and reach: an extension that is not
// refused outright falls back to the editor, so an unlisted source extension is
// still opened as text rather than through an association that might run it.
const TEXT_EXTENSIONS = Object.freeze([
  '.txt', '.text', '.log', '.md', '.markdown', '.rst', '.adoc', '.org',
  '.json', '.jsonc', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini',
  '.cfg', '.conf', '.config', '.properties', '.lock',
  '.xml', '.plist', '.diff', '.patch', '.srt', '.vtt', '.tex', '.bib',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.vue',
  '.svelte', '.css', '.scss', '.sass', '.less', '.ipynb', '.rmd',
  '.py', '.pyi', '.rb', '.php', '.pl', '.pm', '.lua', '.r', '.jl', '.go',
  '.rs', '.java', '.kt', '.kts', '.scala', '.swift', '.m', '.mm', '.cs',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx',
  '.sql', '.graphql', '.gql', '.proto', '.gradle', '.groovy', '.clj',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.psd1', '.cmake',
  '.awk', '.sed', '.texinfo', '.sas', '.st', '.vb',
]);

// Extensions refused outright, with the reason reported to the caller. This is
// the only place a refusal by extension is decided.
const DENIED_EXTENSIONS = Object.freeze({
  // Executables, installers and native binaries.
  '.exe': 'an executable', '.dll': 'a native library', '.sys': 'a system driver',
  '.com': 'an executable', '.scr': 'a screen saver executable',
  '.msi': 'an installer', '.msp': 'an installer patch', '.msu': 'an installer',
  '.msix': 'an installer', '.appx': 'an installer', '.appxbundle': 'an installer',
  '.msixbundle': 'an installer', '.cpl': 'a control-panel executable',
  '.jar': 'an executable archive', '.class': 'compiled bytecode',
  '.node': 'a native addon', '.wasm': 'a compiled module',
  '.so': 'a native library', '.dylib': 'a native library',
  '.pyc': 'compiled bytecode', '.pyo': 'compiled bytecode',
  '.o': 'a compiled object', '.obj': 'a compiled object', '.a': 'a static library',
  '.lib': 'a static library', '.nupkg': 'a package', '.pack': 'a package',
  // Scripts and launchers that an association could execute.
  '.bat': 'a batch script', '.cmd': 'a command script', '.hta': 'an HTML application',
  '.vbs': 'a script', '.vbe': 'a script', '.wsf': 'a script', '.wsh': 'a script',
  '.jse': 'a script', '.gadget': 'a gadget', '.reg': 'a registry file',
  // Shortcuts and URL files: they name another program or a remote resource.
  '.lnk': 'a shortcut', '.url': 'a URL file', '.website': 'a URL file',
  '.scf': 'a shortcut', '.webloc': 'a URL file', '.desktop': 'a launcher',
  // Macro-enabled Office formats.
  '.docm': 'a macro-enabled Office file', '.dotm': 'a macro-enabled Office file',
  '.xlsm': 'a macro-enabled Office file', '.xltm': 'a macro-enabled Office file',
  '.xlam': 'a macro-enabled Office add-in', '.xlsb': 'a macro-enabled workbook',
  '.pptm': 'a macro-enabled Office file', '.potm': 'a macro-enabled Office file',
  '.ppam': 'a macro-enabled Office add-in', '.sldm': 'a macro-enabled Office file',
  // Archives and disk images.
  '.zip': 'an archive', '.gz': 'an archive', '.tgz': 'an archive', '.bz2': 'an archive',
  '.xz': 'an archive', '.zst': 'an archive', '.lzma': 'an archive', '.7z': 'an archive',
  '.rar': 'an archive', '.tar': 'an archive', '.cab': 'an archive', '.iso': 'a disk image',
  '.img': 'a disk image', '.dmg': 'a disk image', '.vhd': 'a disk image',
  '.vhdx': 'a disk image', '.wim': 'a disk image', '.esd': 'a disk image',
  '.deb': 'a package', '.rpm': 'a package', '.apk': 'a package', '.ipa': 'a package',
  // Media and design binaries.
  '.mp3': 'a media file', '.wav': 'a media file', '.flac': 'a media file',
  '.aac': 'a media file', '.m4a': 'a media file', '.ogg': 'a media file',
  '.opus': 'a media file', '.mp4': 'a media file', '.mov': 'a media file',
  '.avi': 'a media file', '.mkv': 'a media file', '.webm': 'a media file',
  '.wmv': 'a media file', '.flv': 'a media file', '.m4v': 'a media file',
  '.mpeg': 'a media file', '.mpg': 'a media file', '.3gp': 'a media file',
  '.psd': 'a design binary', '.ai': 'a design binary', '.sketch': 'a design binary',
  '.fig': 'a design binary', '.blend': 'a design binary', '.fbx': 'a design binary',
  '.glb': 'a design binary', '.gltf': 'a design binary', '.stl': 'a design binary',
  // Live project, DAW and device formats.
  '.als': 'a live project file', '.alc': 'a live clip file',
  '.amxd': 'a Max device', '.amx': 'a Max device', '.amxp': 'a Max project',
  '.maxpat': 'a Max patch', '.maxhelp': 'a Max help patch',
  '.maxproj': 'a Max project', '.toe': 'a TouchDesigner project',
  '.tox': 'a TouchDesigner component', '.resolume': 'a Resolume project',
  '.avc': 'a Resolume composition', '.flp': 'a DAW project',
  '.logicx': 'a DAW project', '.ptx': 'a DAW project', '.cpr': 'a DAW project',
  '.rpp': 'a DAW project', '.npr': 'a DAW project', '.song': 'a DAW project',
  '.band': 'a DAW project', '.maschine': 'a DAW project',
  // Private keys and credential stores.
  '.pem': 'a private key', '.key': 'a private key', '.pfx': 'a credential store',
  '.p12': 'a credential store', '.jks': 'a credential store', '.keystore': 'a credential store',
  '.ppk': 'a private key', '.asc': 'a private key', '.gpg': 'an encrypted key',
  '.kdbx': 'a password database', '.der': 'a certificate', '.crt': 'a certificate',
  '.cer': 'a certificate', '.p8': 'a private key', '.ovpn': 'a VPN profile',
  '.sqlite': 'a database', '.sqlite3': 'a database', '.db': 'a database',
  '.tfstate': 'a state file', '.ost': 'a mailbox store', '.pst': 'a mailbox store',
});

// File names that are refused wherever they appear in the worktree.
const DENIED_FILENAMES = Object.freeze([
  '.npmrc', '.netrc', '.git-credentials', '.gitconfig', '.htpasswd', '.pgpass',
  '.my.cnf', '.pg_service.conf', 'credentials', 'credentials.json',
  'kubeconfig', '.dockerconfigjson', 'id_rsa', 'id_dsa', 'id_ecdsa',
  'id_ed25519', 'secrets.json', 'secrets.yaml', 'secrets.yml',
  'service-account.json', '.env.local', '.env.production', '.env.development',
]);

// Directory or file segment names that mark runtime, private or protected state.
const DENIED_SEGMENTS = Object.freeze([
  '.git', '.codex', '.claude', '.handoff', '.handoff-runtime',
  '.selective-bridge-state', '.ssh', '.aws', '.gnupg', '.docker', '.kube',
  '.azure', '.gcloud', '.npm', '.pypirc', 'secrets', '.secrets',
  'credentials', '.credentials', 'runtime',
]);

/*
 * The model-facing schema. Exactly one argument: the path of the finished file
 * inside the trusted worktree. No command, argv, URL, browser or directory.
 */
const artifactSchema = Object.freeze({
  title: TOOL_NAME,
  description: [
    'Opens one finished deliverable inside the trusted worktree on this computer for the user.',
    'Pass only the file path; a document, image, PDF or Office file opens in the default application and source/text opens as data in an editor.',
    'Refuses directories, links, secrets, runtime state, executables, installers, shortcuts, URLs and live project/device formats. Windows only.',
  ].join(' '),
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['path']),
  properties: Object.freeze({
    path: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: DEFAULTS.maxPathLength,
      description: 'Worktree-relative (or absolute, inside the worktree) path of the finished file to open',
    }),
  }),
});

/* --------------------------------------------------------------- helpers -- */

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

// Never emit a control character or an unbounded blob into a tool result.
function sanitizeMessage(value) {
  const text = String(value === null || value === undefined ? '' : value);
  return text.replace(CONTROL, ' ').slice(0, 400);
}

function boundText(value, max) {
  const limit = Number.isFinite(Number(max)) ? Math.max(1, Math.floor(Number(max))) : DEFAULTS.maxTextChars;
  const text = String(value === null || value === undefined ? '' : value);
  if (text.length <= limit) return text;
  const ellipsis = '...';
  return text.slice(0, Math.max(0, limit - ellipsis.length)) + ellipsis;
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

// Fold a path to one case-insensitive, slash-separated comparison form. Only
// used after the platform is known to be Windows, where the filesystem really
// is case-insensitive, so containment cannot be tricked by `C:\WT` vs `c:\wt`.
function foldPath(value) {
  return path.resolve(String(value)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isContainedIn(parent, child) {
  const base = foldPath(parent);
  const target = foldPath(child);
  if (target === base) {
    return { ok: false, reason: 'the artifact path names the trusted worktree itself' };
  }
  if (!target.startsWith(base + '/')) {
    return { ok: false, reason: 'the artifact escapes the trusted worktree' };
  }
  return { ok: true };
}

function extensionOf(name) {
  const text = String(name || '').toLowerCase();
  const dot = text.lastIndexOf('.');
  return dot > 0 ? text.slice(dot) : '';
}

function toSegments(value) {
  return String(value === null || value === undefined ? '' : value)
    .split(/[\\/]+/)
    .filter(segment => segment !== '' && segment !== '.');
}

/*
 * The single refusal table. It is evaluated on the path as seen from the
 * trusted worktree, so a protected name elsewhere on the machine (a `.codex`
 * above the worktree root, for example) can never make a plain deliverable
 * unusable, and a protected name inside the worktree can never slip through.
 */
function denialReason(relativePath, filename) {
  const segments = toSegments(relativePath);
  const name = String(filename || segments[segments.length - 1] || '');
  const lowerName = name.toLowerCase();

  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === '.env' || lower.startsWith('.env.')) return 'an environment file';
    if (DENIED_SEGMENTS.indexOf(lower) >= 0) return 'a protected runtime or state location';
    if (DENIED_FILENAMES.indexOf(lower) >= 0) return 'a credential or configuration file';
  }

  if (lowerName === '.env' || lowerName.startsWith('.env.')) return 'an environment file';
  if (DENIED_FILENAMES.indexOf(lowerName) >= 0) return 'a credential or configuration file';

  // data/agent_config.json is the one protected data-store path named outright.
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index].toLowerCase() === 'agent_config.json'
      && segments[index - 1].toLowerCase() === 'data') {
      return 'the agent configuration store';
    }
  }

  const extension = extensionOf(name);
  if (extension && Object.prototype.hasOwnProperty.call(DENIED_EXTENSIONS, extension)) {
    return 'a refused file type: ' + DENIED_EXTENSIONS[extension];
  }
  return null;
}

/*
 * A finished document, image or Office file is rendered by its default
 * application. Everything else that is allowed is opened as data in an editor,
 * which is what keeps a `.py`, `.js` or `.ps1` from being executed by an
 * association.
 */
function classifyArtifact(filename) {
  const extension = extensionOf(filename);
  if (IMAGE_EXTENSIONS.indexOf(extension) >= 0) {
    return { openWith: 'default-application', media: 'image' };
  }
  if (DOCUMENT_EXTENSIONS.indexOf(extension) >= 0) {
    return { openWith: 'default-application', media: 'document' };
  }
  return { openWith: 'text-editor', media: 'text' };
}

/* ------------------------------------------------------------ validation -- */

/*
 * Pure validation. It never touches the filesystem: it rejects the shapes that
 * cannot be a plain worktree file (URL, UNC/device prefix, alternate data
 * stream, traversal, control characters, trailing dot/space, reserved device
 * name) and every refused file type, before anything is resolved or launched.
 */
function validateArtifactArgs(args) {
  if (!isObject(args)) return fail('invalid_arguments', 'arguments must be an object');
  for (const key of Object.keys(args)) {
    if (key !== 'path') return fail('unknown_field', 'unknown argument: ' + key);
  }

  const raw = args.path;
  if (typeof raw !== 'string') return fail('invalid_path', 'path must be a string');
  if (raw.length === 0) return fail('invalid_path', 'path must not be empty');
  if (raw.length > DEFAULTS.maxPathLength) return fail('path_too_long', 'path exceeds ' + DEFAULTS.maxPathLength + ' characters');
  if (CONTROL.test(raw)) return fail('invalid_path', 'path must not contain control characters');
  if (raw !== raw.trim()) return fail('invalid_path', 'path must not begin or end with whitespace');

  // `\\?\C:\...`, `\\.\PhysicalDrive0`, `\\server\share` and their slash forms.
  if (/^[\\/]{2}/.test(raw)) {
    if (/^[\\/]{2}[?.][\\/]/.test(raw)) return fail('device_path', 'device paths are refused');
    return fail('network_path', 'UNC and network paths are refused');
  }
  if (raw.includes('://')) return fail('url_denied', 'URLs are not artifacts');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !WINDOWS_DRIVE.test(raw)) {
    return fail('url_denied', 'schemes and protocol handlers are refused');
  }
  // A colon past the drive prefix is an alternate data stream on NTFS.
  const remainder = WINDOWS_DRIVE.test(raw) ? raw.slice(2) : raw;
  if (remainder.includes(':')) return fail('invalid_path', 'a path may not contain ":"');

  const segments = toSegments(raw);
  if (segments.length === 0) return fail('invalid_path', 'path must name a file');

  for (const segment of segments) {
    if (segment === '..') return fail('path_traversal', 'relative path segments are refused');
    if (/[. ]$/.test(segment)) return fail('invalid_path', 'a path segment may not end with a dot or space');
    const base = segment.split('.')[0].toLowerCase();
    if (RESERVED_DEVICE_NAMES.indexOf(base) >= 0) return fail('device_path', 'reserved device names are refused');
  }

  const denied = denialReason(raw, segments[segments.length - 1]);
  if (denied) {
    const extension = extensionOf(segments[segments.length - 1]);
    const code = Object.prototype.hasOwnProperty.call(DENIED_EXTENSIONS, extension) ? 'refused_type' : 'artifact_denied';
    return fail(code, 'path refused: ' + denied);
  }

  return { ok: true, value: { path: raw } };
}

/* ------------------------------------------------------------- launchers -- */

// The fixed helper script. The target is read from the environment, so the
// model's path is never text inside a script, a command line or a shell.
// `-ErrorAction Stop` makes a failed Start-Process (a missing association, a
// vanished file) a terminating error, so the helper exits non-zero instead of
// silently succeeding; `-Wait` is deliberately absent because the viewer is
// long running and this helper only hands the file over.
const OPEN_WITH_DEFAULT_APP_SCRIPT =
  'Start-Process -FilePath $env:WAYFARER_OPEN_ARTIFACT -ErrorAction Stop';

function encodePowerShellScript(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function systemRootOf(env) {
  const source = isObject(env) ? env : {};
  const root = source.SystemRoot || source.SYSTEMROOT || source.windir || source.WINDIR
    || process.env.SystemRoot || 'C:\\Windows';
  return String(root);
}

function existingFile(fileSystem, candidate) {
  if (typeof candidate !== 'string' || candidate === '' || !path.isAbsolute(candidate)) return false;
  try {
    return fileSystem.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

// PowerShell is resolved only from a fixed system location (or its bare fixed
// name), never from model input.
function resolvePowerShell(env, fileSystem) {
  const root = systemRootOf(env);
  const candidates = [
    path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    path.join(root, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const candidate of candidates) {
    if (existingFile(fileSystem, candidate)) return candidate;
  }
  return 'powershell.exe';
}

const VSCODE_SUBPATHS = Object.freeze([
  Object.freeze(['LOCALAPPDATA', 'Programs', 'Microsoft VS Code', 'Code.exe']),
  Object.freeze(['ProgramFiles', 'Microsoft VS Code', 'Code.exe']),
  Object.freeze(['ProgramFiles(x86)', 'Microsoft VS Code', 'Code.exe']),
  Object.freeze(['LOCALAPPDATA', 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe']),
]);

// The configured editor is a trusted option supplied by the parent, not a tool
// argument. It must still be an existing absolute `.exe` outside the worktree.
function trustConfiguredEditor(configured, fileSystem, worktreeReal) {
  if (typeof configured !== 'string' || configured === '' || CONTROL.test(configured)) return null;
  if (!path.isAbsolute(configured)) return null;
  if (configured.slice(-4).toLowerCase() !== '.exe') return null;
  if (!existingFile(fileSystem, configured)) return null;
  let real;
  try {
    real = fileSystem.realpathSync(configured);
  } catch {
    return null;
  }
  if (worktreeReal && isContainedIn(worktreeReal, real).ok) return null;
  return real;
}

/*
 * Source and text open in an editor as data. Preference order: a trusted
 * configured editor, a verified fixed VS Code install, then Notepad. None of
 * these is a shell, a script host or a default association.
 */
function resolveEditor(target, options = {}) {
  const fileSystem = options.fileSystem || fs;
  const env = isObject(options.env) ? options.env : process.env;
  const worktreeReal = typeof options.worktreeReal === 'string' ? options.worktreeReal : null;
  const configured = trustConfiguredEditor(options.editor, fileSystem, worktreeReal);
  if (configured) return { exe: configured, argv: [target], label: 'the configured editor' };

  for (const parts of VSCODE_SUBPATHS) {
    const root = env[parts[0]];
    if (typeof root !== 'string' || !path.isAbsolute(root)) continue;
    const candidate = path.join(root, ...parts.slice(1));
    if (existingFile(fileSystem, candidate)) {
      return { exe: candidate, argv: [target], label: 'Visual Studio Code' };
    }
  }

  const notepad = path.join(systemRootOf(env), 'System32', 'notepad.exe');
  const exe = existingFile(fileSystem, notepad) ? notepad : 'notepad.exe';
  return { exe, argv: [target], label: 'Notepad' };
}

/*
 * The one place a process is created. Fixed executable, fixed argv, no shell,
 * no window for the helper.
 *
 * Two acknowledgement modes, both bounded and both viewer-agnostic:
 *   waitForExit: false (editor, a long-running viewer)
 *       resolve on the OS `spawn` event, unref the child, never wait for it.
 *   waitForExit: true (the fixed Start-Process helper, which starts the viewer
 *   and then exits by itself)
 *       resolve on the helper's own exit code: 0 is a confirmed handoff, any
 *       other code is a failure, and no acknowledgement within the timeout is a
 *       failure. The viewer is still never waited for.
 *
 * A timeout, an abort or a spawn error kills the child; nothing here ever
 * retries a launch.
 */
function defaultLaunch(options = {}) {
  const exe = String(options.exe || '');
  const argv = Array.isArray(options.argv) ? options.argv.map(value => String(value)) : [];
  const timeoutMs = clampInt(options.timeoutMs, DEFAULTS.launchTimeoutMs,
    LIMITS.launchTimeoutMs[0], LIMITS.launchTimeoutMs[1]);
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn;
  const env = Object.assign({}, process.env, isObject(options.env) ? options.env : {});
  const signal = options.signal;
  const waitForExit = options.waitForExit === true;

  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    let child = null;

    const kill = () => {
      if (!child) return;
      try { child.kill(); } catch { /* a viewer that already exited is fine */ }
    };
    const release = () => {
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      release();
      resolve(result);
    };
    const onAbort = () => {
      finish({ ok: false, code: 'aborted', message: 'the launch was aborted by the caller' });
      // Settle the reason first: a kill may synchronously surface the child's
      // own exit event, which must not overwrite the caller's abort.
      kill();
    };

    if (signal && signal.aborted) {
      finish({ ok: false, code: 'aborted', message: 'the launch was aborted before it started' });
      return;
    }

    try {
      child = spawnImpl(exe, argv, {
        shell: false,
        windowsHide: options.windowsHide !== false,
        detached: false,
        stdio: 'ignore',
        env,
        cwd: typeof options.cwd === 'string' ? options.cwd : undefined,
      });
    } catch (error) {
      finish({ ok: false, code: 'launch_failed', message: sanitizeMessage(error && error.message) });
      return;
    }

    if (!child || typeof child.once !== 'function') {
      finish({ ok: false, code: 'launch_failed', message: 'the launcher did not return a process handle' });
      return;
    }

    child.once('error', error => {
      const code = error && error.code === 'ENOENT' ? 'launcher_unavailable' : 'launch_failed';
      finish({ ok: false, code, message: sanitizeMessage(error && error.message) });
    });
    if (waitForExit) {
      // The helper exits as soon as Start-Process has handed the file over, so
      // this waits for the helper, never for the viewer it started.
      child.once('exit', (code, exitSignal) => {
        if (code === 0) {
          finish({ ok: true, pid: child.pid, exitCode: 0 });
          return;
        }
        const detail = code === null || code === undefined
          ? 'was terminated by signal ' + String(exitSignal || 'unknown')
          : 'exited with code ' + code;
        finish({ ok: false, code: 'helper_failed', message: 'the launch helper ' + detail });
      });
    } else {
      child.once('spawn', () => {
        // The viewer owns its own lifetime now; the cockpit does not wait for it.
        try { child.unref(); } catch { /* unref is best effort */ }
        finish({ ok: true, pid: child.pid });
      });
    }

    timer = setTimeout(() => {
      finish({
        ok: false,
        code: 'launch_timeout',
        message: waitForExit
          ? 'the launch helper did not exit within ' + timeoutMs + ' ms'
          : 'the operating system did not acknowledge the launch within ' + timeoutMs + ' ms',
      });
      kill();
    }, timeoutMs);

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/* ------------------------------------------------------------------ util -- */

function beginAbort(parentSignal, budgetMs) {
  const controller = new AbortController();
  let reason = null;
  const waiters = [];
  const notify = () => {
    const pending = waiters.splice(0);
    for (const resolve of pending) {
      try { resolve(); } catch { /* the waiter is gone */ }
    }
  };
  const abortWith = next => {
    if (reason) return;
    reason = next;
    try { controller.abort(); } catch { /* already aborted */ }
    notify();
  };
  const onParentAbort = () => abortWith('aborted');

  if (parentSignal) {
    if (parentSignal.aborted) abortWith('aborted');
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => abortWith('timeout'), budgetMs);

  return {
    signal: controller.signal,
    reason: () => reason,
    whenAborted: () => new Promise(resolve => {
      if (reason) resolve();
      else waiters.push(resolve);
    }),
    release: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/*
 * Resolve the trusted worktree once: it must be an absolute, local, existing
 * directory. The canonical real path is what every containment decision uses.
 */
function resolveTrustedWorktree(worktree, fileSystem) {
  if (typeof worktree !== 'string' || worktree === '') {
    return { ok: false, code: 'worktree_unavailable', message: 'a trusted worktree is required' };
  }
  if (CONTROL.test(worktree) || worktree !== worktree.trim()) {
    return { ok: false, code: 'worktree_untrusted', message: 'the trusted worktree path is malformed' };
  }
  if (/^[\\/]{2}/.test(worktree) || !path.isAbsolute(worktree)) {
    return { ok: false, code: 'worktree_untrusted', message: 'the trusted worktree must be a local absolute directory' };
  }

  let real;
  try {
    real = fileSystem.realpathSync(worktree);
  } catch {
    return { ok: false, code: 'worktree_unavailable', message: 'the trusted worktree does not exist' };
  }
  let stats;
  try {
    stats = fileSystem.statSync(real);
  } catch {
    return { ok: false, code: 'worktree_unavailable', message: 'the trusted worktree is not readable' };
  }
  if (!stats.isDirectory()) {
    return { ok: false, code: 'worktree_untrusted', message: 'the trusted worktree is not a directory' };
  }
  return { ok: true, real };
}

/*
 * A link anywhere between the worktree root and the target is refused, so a
 * junction cannot redirect a path that still looks contained. On Windows a
 * directory junction reports as a symbolic link, which is exactly what this
 * check has to catch.
 */
function linkInPath(worktreeReal, resolvedTarget, fileSystem) {
  const base = foldPath(worktreeReal);
  let current = path.dirname(path.resolve(resolvedTarget));
  for (let depth = 0; depth < 64; depth += 1) {
    const folded = foldPath(current);
    if (folded === base || !folded.startsWith(base + '/')) return null;
    let stats;
    try {
      stats = fileSystem.lstatSync(current);
    } catch {
      return 'a path component could not be read';
    }
    if (stats.isSymbolicLink()) return 'a path component is a symbolic link or junction';
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/* ------------------------------------------------------------------ run --- */

function failure(outcome, code, message) {
  return Object.assign({}, outcome, {
    isError: true,
    status: 'error',
    text: JSON.stringify({ error: { code, message: sanitizeMessage(message) } }),
  });
}

/*
 * The one entry point the cockpit calls. Everything external is injectable so
 * the tests never spawn a process and never depend on installed applications.
 */
async function openArtifact(options = {}) {
  const args = isObject(options.arguments) ? options.arguments : {};
  const outcome = { text: '', kind: TOOL_NAME, status: null };

  const validation = validateArtifactArgs(args);
  if (!validation.ok) return failure(outcome, validation.error.code, validation.error.message);
  const raw = validation.value.path;

  const fileSystem = options.fileSystem || fs;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const env = isObject(options.env) ? options.env : process.env;
  const launch = typeof options.launch === 'function' ? options.launch : defaultLaunch;

  // Non-Windows hosts get an explicit refusal, never an execution attempt.
  if (platform !== 'win32') {
    return failure(outcome, 'unsupported_platform',
      'opening an artifact is supported on Windows only; this host is ' + sanitizeMessage(platform));
  }

  const worktree = resolveTrustedWorktree(options.worktree, fileSystem);
  if (!worktree.ok) return failure(outcome, worktree.code, worktree.message);

  const budgetMs = clampInt(options.budgetMs, DEFAULTS.budgetMs, LIMITS.budgetMs[0], LIMITS.budgetMs[1]);
  const abort = beginAbort(options.signal, budgetMs);

  try {
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(worktree.real, raw);

    let link;
    try {
      link = fileSystem.lstatSync(resolved);
    } catch {
      return failure(outcome, 'artifact_missing', 'the artifact does not exist');
    }
    if (link.isSymbolicLink()) {
      return failure(outcome, 'link_denied', 'symbolic links and junctions are refused');
    }

    let realTarget;
    try {
      realTarget = fileSystem.realpathSync(resolved);
    } catch {
      return failure(outcome, 'artifact_missing', 'the artifact does not exist');
    }

    // A link anywhere in the relative path is refused before containment is
    // even considered, so a junction that points back inside the worktree
    // cannot be used to alias a second location.
    const ancestor = linkInPath(worktree.real, resolved, fileSystem);
    if (ancestor) return failure(outcome, 'link_denied', ancestor);

    const contained = isContainedIn(worktree.real, realTarget);
    if (!contained.ok) return failure(outcome, 'path_escape', contained.reason);

    let stats;
    try {
      stats = fileSystem.statSync(realTarget);
    } catch {
      return failure(outcome, 'artifact_missing', 'the artifact does not exist');
    }
    if (!stats.isFile()) {
      return failure(outcome, 'not_a_file', 'only a regular file can be opened');
    }

    const relative = path.relative(worktree.real, realTarget);
    const denied = denialReason(relative, path.basename(realTarget));
    if (denied) return failure(outcome, 'artifact_denied', 'path refused: ' + denied);

    const classification = classifyArtifact(realTarget);
    let launcher;
    let launchEnv = {};

    // Nothing is launched after an abort or a spent budget, not even when the
    // signal fired while the filesystem was being resolved.
    if (abort.reason() === 'timeout') {
      return failure(outcome, 'budget_exceeded', 'the artifact open exceeded its ' + budgetMs + ' ms budget');
    }
    if (abort.reason() === 'aborted') {
      return failure(outcome, 'aborted', 'the artifact open was aborted by the caller');
    }

    if (classification.openWith === 'default-application') {
      const shell = resolvePowerShell(env, fileSystem);
      launcher = {
        exe: shell,
        label: 'the default application',
        argv: [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle', 'Hidden',
          '-EncodedCommand', encodePowerShellScript(OPEN_WITH_DEFAULT_APP_SCRIPT),
        ],
      };
      // The path travels through the environment, never through script text.
      launchEnv = { WAYFARER_OPEN_ARTIFACT: realTarget };
    } else {
      launcher = resolveEditor(realTarget, {
        fileSystem,
        env,
        editor: options.editor,
        worktreeReal: worktree.real,
      });
    }

    // Exactly one launch, never repeated, and the acknowledgement is raced
    // against the abort/budget so a hung launcher cannot stall the turn.
    // The default-application helper is confirmed by its own exit code; a
    // long-running editor is confirmed by the spawn acknowledgement.
    const helperMode = classification.openWith === 'default-application';
    let launched;
    try {
      launched = await Promise.race([
        Promise.resolve().then(() => launch({
          exe: launcher.exe,
          argv: launcher.argv,
          env: launchEnv,
          windowsHide: true,
          waitForExit: helperMode,
          timeoutMs: clampInt(options.launchTimeoutMs, DEFAULTS.launchTimeoutMs,
            LIMITS.launchTimeoutMs[0], LIMITS.launchTimeoutMs[1]),
          signal: abort.signal,
        })),
        abort.whenAborted().then(() => ({
          ok: false,
          code: abort.reason() === 'timeout' ? 'budget_exceeded' : 'aborted',
          message: 'the artifact open was interrupted before the launch was acknowledged',
        })),
      ]);
    } catch (error) {
      launched = { ok: false, code: 'launch_failed', message: sanitizeMessage(error && error.message) };
    }

    const reason = abort.reason();
    if (reason === 'timeout') {
      return failure(outcome, 'budget_exceeded', 'the artifact open exceeded its ' + budgetMs + ' ms budget');
    }
    if (reason === 'aborted') {
      return failure(outcome, 'aborted', 'the artifact open was aborted by the caller');
    }
    if (!launched || launched.ok !== true) {
      const code = launched && launched.code ? launched.code : 'launch_failed';
      const message = launched && launched.message ? launched.message : 'the operating system launch failed';
      return failure(outcome, code, message);
    }

    outcome.status = 'completed';
    outcome.text = boundText(JSON.stringify({
      opened: true,
      artifact: boundText(relative.replace(/\\/g, '/'), 400),
      media: classification.media,
      via: launcher.label,
      note: helperMode
        ? 'The default-application helper exited 0 after handing the file over; the viewer may still be starting and the file is not rendered by this call.'
        : 'The launch was handed to the operating system; the editor may still be starting and the file is not rendered by this call.',
    }), DEFAULTS.maxTextChars);
    return outcome;
  } finally {
    abort.release();
  }
}

module.exports = {
  TOOL_NAME,
  artifactSchema,
  validateArtifactArgs,
  openArtifact,
  // Exported for the focused unit tests and for integrators that need the raw
  // policy; not part of the model-facing contract.
  sanitizeMessage,
  boundText,
  isContainedIn,
  denialReason,
  classifyArtifact,
  resolveTrustedWorktree,
  resolvePowerShell,
  resolveEditor,
  trustConfiguredEditor,
  encodePowerShellScript,
  defaultLaunch,
  OPEN_WITH_DEFAULT_APP_SCRIPT,
  DEFAULT_APP_EXTENSIONS,
  TEXT_EXTENSIONS,
  DENIED_EXTENSIONS,
  DENIED_FILENAMES,
  DENIED_SEGMENTS,
  DEFAULTS,
  LIMITS,
};
