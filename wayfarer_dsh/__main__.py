"""Entrypoint for one bounded dsh worker run: python -m wayfarer_dsh ...

    python -m wayfarer_dsh --check                 compose the tool-free tree, contact nobody
    python -m wayfarer_dsh --task "say pong"       one bounded headless run

Prints ONE JSON object on stdout and nothing else, so a caller can parse the
result without reading the child's output. That shape is deliberate: a bounded
run reports once, at the end. Progressive JSONL streaming belongs to unbounded
runs, which this entrypoint does not offer -- there is no --stream flag to
mistake for one.

The JSON never carries model output, only the metadata run_task() returns (see
its docstring and docs/DSH_WORKER_TELEMETRY.md). Exit code 0 means the run
reported status "ok"; 1 means it did not; 2 means a guard refused before
anything was spawned.
"""
import argparse
import json
import os
import sys

from . import worker


def _parser():
    parser = argparse.ArgumentParser(prog="python -m wayfarer_dsh",
                                     description=__doc__.splitlines()[0])
    parser.add_argument("--task", help="the one-shot task text")
    parser.add_argument("--timeout", type=float, default=worker.DEFAULT_TIMEOUT_S,
                        help="seconds; default %d, clamped to %d"
                             % (worker.DEFAULT_TIMEOUT_S, worker.MAX_TIMEOUT_S))
    parser.add_argument("--designated", default=None,
                        help="the isolated worktree this run may use "
                             "(default: $" + worker.WORKTREE_ENV + ")")
    parser.add_argument("--telemetry", default=None,
                        help="JSONL path (default: the isolated runtime dir)")
    parser.add_argument("--model", default=worker.DEFAULT_MODEL,
                        help="only the headless profile default is supported")
    parser.add_argument("--check", action="store_true",
                        help="compose the tool-free profile tree and exit; "
                             "no provider contact, no task")
    parser.add_argument("--with-tools", action="store_true",
                        help="boot WITHOUT the tool-free overlay (not the smoke path)")
    return parser


def check(env=None, designated=None):
    """Compose the tool-free tree through dsh itself. Contacts no provider.

    Returns the CLI exit code and count of disabled rows in its dump.
    This is a composition diagnostic, not proof that every possible tool
    in an arbitrary installed profile is disabled.
    """
    environ = dict(env if env is not None else os.environ)
    environ[worker.WORKTREE_ENV] = worker.check_worktree(env=environ, designated=designated)
    home = os.path.join(worker.dsh_home(environ), "check-" + worker.dsh_telemetry.new_run_id())
    argv = [worker.resolve_command(), "--profile", worker.HEADLESS_PROFILE,
            "--patch", worker.toolfree_patch_path(), "--dump-config"]
    completed = worker._subprocess_runner(
        argv, os.getcwd(), worker.child_env(environ, dsh_home_path=home), 120)
    rows = [line for line in (completed.stdout or "").splitlines()
            if line.strip() == "disabled: true"]
    return completed.returncode, len(rows)


def main(argv=None):
    args = _parser().parse_args(argv)
    if args.check:
        try:
            code, disabled = check(designated=args.designated)
        except (worker.DshWorkerRefusal, OSError) as exc:
            print(json.dumps({"status": "refused", "reason": str(exc)}))
            return 2
        print(json.dumps({"mode": "check", "exit_code": code,
                          "disabled_rows": disabled,
                          "tool_free_patch": os.path.basename(
                              worker.toolfree_patch_path())}, sort_keys=True))
        return 0 if code == 0 and disabled else 1
    if not args.task:
        print(json.dumps({"status": "refused",
                          "reason": "--task or --check is required"}))
        return 2
    try:
        result = worker.run_task(args.task, timeout_s=args.timeout,
                                 telemetry_path=args.telemetry,
                                 designated=args.designated,
                                 tool_free=not args.with_tools, model=args.model)
    except worker.DshWorkerRefusal as exc:
        print(json.dumps({"status": "refused", "reason": str(exc)}, sort_keys=True))
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
