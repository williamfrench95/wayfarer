#!/usr/bin/env python3
"""One bounded cockpit dsh run: read a JSON request, guard it, run the core worker.

The cockpit chat daemon is Node; the locally owned dsh worker is Python
(`wayfarer_dsh.worker`, installed beside this bridge). This
bridge exists so that exactly one thing crosses between them: a JSON request
on stdin, and a JSON result on stdout. Nothing else.

WHY STDIN AND A REPLACED LAUNCHER.

  * The request -- which carries an arbitrary user prompt -- arrives on stdin.
    It is never re-parsed by a shell, and it is never an argv element of
    anything that could split it.
  * Run argv is built by the trusted core (`build_command`), so argv[0] is the
    resolved `dsh` launcher. On Windows that launcher is `dsh.cmd`, a batch
    file, and a batch file RE-PARSES its own command line -- which is a
    command-injection surface for an arbitrary prompt. The `_runner` hook
    below validates that argv[0] is the expected dsh launcher and replaces it
    with `node.exe` plus the installed `@deepseek-ai/dsh/lib/bin.js`, spawned
    with `shell=False`. The task therefore reaches node as ONE argv element
    and is never re-parsed. `dsh.cmd` is never executed.
  * The worker is imported directly from the local package. Neither a request
    nor a core-root environment setting selects another source checkout.

WHAT LEAVES THIS PROCESS. `text` (the model's final message) and the core's
normalized token block. The telemetry the core writes stays metadata-only:
no prompt, no response, no reasoning, no paths
(docs/DSH_WORKER_TELEMETRY.md). This module adds no log of its own, and it
never puts stderr -- the model's streamed reasoning -- anywhere.

READ-ONLY BY DEFAULT. A read-only run boots the core's tool-free overlay
(`toolfree.patch.yml`): no tool row at all. An edit run (`allowEdits: true`)
boots `cockpit-dsh.patch.yml` instead, which keeps the filesystem/bash/web
tools and removes subagents and the workflow worker thread (web access was
re-enabled 2026-09-15; see the overlay's own header for why). Neither overlay
is an OS sandbox; both are policy overlays, exactly as the core docstring says.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import uuid

# The request bound. A JSON body is bounded the same way the cockpit chat's own
# request bodies are; an oversize body is a guarded refusal, not a crash.
REQUEST_LIMIT_BYTES = 64 * 1024

# The reply bound. The cockpit trims further; this only stops one runaway
# stdout from being carried around in memory.
TEXT_LIMIT_CHARS = 64 * 1024

DEFAULT_MODEL = "deepseek-flash"
DEFAULT_TIMEOUT_MS = 1800 * 1000
MAX_TIMEOUT_MS = 7200 * 1000

# Boot composition for `--check`: a config dump, no provider request.
CHECK_TIMEOUT_S = 120.0

# Required row identities from cockpit-dsh.patch.yml and the core's
# toolfree.patch.yml. A damaged overlay must not reduce this minimum. Additional
# rows declared by an overlay are checked too. These are policy rows, not an OS
# confinement guarantee.
EDIT_DISABLED_IDS = frozenset((
    "tool-ralph", "workflow-worker-thread", "tool-workflow",
    "tool-subagent", "tool-subagent-control", "tool-subagent-fork",
    "tool-subagent-list-agents", "subagent", "subagent-spawn-in-process",
    "subagent-fork-in-process",
))
READONLY_DISABLED_IDS = EDIT_DISABLED_IDS | frozenset((
    "tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search",
    "tool-skill", "tool-todo", "tool-goal", "tool-web",
))
DUMP_LIMIT_CHARS = 2 * 1024 * 1024

# The dsh launcher this bridge is willing to replace, and the entry the launcher
# would have run. Both are fixed: nothing in the request can steer them.
DSH_COMMAND = "dsh"
DSH_ENTRY = os.path.join("node_modules", "@deepseek-ai", "dsh", "lib", "bin.js")
NODE_ENV = "WAYFARER_DSH_NODE"
COMMON_ROOT_ENV = "WAYFARER_DSH_RUNTIME_ROOT"
STATE_ROOT_ENV = "WAYFARER_DSH_STATE_ROOT"

# Only the explicit state directory holds telemetry and per-run DSH homes.
TELEMETRY_NAME = "dsh_telemetry.jsonl"
RUNS_DIRNAME = "runs"

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
HERE = SCRIPT_DIR if os.path.isfile(os.path.join(SCRIPT_DIR, "wayfarer_dsh", "worker.py")) else os.path.dirname(os.path.dirname(SCRIPT_DIR))


class Refusal(Exception):
    """A structured refusal: a stable kind plus a path-free reason."""

    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind


# --- result envelopes ------------------------------------------------------


def failure(kind, message="", model=DEFAULT_MODEL):
    """The error envelope. `text` carries at most a path-free reason."""
    return {"status": "error", "kind": kind, "text": str(message or ""),
            "model": model, "usage": None, "id": None, "partial": False}


def usage_block(tokens):
    """The core's `tokens` block in the cockpit's token vocabulary.

    The core records `input`/`output`/`cache_read`/`cache_creation`. `input` is
    UNCACHED input, so the collector's convention is that the total prompt is
    `input + cache_read` with `cache_read` the cached subset: `input_tokens` is
    that sum and is unknown unless BOTH terms are known. A count the provider
    never reported is None and stays None -- never 0.
    """
    if not isinstance(tokens, dict):
        return None
    uncached = _count(tokens.get("input"))
    cached = _count(tokens.get("cache_read"))
    total = uncached + cached if uncached is not None and cached is not None else None
    mapped = {"input_tokens": total,
              "output_tokens": _count(tokens.get("output")),
              "cached_tokens": cached}
    if all(value is None for value in mapped.values()):
        return None
    return mapped


# --- trusted roots ---------------------------------------------------------


def _real(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(str(path))))


def _count(value):
    """A non-negative integer count, or None. A never-reported count is not 0."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


_CORE = None


def load_core():
    """Import the locally owned package without discovery or sys.path edits."""
    global _CORE
    if _CORE is not None:
        return _CORE
    if not os.path.isfile(os.path.join(HERE, "wayfarer_dsh", "worker.py")):
        raise Refusal("core_missing", "the local worker package is not available")
    try:
        from wayfarer_dsh import worker as core
    except ImportError as exc:
        raise Refusal("core_missing", "the local worker package is not available") from exc
    _CORE = core
    return core


# --- launcher --------------------------------------------------------------


def _shim_stem(value):
    """`dsh.cmd` -> `dsh`. The launcher NAME, never a full path comparison."""
    base = os.path.basename(str(value or "")).strip().lower()
    for suffix in (".cmd", ".ps1", ".exe", ".bat"):
        if base.endswith(suffix):
            return base[:-len(suffix)]
    return base


def resolve_launcher(argv0=None):
    """Run the pinned local entry with the adapter's Node executable, no shim."""
    node = str(os.environ.get(NODE_ENV) or "").strip()
    node = shutil.which(node) if node else None
    if not node or os.path.splitext(node)[1].lower() in (".cmd", ".bat", ".ps1"):
        node = shutil.which("node") or shutil.which("node.exe") or ""
    if not node:
        raise Refusal("dsh_missing", "node is not available to run the dsh entry")

    entry = os.path.join(HERE, DSH_ENTRY)
    if not os.path.isfile(entry):
        raise Refusal("dsh_missing", "the installed @deepseek-ai/dsh entry was not found")
    return node, entry


def inject_patch(args, patch_path):
    """Put `--patch <path>` into a `--profile <name> <task>` arg list.

    Used only for an edit run: the core adds its tool-free overlay for a
    read-only run, and passes no overlay at all otherwise, because the core
    owns exactly one shipped patch. The cockpit's edit overlay is this
    worktree's own file, so the adapter adds it here rather than changing the
    core.
    """
    args = [str(part) for part in args]
    if "--patch" in args:
        raise Refusal("bad_launch", "the command already carries a patch overlay")
    if len(args) < 3 or args[0] != "--profile":
        raise Refusal("bad_launch", "the command is not a headless profile invocation")
    return args[:2] + ["--patch", patch_path] + args[2:]


def launch_argv(argv, edits_patch=None):
    """The real argv: node plus the dsh entry, never the launcher shim.

    `argv[0]` must name dsh; it is validated but never executed.
    """
    argv = [str(part) for part in argv]
    if not argv:
        raise Refusal("bad_launch", "the command is empty")
    expected = DSH_COMMAND
    if not expected or _shim_stem(argv[0]) != expected:
        raise Refusal("bad_launch", "the launcher is not the expected dsh shim")
    node, entry = resolve_launcher(argv[0])
    rest = list(argv[1:])
    if edits_patch:
        rest = inject_patch(rest, edits_patch)
    return [node, entry] + rest


# --- child process ---------------------------------------------------------


def _terminate(proc, core=None):
    """Take the child tree down through the core's own bounded teardown."""
    terminate = getattr(core, "terminate_tree", None) if core is not None else None
    if callable(terminate):
        try:
            terminate(proc)
            return
        except Exception:                               # noqa: BLE001 - fall through
            pass
    try:
        proc.kill()
    except Exception:                                   # noqa: BLE001 - already gone
        pass


def spawn(argv, cwd, env, timeout, core=None):
    """Run one child in its own process group/tree, with bounded teardown.

    The child is a direct `node.exe` here, so the timeout kills the process
    this call started and its descendants -- never a sibling run. Same shape
    as the core's own runner; `shell=False` is the point of the launch rewrite.
    """
    kwargs = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else:
        kwargs["start_new_session"] = True
    proc = subprocess.Popen(argv, cwd=cwd, env=env, shell=False, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace", **kwargs)
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _terminate(proc, core)
        try:
            proc.communicate(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
        raise
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)


# --- paths -----------------------------------------------------------------


def common_root(worktree=None):
    """Require runtime storage strictly within an explicit, separate state root."""
    override = str(os.environ.get(COMMON_ROOT_ENV) or "").strip()
    if not override or not os.path.isabs(override):
        raise Refusal("no_runtime_root", "an explicit absolute runtime root is required")
    root = _real(override)
    owner = str(os.environ.get(STATE_ROOT_ENV) or "").strip()
    if not owner or not os.path.isabs(owner):
        raise Refusal("no_state_root", "an explicit absolute state root is required")
    state = _real(owner)
    try:
        inside = root != state and os.path.commonpath((root, state)) == state
    except ValueError:
        inside = False
    if not inside:
        raise Refusal("bad_runtime_root", "runtime storage must be strictly inside its state root")
    for other in (HERE, worktree or os.getcwd()):
        other = _real(other)
        try:
            overlap = os.path.commonpath((state, other)) in (state, other)
        except ValueError:  # Distinct Windows drives cannot overlap.
            overlap = False
        if overlap:
            raise Refusal("bad_runtime_root", "state storage overlaps source or worktree")
    return root


def telemetry_path(worktree=None):
    return os.path.join(common_root(worktree), TELEMETRY_NAME)


def edits_patch_path():
    local = os.path.join(HERE, "cockpit-dsh.patch.yml")
    if os.path.isfile(local):
        return local
    return os.path.join(SCRIPT_DIR, "cockpit-dsh.patch.yml")


# --- requests --------------------------------------------------------------


def parse_timeout_ms(value):
    """A bounded millisecond timeout, or a refusal. Never a silent default."""
    if value is None:
        return DEFAULT_TIMEOUT_MS
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise Refusal("bad_timeout", "the timeout must be a number of milliseconds")
    if value != value or value <= 0:
        raise Refusal("bad_timeout", "the timeout must be positive")
    return float(min(float(value), float(MAX_TIMEOUT_MS)))


def run(request):
    """One bounded run. Returns an envelope; never raises to the caller."""
    core = load_core()

    prompt = request.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise Refusal("empty_prompt", "the prompt must be non-empty")
    # Preserve the frozen adapter's protected-file refusal independently of
    # the local worker package's generic credential-file policy.
    if re.search(r"data[/\\]agent_config\.json", prompt, re.IGNORECASE):
        raise Refusal("refused", "instruction names a protected file")

    model = DEFAULT_MODEL
    if isinstance(request.get("model"), str) and request["model"].strip():
        model = request["model"].strip()
    allow_edits = request.get("allowEdits") is True
    timeout_ms = parse_timeout_ms(request.get("timeoutMs"))

    worktree = str(request.get("worktree") or "").strip()
    if not worktree:
        raise Refusal("no_worktree", "the request names no worktree")
    worktree = os.path.abspath(worktree)

    # Fail early with a precise kind when dsh is not installed at all.
    resolve_launcher()

    patch = edits_patch_path() if allow_edits else None
    if allow_edits and not os.path.isfile(patch):
        raise Refusal("patch_missing", "the edit overlay is not present")

    run_env = dict(os.environ)
    run_env[core.ENABLE_ENV] = "1"
    run_env[core.WORKTREE_ENV] = worktree
    # One runtime directory per run: the $DSH_HOME the child boots against is
    # therefore this run's alone, so its session log cannot be re-billed by a
    # later run. The telemetry file stays common so a reader can follow runs.
    run_env[core.RUNTIME_ENV] = os.path.join(common_root(worktree), RUNS_DIRNAME,
                                             uuid.uuid4().hex)

    captured = {"stdout": "", "refusal": None}

    def _runner(argv, cwd, env, timeout):
        try:
            real = launch_argv(argv, edits_patch=patch if model == DEFAULT_MODEL else None)
        except Refusal as exc:
            captured["refusal"] = exc
            raise
        try:
            completed = spawn(real, cwd, env, timeout, core=core)
        except subprocess.TimeoutExpired:
            raise
        captured["stdout"] = getattr(completed, "stdout", "") or ""
        return completed

    try:
        result = core.run_task(prompt, timeout_s=timeout_ms / 1000.0,
                               telemetry_path=telemetry_path(worktree),
                               env=run_env, cwd=worktree, designated=worktree,
                               tool_free=not allow_edits, model=model,
                               _runner=_runner)
    except Exception as exc:                            # noqa: BLE001 - reported, never raised
        if captured["refusal"] is not None:
            return failure(captured["refusal"].kind, str(captured["refusal"]), model)
        if isinstance(exc, subprocess.TimeoutExpired):
            return {"status": "timeout", "kind": "TimeoutExpired", "text": "",
                    "model": model, "usage": None, "id": None, "partial": False}
        refusal_type = getattr(core, "DshWorkerRefusal", None)
        if isinstance(refusal_type, type) and isinstance(exc, refusal_type):
            return failure("refused", str(exc), model)
        if isinstance(exc, Refusal):
            return failure(exc.kind, str(exc), model)
        return failure("runner_error", type(exc).__name__, model)

    text = str(captured["stdout"] or "")[:TEXT_LIMIT_CHARS]
    status = "completed" if result.get("status") == "ok" else str(result.get("status") or "error")
    if status not in ("completed", "error", "timeout"):
        status = "error"
    return {
        "status": status,
        "kind": None if status == "completed" else (result.get("error_class") or "error"),
        "text": text,
        "model": result.get("model") or model,
        "usage": usage_block(result.get("tokens")),
        "id": result.get("run_id"),
        "partial": bool(text.strip()) and status != "completed",
    }


def _dump_rows(text):
    """Read direct fields of the CLI's canonical YAML entry-list serialization.

    dsh-app-boot/renderConfigDump composes the layers, then uses js-yaml.dump
    with noRefs and source comments. The shipped guard ids are top-level rows.
    This deliberately narrow, dependency-free reader is NOT a general YAML
    loader: unsupported shapes fail closed. Nested config and !!js block text
    are opaque, never evaluated or mistaken for direct id/disabled fields.
    """
    if not isinstance(text, str) or len(text) > DUMP_LIMIT_CHARS:
        raise ValueError("invalid dump")
    rows, current, nested = [], None, False
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line[:len(line) - len(line.lstrip())]:
            raise ValueError("tab indentation")
        if line.startswith("- "):
            current = {}
            rows.append(current)
            field = line[2:]
        elif current is not None and line.startswith("  ") and not line.startswith("   "):
            if line.startswith("  - "):
                if not nested:
                    raise ValueError("unexpected sequence")
                continue
            field = line[2:]
        elif current is not None and line.startswith("    ") and nested:
            continue
        else:
            raise ValueError("unsupported entry layout")
        match = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_-]*):(?: (.*))?", field)
        if not match or match[1] in current:
            raise ValueError("malformed or duplicate field")
        key, value = match[1], match[2] or ""
        current[key] = value
        nested = not value or bool(re.fullmatch(r"(?:!!js )?[|>][-+]?", value))
    if not rows:
        raise ValueError("empty dump")
    return rows


def _row_id(row):
    value = row.get("id")
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9-]*", value):
        raise ValueError("invalid row id")
    return value


def _required_disabled_ids(patch, minimum):
    # Only the shipped disable-row overlay schema is accepted. Do not accept an
    # empty, weakened, duplicate, nested or expression-valued overlay as proof.
    with open(patch, encoding="utf-8") as source:
        rows = _dump_rows(source.read(DUMP_LIMIT_CHARS + 1))
    ids = set()
    for row in rows:
        name = _row_id(row)
        if set(row) != {"id", "disabled"} or row["disabled"] != "true" or name in ids:
            raise ValueError("invalid disable overlay")
        ids.add(name)
    if not minimum <= ids:
        raise ValueError("missing required overlay rows")
    return ids


def _disabled_evidence(text, required):
    by_id = {}
    for row in _dump_rows(text):
        if "id" not in row:
            continue
        name = _row_id(row)
        if name in by_id:
            raise ValueError("duplicate row id")
        by_id[name] = row
    missing = sorted(required - by_id.keys())
    invalid = sorted(name for name in required & by_id.keys()
                     if by_id[name].get("disabled") != "true")
    return {"disabled_rows": len(required) - len(missing) - len(invalid),
            "missing_rows": missing, "invalid_rows": invalid}


def check():
    """Compose both overlays through dsh's own `--dump-config`. Contacts nobody.

    This is what makes `writeCapable` an observation rather than a claim: the
    edit overlay is only advertised once dsh itself has composed a tree with
    it and every named row really came back disabled, with no provider
    request in between.
    """
    core = load_core()
    resolve_launcher()
    env = dict(os.environ)
    env[core.RUNTIME_ENV] = os.path.join(common_root(), "check")
    env = core.child_env(env)

    checks = []
    for name, patch, minimum in (("readonly", core.toolfree_patch_path(), READONLY_DISABLED_IDS),
                                 ("edits", edits_patch_path(), EDIT_DISABLED_IDS)):
        record = {"patch": name, "ok": False, "exit_code": None, "disabled_rows": 0,
                  "required_rows": len(minimum), "missing_rows": [], "invalid_rows": []}
        checks.append(record)
        try:
            required = _required_disabled_ids(patch, minimum)
            record["required_rows"] = len(required)
        except (OSError, UnicodeError, ValueError):
            record["reason"] = "invalid_patch"
            continue
        argv = [core.resolve_command(), "--profile", core.HEADLESS_PROFILE,
                "--patch", patch, "--dump-config"]
        try:
            completed = spawn(launch_argv(argv), os.getcwd(), env, CHECK_TIMEOUT_S, core=core)
        except Exception:                               # noqa: BLE001 - one failed check
            record["reason"] = "dump_failed"
            continue
        record["exit_code"] = completed.returncode
        try:
            record.update(_disabled_evidence(completed.stdout, required))
        except ValueError:
            record["reason"] = "invalid_dump"
            continue
        record["ok"] = (completed.returncode == 0 and not record["missing_rows"]
                        and not record["invalid_rows"])
        if not record["ok"]:
            record["reason"] = "required_rows_not_disabled" if completed.returncode == 0 else "dump_failed"

    ok = bool(checks) and all(item["ok"] for item in checks)
    return {"mode": "check", "status": "completed" if ok else "error",
            "kind": None if ok else "check_failed", "text": "", "model": DEFAULT_MODEL,
            "usage": None, "id": None, "partial": False, "checks": checks}


# --- entrypoint ------------------------------------------------------------


def handle(raw):
    """One request -> one envelope. The only place a refusal is turned into JSON."""
    if len(raw) > REQUEST_LIMIT_BYTES:
        return failure("request_too_large",
                       "the request is larger than %d bytes" % REQUEST_LIMIT_BYTES)
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return failure("bad_request", "the request is not UTF-8 JSON")
    if not isinstance(request, dict):
        return failure("bad_request", "the request must be a JSON object")
    try:
        if str(request.get("mode") or "run") == "check":
            return check()
        return run(request)
    except Refusal as exc:
        return failure(exc.kind, str(exc))
    except Exception as exc:                            # noqa: BLE001 - never a traceback
        return failure("runner_error", type(exc).__name__)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raw = sys.stdin.buffer.read(REQUEST_LIMIT_BYTES + 1)
    sys.stdout.write(json.dumps(handle(raw), ensure_ascii=False, sort_keys=True))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
