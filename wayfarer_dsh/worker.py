"""Standalone, opt-in wrapper for one bounded dsh headless task.

All state requires an explicit external runtime root; protected roots are
caller policy. Worktree and target checks are policy guards, not an OS sandbox.
The bundled overlay disables the known tool rows of the copied profile.
Credentials come only from the supplied process environment. No provider is
contacted on import. Model selection is limited to reviewed headless profiles.
"""
import json
import os
import shutil
import signal
import subprocess
import time

from . import telemetry as dsh_telemetry

# --- selection -------------------------------------------------------------

ENABLE_ENV = "WAYFARER_DSH_WORKER"
WORKTREE_ENV = "WAYFARER_DSH_WORKTREE"

# Only these spellings enable. Everything else -- including "0", "false",
# "off", "", and any typo -- leaves the worker off. A capability that shells
# out to a third-party agent prefers off-by-mistake over on-by-mistake, the
# same way dsh's own DSH_TELEMETRY_DISABLED privacy switch does.
_TRUTHY = frozenset(("1", "true", "yes", "on"))

# --- provider --------------------------------------------------------------

PROVIDER = "deepseek"
# The official endpoint the installed adapter targets
# (@deepseek-ai/dsh-llm-deepseek). Recorded for the contract's `provider`
# field and for operator review; this module never calls it directly -- dsh
# owns the HTTP.
ENDPOINT = "https://api.deepseek.com"
API_KEY_ENV = "DEEPSEEK_API_KEY"
# The composed headless profile's default selection
# (@deepseek-ai/dsh-agent-default-model: provider deepseek-official).
DEFAULT_MODEL = "deepseek-flash"
PRO_MODEL = "deepseek-v4-pro"
ENTRIM_ID = "deepseek-ai/DeepSeek-V4.1-Flash-1214-Uncensored"
ENTRIM_MODEL = "entrim/" + ENTRIM_ID


def model_overlay(model):
    """Fixed provider rows only. Never interpolate a caller-supplied ID or key."""
    if model == PRO_MODEL:
        return """- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: deepseek-v4-pro
"""
    if model != ENTRIM_MODEL:
        raise DshWorkerRefusal("unsupported model")
    return f"""- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: entrim
    model: {ENTRIM_ID}
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      entrim:
        displayName: Entrim
        apiKeyEnv: ENTRIM_API_KEY
        api: openai-completions
        baseURL: https://api.entrim.ai/v1
        models:
          - id: {ENTRIM_ID}
            name: DeepSeek V4.1 Flash 1214 Uncensored
            input: [text, image]
"""


# Logical dsh argv remains compatible with parent adapters. The built-in
# runner resolves and executes Node directly, never the npm shell shim.
DSH_COMMAND = "dsh"
HEADLESS_PROFILE = "headless"
BASE_URL_ENV = "DEEPSEEK_BASE_URL"

# The caller must explicitly designate external runtime storage.
RUNTIME_ENV = "WAYFARER_DSH_RUNTIME_ROOT"

# Pin each run to a fresh home under the explicitly designated runtime root.
# dsh may initialize profiles and session logs there; no user home is copied.
DSH_HOME_ENV = "DSH_HOME"
DSH_HOME_DIRNAME = "dsh-home"
# Under $DSH_HOME: the session JSONL root the usage read-back walks
# (session-persistence-jsonl config `root: dshHomePath('sessions')`).
DSH_SESSIONS_DIRNAME = "sessions"
# Both physical encodings the persistence row can write (zstd is its default).
SESSION_LOG_SUFFIXES = (".jsonl", ".jsonl.zstd")

# Bounded window for each stage of child-tree termination.
KILL_GRACE_S = 5.0

# --- timeout ---------------------------------------------------------------

DEFAULT_TIMEOUT_S = 1800
# Hard ceiling, matching the setup launcher's own cap (default 1800, hard cap
# 7200). resolve_timeout() clamps rather than raises so an over-large request
# degrades to the bound instead of failing a run outright -- but it reports
# the clamp.
MAX_TIMEOUT_S = 7200

# --- protected targets -----------------------------------------------------

# No machine or product checkout is implicitly trusted or protected.
PROTECTED_CHECKOUTS = ()
PROTECTED_ROOTS_ENV = "WAYFARER_DSH_PROTECTED_ROOTS"

# Path fragments this worker refuses to accept as an instruction target or as
# a designation, regardless of cwd. Matched case-insensitively against a
# normalized path: the live user/runtime config, the Claude home
# configuration, and MCP wiring.
PROTECTED_FRAGMENTS = (
    os.path.join(".claude", "agents"),
    ".claude.json",
    ".credentials.yaml",
    "mcp.json",
    ".mcp.json",
)


class DshWorkerRefusal(Exception):
    """A guard refused the run. Carries a reason, never a path or a secret."""


def is_enabled(env=None):
    """True only when the operator explicitly turned this worker on."""
    raw = (env if env is not None else os.environ).get(ENABLE_ENV)
    return str(raw).strip().lower() in _TRUTHY if raw is not None else False


def resolve_timeout(requested=None):
    """Return (seconds, clamped) with seconds always in (0, MAX_TIMEOUT_S].

    A non-positive, non-numeric, or NaN request is a caller bug rather than
    a policy choice, so it raises instead of silently becoming the default:
    a run that meant to be bounded at 30s must not quietly become a 1800s
    one. An over-large request clamps to the ceiling and reports it, since
    "I asked for an hour" is a policy question the ceiling already answers.
    """
    if requested is None:
        return DEFAULT_TIMEOUT_S, False
    if isinstance(requested, bool):
        raise DshWorkerRefusal("timeout must be a number of seconds")
    try:
        seconds = float(requested)
    except (TypeError, ValueError):
        raise DshWorkerRefusal("timeout must be a number of seconds")
    if seconds != seconds or seconds <= 0:
        raise DshWorkerRefusal("timeout must be a positive number of seconds")
    if seconds > MAX_TIMEOUT_S:
        return float(MAX_TIMEOUT_S), True
    return seconds, False


def _normalized(path):
    """Case-folded absolute path for comparison, WITHOUT resolving links."""
    return os.path.normcase(os.path.abspath(path))


def check_worktree(cwd=None, designated=None, env=None, _realpath=None):
    """Require the exact designated linked worktree without reparse aliases.

    `_realpath` remains a test seam; production uses os.path.realpath.
    """
    environ = env if env is not None else os.environ
    target = designated if designated is not None else environ.get(WORKTREE_ENV)
    if not target or not str(target).strip():
        raise DshWorkerRefusal("no designated worktree: set " + WORKTREE_ENV)
    target = str(target).strip()
    if not os.path.isabs(target):
        raise DshWorkerRefusal("designated worktree must be absolute")
    here = cwd if cwd is not None else os.getcwd()

    resolver = _realpath if _realpath is not None else os.path.realpath

    for candidate in (target, here):
        if not os.path.isdir(candidate):
            raise DshWorkerRefusal("designated worktree does not exist")
        # realpath() resolves junctions/symlinks; abspath() does not. If they
        # disagree, the caller handed us a reparse path.
        if _normalized(resolver(candidate)) != _normalized(candidate):
            raise DshWorkerRefusal("reparse or symlink path is not an approved checkout")

    if _normalized(here) != _normalized(target):
        raise DshWorkerRefusal("cwd is not the designated worktree")

    resolved = os.path.abspath(target)
    refuse_protected_checkout(resolved, env=environ)
    require_isolated_worktree(resolved)
    return resolved


def protected_roots(env=None):
    """Require a nonempty path-separated list of explicit absolute roots."""
    environ = env if env is not None else os.environ
    raw = environ.get(PROTECTED_ROOTS_ENV)
    if not isinstance(raw, str) or not raw.strip():
        raise DshWorkerRefusal("explicit protected roots required: " + PROTECTED_ROOTS_ENV)
    roots = [part.strip() for part in raw.split(os.pathsep)]
    if any(not part or not os.path.isabs(part) for part in roots):
        raise DshWorkerRefusal("protected roots must be nonempty absolute paths")
    return [os.path.realpath(root) for root in roots]


def _within(path, root):
    """True when `path` IS `root` or sits under it. Prefix compare on separators."""
    path_n, root_n = _normalized(path), _normalized(root).rstrip(os.sep)
    return path_n == root_n or path_n.startswith(root_n + os.sep)


def refuse_protected_checkout(path, env=None):
    """Reject designated paths inside any caller-protected checkout."""
    for root in protected_roots(env):
        if _within(os.path.realpath(path), root):
            raise DshWorkerRefusal("designated path is a protected checkout")
    refuse_protected_targets([path])


def require_isolated_worktree(path):
    """Raise unless `path` is a LINKED git worktree, not a primary checkout."""
    marker = os.path.join(path, ".git")
    if not os.path.exists(marker):
        raise DshWorkerRefusal("designated path is not a git worktree")
    if os.path.isdir(marker):
        raise DshWorkerRefusal("designated path is a primary checkout, not an isolated worktree")
    try:
        with open(marker, encoding="utf-8", errors="replace") as handle:
            pointer = handle.read(4096).strip()
    except OSError:
        raise DshWorkerRefusal("designated worktree marker is unreadable")
    normalized = pointer.replace("\\", "/").lower()
    if not normalized.startswith("gitdir:") or "/worktrees/" not in normalized:
        raise DshWorkerRefusal("designated path is not an isolated git worktree")
    return True


def refuse_protected_targets(paths):
    """Raise if any given path names a protected surface. Policy, not confinement.

    Applied to instruction targets before a run. It cannot stop a child
    process from reaching these files by another route -- see this module's
    docstring -- so it is the reviewable statement of intent, not the
    enforcement.
    """
    for path in paths or ():
        probe = os.path.normcase(str(path).replace("/", os.sep))
        for fragment in PROTECTED_FRAGMENTS:
            if os.path.normcase(fragment) in probe:
                raise DshWorkerRefusal("instruction names a protected file")


def build_command(task, patch_path=None, profile=HEADLESS_PROFILE,
                  command=DSH_COMMAND):
    """The exact argv for one headless dsh run.

    Shape verified against the installed CLI's own help:
        dsh --profile <name> [--patch <path>] <task...>
    `--patch` is dsh's documented overlay flag; the worker passes
    toolfree.patch.yml through it so the smoke boots with no tool row
    mounted. The task is a single argv element (never shell-interpolated),
    so no quoting or injection question arises.
    """
    if not str(task).strip():
        raise DshWorkerRefusal("task must be non-empty")
    argv = [command, "--profile", profile]
    if patch_path:
        argv += ["--patch", patch_path]
    argv.append(str(task))
    return argv


def resolve_command(command=DSH_COMMAND, path=None):
    """Resolve the logical launcher for adapters; launch_argv bypasses its shim."""
    return shutil.which(command, path=path) or command


def toolfree_patch_path():
    """Absolute path to the shipped tool-free overlay that rides beside this module."""
    return os.path.join(os.path.dirname(os.path.abspath(__file__)),
                        "toolfree.patch.yml")


def child_env(env=None, base_url=None, dsh_home_path=None):
    """Inherit environment credentials and pin dsh state to validated runtime storage."""
    environ = {key: value for key, value in (env if env is not None else os.environ).items()
               if not key.upper().startswith('GIT_')}
    environ['GIT_TERMINAL_PROMPT'] = '0'
    environ['GIT_OPTIONAL_LOCKS'] = '0'
    root = runtime_root(environ)
    home = dsh_home(environ) if dsh_home_path is None else dsh_home_path
    home = validate_state_path(home, environ)
    if not _within(home, root) or _normalized(home) == _normalized(root):
        raise DshWorkerRefusal("dsh home must be inside the explicit runtime root")
    environ["DSH_TELEMETRY_DISABLED"] = "1"
    environ[DSH_HOME_ENV] = home
    if base_url:
        environ[BASE_URL_ENV] = base_url
    return environ


def _inherit_api_key(environ):
    """Report whether the caller supplied an environment credential; never fetch it."""
    return bool(str(environ.get(API_KEY_ENV) or "").strip())


def run_task(task, timeout_s=None, telemetry_path=None, env=None, cwd=None,
             designated=None, tool_free=True, model=DEFAULT_MODEL,
             _runner=None):
    """Run one headless dsh task under every guard. Returns a sanitized result.

    The returned dict carries NO model output: only `status`, `exit_code`,
    `duration_ms`, `run_id`, `timeout_s`, `timeout_clamped`, `tokens`,
    `usage_basis`, `provider_requests`, and the two output LENGTHS. Lengths are metadata (they
    say how much came back, not what), and they are what makes a smoke
    verifiable -- "exit 0 and 47 characters of stdout" -- without the report
    quoting the model. A caller that genuinely needs the text must ask for
    it deliberately elsewhere; it is not going to leak out of a telemetry
    helper by default.

    `_runner` is the seam the tests drive: a callable taking (argv, cwd,
    env, timeout) and returning an object with `returncode`, `stdout`,
    `stderr`. Injected rather than monkeypatched onto `subprocess` so the
    suite never risks spawning the real CLI.
    """
    environ = env if env is not None else os.environ
    if not is_enabled(environ):
        raise DshWorkerRefusal("dsh worker is off; set " + ENABLE_ENV + "=1 to enable")

    if model not in (DEFAULT_MODEL, PRO_MODEL, ENTRIM_MODEL):
        raise DshWorkerRefusal("unsupported model")
    entrim = model == ENTRIM_MODEL
    provider = "entrim" if entrim else PROVIDER
    key_name = "ENTRIM_API_KEY" if entrim else API_KEY_ENV
    if not str(environ.get(key_name) or "").strip():
        raise DshWorkerRefusal("provider credential required in process environment: " + key_name)
    refuse_protected_targets([task])
    worktree = check_worktree(cwd=cwd, designated=designated, env=environ)
    environ = dict(environ)
    environ[WORKTREE_ENV] = worktree
    runtime_root(environ, project=worktree)
    seconds, clamped = resolve_timeout(timeout_s)
    home = os.path.join(dsh_home(environ), dsh_telemetry.new_run_id())
    child = child_env(environ, dsh_home_path=home)
    unused = API_KEY_ENV if entrim else "ENTRIM_API_KEY"
    child = {k: v for k, v in child.items() if k.upper() != unused}
    patch = toolfree_patch_path() if tool_free else None
    if model != DEFAULT_MODEL:
        # Preserve every Plan/Build restriction in the one overlay accepted by DSH.
        default_patch = os.path.join(os.path.dirname(__file__), "..", "src", "workers", "cockpit-dsh.patch.yml")
        if not os.path.isfile(default_patch):
            default_patch = os.path.join(os.path.dirname(__file__), "..", "cockpit-dsh.patch.yml")
        source = patch or default_patch
        with open(source, encoding="utf-8") as stream:
            policy = stream.read()
        os.makedirs(home, exist_ok=False)
        patch = os.path.join(home, "wayfarer.patch.yml")
        with open(patch, "x", encoding="utf-8") as stream:
            stream.write(policy.rstrip() + "\n" + model_overlay(model))
    argv = build_command(task, patch, command=resolve_command(path=environ.get("PATH")))

    if telemetry_path is None:
        telemetry_path = default_telemetry_path(environ)
    telemetry_path = validate_state_path(telemetry_path, environ, project=worktree)
    tel = dsh_telemetry.DshTelemetry(telemetry_path, provider=provider, model=model)
    tel.emit(dsh_telemetry.EVENT_RUN_START, "started")

    runner = _runner if _runner is not None else _subprocess_runner
    started = time.monotonic()
    started_wall = time.time()
    status = "ok"
    error_class = None
    completed = None
    try:
        completed = runner(argv, worktree, child,
                           seconds)
    except subprocess.TimeoutExpired:
        status = "timeout"
        error_class = "TimeoutExpired"
    except FileNotFoundError:
        # The one failure worth naming precisely: dsh is not installed or is
        # not on PATH. Anything else stays a bare class name.
        status = "error"
        error_class = "DshNotFound"
    except Exception as exc:                # noqa: BLE001 - class name only
        status = "error"
        error_class = type(exc).__name__
    duration_ms = int((time.monotonic() - started) * 1000)

    exit_code = getattr(completed, "returncode", None)
    if status == "ok" and exit_code != 0:
        status = "error"
        error_class = "NonZeroExit"

    # Real per-request usage, read back from the child's own session log (see
    # session_usage_samples). One provider_request line per assistant step,
    # each on the INCREMENTAL basis, each keyed by its own request id so the
    # ledger sums across requests and replaces a restatement. A run that
    # reported nothing measurable emits ONE line with every count null --
    # rule 1: unmeasured is `null`, never 0.
    samples = []
    try:
        samples = session_usage_samples(home, since=started_wall)
    except Exception as exc:                # noqa: BLE001 - usage is not the run
        tel.warnings.append("dsh usage read-back failed: " + type(exc).__name__)
    request_status = status if status in ("ok", "error", "timeout") else "error"
    if samples:
        for sample in samples:
            tel.emit(dsh_telemetry.EVENT_PROVIDER_REQUEST, request_status,
                     usage_basis=dsh_telemetry.BASIS_INCREMENTAL,
                     request_id=sample["request_id"], tokens=sample["tokens"],
                     error_class=error_class)
    else:
        tel.emit(dsh_telemetry.EVENT_PROVIDER_REQUEST, request_status,
                 usage_basis=dsh_telemetry.BASIS_INCREMENTAL,
                 duration_ms=duration_ms, tokens=None, error_class=error_class)
    tel.emit(dsh_telemetry.EVENT_RUN_END, status, duration_ms=duration_ms,
             usage_basis=tel.ledger.basis, tokens=tel.ledger.total(),
             error_class=error_class)

    return {
        "run_id": tel.run_id,
        "status": status,
        "error_class": error_class,
        "exit_code": exit_code,
        "duration_ms": duration_ms,
        "timeout_s": seconds,
        "timeout_clamped": clamped,
        "provider": provider,
        "model": model,
        "usage_basis": tel.ledger.basis,
        "tokens": tel.ledger.total(),
        "provider_requests": len(samples),
        "stdout_chars": len(getattr(completed, "stdout", "") or ""),
        "stderr_chars": len(getattr(completed, "stderr", "") or ""),
        "telemetry_path": telemetry_path,
        "warnings": list(tel.warnings),
    }


def launch_argv(argv, env=None):
    """Translate logical dsh argv to direct Node invocation, never a shell shim.

    WAYFARER_DSH_BIN may name an explicitly reviewed JS entry; otherwise find
    the npm entry beside the discovered dsh shim or in this installation.
    """
    environ = env if env is not None else os.environ
    if not argv or os.path.basename(str(argv[0])).lower() not in (
            "dsh", "dsh.cmd", "dsh.bat", "dsh.ps1", "dsh.exe"):
        raise DshWorkerRefusal("expected a dsh launcher")
    node_hint = environ.get("WAYFARER_DSH_NODE") or "node"
    node = shutil.which(node_hint, path=environ.get("PATH"))
    if not node or os.path.splitext(node)[1].lower() in (".cmd", ".bat", ".ps1"):
        raise FileNotFoundError("Node executable unavailable")
    entry = environ.get("WAYFARER_DSH_BIN")
    if not entry:
        shim = shutil.which(str(argv[0]), path=environ.get("PATH"))
        bases = [installation_root()]
        if shim:
            bases.insert(0, os.path.dirname(shim))
        candidates = [os.path.join(base, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
                      for base in bases]
        entry = next((candidate for candidate in candidates if os.path.isfile(candidate)), None)
    if (not entry or not os.path.isabs(entry) or not os.path.isfile(entry)
            or os.path.splitext(entry)[1].lower() not in (".js", ".mjs", ".cjs")):
        raise FileNotFoundError("dsh JavaScript entry unavailable")
    return [os.path.abspath(node), os.path.abspath(entry)] + [str(arg) for arg in argv[1:]]


def _subprocess_runner(argv, cwd, env, timeout):
    """Launch Node without a shell and attempt bounded termination of its tree.

    Only the process group/tree created by this call is addressed on timeout.
    Tree termination is best effort; this wrapper is not an OS sandbox.
    """
    kwargs = {}
    if os.name == "nt":
        # New process group: taskkill /T can then walk exactly this tree.
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        kwargs["start_new_session"] = True
    argv = launch_argv(argv, env=env)
    proc = subprocess.Popen(argv, cwd=cwd, env=env, shell=False, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                            text=True, encoding="utf-8", errors="replace",
                            **kwargs)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        terminate_tree(proc)
        try:
            proc.communicate(timeout=KILL_GRACE_S)
        except subprocess.TimeoutExpired:
            pass
        raise
    return subprocess.CompletedProcess(argv, proc.returncode, stdout, stderr)


def terminate_tree(proc, grace_s=KILL_GRACE_S, _run=None):
    """Take down the child tree we started, in two bounded stages.

    Returns one of "already-exited", "terminated", "killed" or "escaped" --
    a status, so a timed-out run can report whether the tree actually went.
    Every stage is addressed BY THE PID THIS CALL OWNS: `taskkill /T /PID` on
    Windows walks the descendants of that one pid, and on POSIX the signal
    goes to the session this call created with start_new_session. Neither
    touches a sibling agent run, the parent, or any unrelated node process.

    `_run` is a seam for tests, which must assert the escalation without
    spawning anything.
    """
    if proc.poll() is not None:
        return "already-exited"
    runner = _run if _run is not None else subprocess.run
    try:
        if os.name == "nt":
            runner(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                   capture_output=True, timeout=grace_s, check=False)
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:                       # noqa: BLE001 - escalation follows
        pass
    try:
        proc.wait(timeout=grace_s)
        return "terminated"
    except subprocess.TimeoutExpired:
        pass
    try:
        if os.name == "nt":
            proc.kill()
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        proc.wait(timeout=grace_s)
    except Exception:                       # noqa: BLE001 - reported, not raised
        return "escaped"
    return "killed"


def installation_root():
    """The installation containing this package, derived without host defaults."""
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def validate_state_path(path, env=None, project=None):
    """Validate state writes, with one explicit owned-state ancestor exception.

    WAYFARER_DSH_STATE_ROOT may own a strict descendant used for runtime.
    Only that exact protected root is exempt here; project/target guards keep
    the complete protected list. Without an owner all overlaps still refuse.
    Reject aliases and overlapping ancestors too. This is a preflight policy
    check, not protection against concurrent filesystem changes.
    """
    environ = env if env is not None else os.environ
    if not isinstance(path, (str, os.PathLike)) or not os.path.isabs(path):
        raise DshWorkerRefusal("state path must be explicit and absolute")
    path = os.path.abspath(path)
    if _normalized(os.path.realpath(path)) != _normalized(path):
        raise DshWorkerRefusal("state path must not traverse a reparse or symlink")
    project = project or environ.get(WORKTREE_ENV) or os.getcwd()
    source_roots = [installation_root(), project]
    owner = environ.get("WAYFARER_DSH_STATE_ROOT")
    if owner is not None:
        if not isinstance(owner, str) or not owner.strip() or not os.path.isabs(owner):
            raise DshWorkerRefusal("owned state root must be explicit and absolute")
        owner = os.path.abspath(owner)
        if _normalized(os.path.realpath(owner)) != _normalized(owner):
            raise DshWorkerRefusal("owned state root must not traverse a reparse or symlink")
        for root in source_roots:
            root = os.path.realpath(root)
            if _within(owner, root) or _within(root, owner):
                raise DshWorkerRefusal("owned state root overlaps installation or project")
        if _normalized(path) == _normalized(owner) or not _within(path, owner):
            raise DshWorkerRefusal("state path must be strictly inside its owned state root")
    forbidden = source_roots + [root for root in protected_roots(environ)
                               if owner is None or _normalized(root) != _normalized(owner)]
    for root in forbidden:
        root = os.path.realpath(root)
        if _within(path, root) or _within(root, path):
            raise DshWorkerRefusal("state path overlaps installation, project or protected roots")
    return path


def runtime_root(env=None, project=None):
    """Return only caller-designated external runtime storage; there is no fallback."""
    environ = env if env is not None else os.environ
    root = str(environ.get(RUNTIME_ENV) or "").strip()
    if not root:
        raise DshWorkerRefusal("explicit runtime root required: " + RUNTIME_ENV)
    return validate_state_path(root, environ, project)


def default_telemetry_path(env=None):
    """Where run_task() appends when the caller names no path."""
    return os.path.join(runtime_root(env), "dsh_telemetry.jsonl")


def dsh_home(env=None):
    """The isolated $DSH_HOME the child boots against, inside runtime_root()."""
    return os.path.join(runtime_root(env), DSH_HOME_DIRNAME)


def session_usage_samples(home, since=None):
    """Per-request usage read back from the child's own session log.

    This is the honest usage seam. The headless runner prints only the final
    assistant message, so nothing usable arrives on stdout -- but the adapter's
    token accounting travels with each assistant step in dsh's durable session
    log (`assistant/message` carries `data.usage`, or, for an attempt that
    settled through the stream, the last `usage` chunk in `data.stream`;
    @deepseek-ai/dsh-session types.d.ts and @deepseek-ai/dsh-token-meter's
    usageOf() read exactly these two places). Because run_task() pins
    $DSH_HOME into the isolated runtime directory, that log is ours to read.

    ONLY NUMBERS LEAVE THIS FUNCTION. Each sample is a content-free
    (request_id, tokens) pair; the message text, reasoning, tool calls and
    file paths in those same lines are never returned, and the caller has no
    way to reach them through this API. `since` skips logs untouched by this
    run (an mtime floor, so a previous run's session cannot be re-billed).

    One sample per assistant step, so the basis is INCREMENTAL: each is what
    that one provider request consumed, keyed by its own turn/step, never a
    running total. A restatement of the same step therefore replaces rather
    than adds -- see UsageLedger. Returns [] when the run reported nothing,
    which the caller must record as `null`, never as zero.
    """
    root = os.path.join(home, DSH_SESSIONS_DIRNAME)
    samples = []
    for index, path in enumerate(sorted(_session_logs(root, since))):
        try:
            for line in _session_lines(path):
                sample = _usage_sample(line, index)
                if sample is not None:
                    samples.append(sample)
        except (OSError, ValueError):
            continue
    return samples


def _session_lines(path):
    """The lines of one session log, transparently decompressing `.jsonl.zstd`.

    dsh writes `session.v3.jsonl.zstd` by default (its persistence row's
    `compression` defaults to zstd, with `none` also supported), so a reader
    that only understood plain `.jsonl` would silently find no usage at all --
    which is how the first smoke reported provider_requests: 0 against a run
    that had really billed 5676 input tokens. Zstandard comes from the stdlib
    (`compression.zstd`, Python 3.14+); on an older interpreter the
    compressed log is skipped and usage stays honestly unknown rather than
    being guessed at.
    """
    if path.endswith(".jsonl"):
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                yield line
        return
    try:
        from compression import zstd
    except ImportError:
        return
    with zstd.ZstdFile(path) as handle:
        for raw in handle:
            yield raw.decode("utf-8", "replace")


def _session_logs(root, since=None):
    """Session log paths under `root`, optionally only those this run touched."""
    for base, _dirs, names in os.walk(root):
        for name in names:
            if not name.endswith(SESSION_LOG_SUFFIXES):
                continue
            path = os.path.join(base, name)
            try:
                if since is not None and os.path.getmtime(path) + 1.0 < since:
                    continue
            except OSError:
                continue
            yield path


def _usage_sample(line, log_index=0):
    """One (request_id, tokens) pair from a session line, or None.

    The request key is the step's own coordinates (`turn`/`step`) prefixed by
    the log's ordinal in this scan: content-free, stable across a restatement
    of the same step, and distinct across two logs that both moved during the
    run. Nothing else from the line is read.
    """
    try:
        event = json.loads(line)
    except (TypeError, ValueError):
        return None
    if not isinstance(event, dict) or event.get("type") != "assistant/message":
        return None
    data = event.get("data")
    if not isinstance(data, dict):
        return None
    usage = data.get("usage")
    if not isinstance(usage, dict):
        usage = _stream_usage(data.get("stream"))
    if not isinstance(usage, dict):
        return None
    return {
        "request_id": "log%d.turn%s.step%s" % (log_index, data.get("turn"),
                                               data.get("step")),
        "tokens": dsh_telemetry.normalize_dsh_usage(usage),
    }


def _stream_usage(stream):
    """The LAST `usage` chunk embedded in one assistant stream record list.

    Last, not first: a re-streamed attempt restates its accounting, and the
    final statement is the settled one (the same choice dsh's own meter makes).
    """
    if not isinstance(stream, list):
        return None
    found = None
    for record in stream:
        chunk = record.get("chunk") if isinstance(record, dict) else None
        for candidate in (chunk, record):
            if (isinstance(candidate, dict) and candidate.get("type") == "usage"
                    and isinstance(candidate.get("usage"), dict)):
                found = candidate["usage"]
    return found


# Public compatibility name; the source API also remains available.
run_worker = run_task
