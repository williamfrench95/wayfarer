"""Standalone, stdlib-only DSH worker. Importing never enables or launches it."""
from .telemetry import (      # noqa: F401
    BASIS_CUMULATIVE, BASIS_INCREMENTAL, SCHEMA, DshTelemetry, UsageLedger,
    empty_tokens, new_run_id, normalize_deepseek_usage, normalize_dsh_usage,
)
from .worker import (         # noqa: F401
    DEFAULT_MODEL, DEFAULT_TIMEOUT_S, ENABLE_ENV, ENDPOINT, MAX_TIMEOUT_S,
    PROVIDER, WORKTREE_ENV, DshWorkerRefusal, build_command, check_worktree,
    dsh_home, is_enabled, refuse_protected_targets, resolve_command,
    resolve_timeout, run_task, run_worker, session_usage_samples, terminate_tree,
)
