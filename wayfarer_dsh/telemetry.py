"""Metadata-only JSONL telemetry for the dsh worker (docs/DSH_WORKER_TELEMETRY.md).

This module exists because the dsh worker shells out to a THIRD-PARTY agent
CLI (`@deepseek-ai/dsh`) whose stdout is the model's final message and whose
stderr is the model's streamed reasoning. Both are content. Neither may ever
reach a log line. So the rule here is inverted from a normal logger: nothing
is written unless it is explicitly on the allow-list below.

WHAT A LINE MAY CARRY (the whole list):

    schema event ts run_id provider model request_id usage_basis status
    duration_ms error_class tokens{input,output,cache_read,cache_creation}

WHAT A LINE MAY NEVER CARRY: prompt text, response text, reasoning text,
code, diffs, file contents, file paths, environment variable names or
values, credentials, tool names, or tool arguments. `build()` assembles its
record field-by-field from that allow-list rather than merging a caller-
supplied dict, so a caller CANNOT smuggle an extra key in; see build()'s
docstring for why that shape was chosen over a merge.

TWO NUMERIC RULES, both about not inventing usage:

  1. An unknown count is None -> JSON `null`. Never 0. A zero is a claim
     ("this request consumed no input tokens") and it is almost always a
     false one; `null` is the honest "the provider did not tell us".
  2. A total that has ANY unknown component is itself unknown. UsageLedger
     does not sum the known half and quietly drop the rest, because a
     partial sum is indistinguishable, downstream, from a complete one.

A telemetry failure must never take down the
run it is measuring: every write is guarded and degrades to a warning.
"""
import json
import os
import threading
import time
import uuid

SCHEMA = "dsh.telemetry/v1"

# The four event kinds. `provider_request` is the only one that normally
# carries token counts; the others carry `null` unless a total is known.
EVENT_RUN_START = "run_start"
EVENT_PROVIDER_REQUEST = "provider_request"
EVENT_RUN_END = "run_end"
EVENT_ERROR = "error"
EVENTS = (EVENT_RUN_START, EVENT_PROVIDER_REQUEST, EVENT_RUN_END, EVENT_ERROR)

STATUSES = ("started", "ok", "error", "timeout")

# How a `tokens` block relates to the rest of the run. This is the field
# that makes double-counting impossible; see UsageLedger.
BASIS_INCREMENTAL = "incremental"
BASIS_CUMULATIVE = "cumulative"
BASES = (BASIS_INCREMENTAL, BASIS_CUMULATIVE)

TOKEN_FIELDS = ("input", "output", "cache_read", "cache_creation")


def new_run_id():
    """A unique id for one dsh worker run.

    uuid4 rather than a counter or a pid/timestamp pair: telemetry from
    concurrent runs appends to the same file, and the run id is the only
    thing that lets a reader partition those interleaved lines back into
    runs. Carries no host, user, or path information.
    """
    return "dshrun-" + uuid.uuid4().hex


def _int_or_none(value):
    """Coerce one provider-reported count to `int` or None -- never 0-by-default.

    Anything that is not a real, finite, non-negative integer count becomes
    None: absent keys, JSON `null`, bools (`True` is an `int` in Python and
    would otherwise silently become 1), floats that are not whole, negative
    values, and unparseable strings. The bool check must come first for
    exactly that reason.
    """
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        return int(value) if value >= 0 and value == int(value) else None
    if isinstance(value, str):
        try:
            parsed = int(value.strip())
        except (TypeError, ValueError):
            return None
        return parsed if parsed >= 0 else None
    return None


def empty_tokens():
    """A token block with every count unknown. The default for every event."""
    return {field: None for field in TOKEN_FIELDS}


def normalize_deepseek_usage(raw):
    """Map one DeepSeek `usage` object onto this schema's four counts.

    Field names taken from the installed adapter
    (`@deepseek-ai/dsh-llm-deepseek`, which reads `prompt_tokens`,
    `completion_tokens`, `prompt_cache_hit_tokens`,
    `prompt_cache_miss_tokens`, and `prompt_tokens_details.cached_tokens`).

    `input` is UNCACHED input, to match what the meter in
    `@deepseek-ai/dsh-token-meter` calls `uncachedInputTokens` -- otherwise
    `input + cache_read` would double-count the cached prefix, since
    DeepSeek's `prompt_tokens` is the TOTAL prompt including cache hits.
    Preference order: the provider's own miss counter, else
    `prompt_tokens - cache_read` when both are known, else `prompt_tokens`
    when there is no cache figure to subtract.

    `cache_creation` is ALWAYS None here. The official DeepSeek API bills
    cache writes but reports no cache-creation counter, so there is no
    honest value to record -- and this is precisely the case rule 1 exists
    for: writing 0 would assert "nothing was cached this request", which
    the provider never said.
    """
    tokens = empty_tokens()
    if not isinstance(raw, dict):
        return tokens

    details = raw.get("prompt_tokens_details")
    cached_detail = details.get("cached_tokens") if isinstance(details, dict) else None
    cache_read = _int_or_none(raw.get("prompt_cache_hit_tokens"))
    if cache_read is None:
        cache_read = _int_or_none(cached_detail)

    prompt = _int_or_none(raw.get("prompt_tokens"))
    miss = _int_or_none(raw.get("prompt_cache_miss_tokens"))
    if miss is not None:
        uncached = miss
    elif prompt is not None and cache_read is not None:
        # Never let a provider inconsistency manufacture a negative count.
        uncached = prompt - cache_read if prompt >= cache_read else None
    else:
        uncached = prompt

    tokens["input"] = uncached
    tokens["output"] = _int_or_none(raw.get("completion_tokens"))
    tokens["cache_read"] = cache_read
    tokens["cache_creation"] = None
    return tokens


def normalize_dsh_usage(raw):
    """Map one dsh `TokenUsage` onto this schema's four counts.

    The other normalizer's input is DeepSeek's raw wire `usage`; this one's is
    what dsh has ALREADY normalized and written into its session log
    (@deepseek-ai/dsh-llm types.d.ts TokenUsage: `inputTokens`,
    `outputTokens`, `cacheReadTokens?`, `cacheWriteTokens?`,
    `reasoningTokens?`). Both exist because the worker reads the second and a
    caller holding a raw provider response needs the first.

    `inputTokens` maps straight onto `input` with NO subtraction: the adapter
    has already made these buckets disjoint (`inputTokens = prompt_tokens -
    cacheRead`, @deepseek-ai/dsh-llm-deepseek), so subtracting again would
    undercount by exactly the cached prefix.

    `cache_creation` comes from `cacheWriteTokens` when the adapter reported
    one and stays None otherwise -- the official DeepSeek route reports no
    cache-write counter, and an absent counter is unknown, not zero.
    `reasoningTokens` is deliberately dropped: it is a SUBSET of
    `outputTokens`, so recording it in a sibling field would double-count the
    reasoning half of the output.
    """
    tokens = empty_tokens()
    if not isinstance(raw, dict):
        return tokens
    tokens["input"] = _int_or_none(raw.get("inputTokens"))
    tokens["output"] = _int_or_none(raw.get("outputTokens"))
    tokens["cache_read"] = _int_or_none(raw.get("cacheReadTokens"))
    tokens["cache_creation"] = _int_or_none(raw.get("cacheWriteTokens"))
    return tokens


class UsageLedger:
    """Fold per-request usage into one run total without double-counting.

    The hazard this class exists for: a provider (or an agent CLI wrapping
    one) may report usage EITHER as "what this request just consumed"
    (incremental) or as "what this run has consumed so far" (cumulative),
    and the two look identical on the wire -- a `tokens` block of integers.
    Summing a cumulative series inflates the total; replacing an
    incremental series discards everything but the last request. So
    `usage_basis` is recorded on every event and the fold branches on it:

      - cumulative: the newest cumulative event's tokens ARE the run total.
        Replace. Never add, and never add anything else to them.
      - incremental: keep the latest tokens seen per `request_id` and sum
        ACROSS distinct request ids. Keeping the latest rather than adding
        is what makes a restatement of one request safe -- dsh's own meter
        does the same thing (`addReplacing` keyed by turn/step in
        `@deepseek-ai/dsh-token-meter`), because a retried or re-streamed
        attempt re-reports the SAME request rather than a new one.

    MIXED RUNS: if any cumulative event was recorded, cumulative wins and
    incremental events are ignored for the total. A run that reports both
    has one authoritative running total already; adding per-request deltas
    on top of it is the exact double-count this class prevents. This is a
    deterministic precedence rule, not an error, so a provider that starts
    emitting a summary line mid-run cannot corrupt an existing reader.

    An event with no `request_id` gets a synthetic per-event key, so two
    anonymous requests still sum and are never mistaken for restatements
    of each other.
    """

    def __init__(self):
        self._incremental = {}      # request key -> tokens dict (latest wins)
        self._order = []            # insertion order, for stable iteration
        self._cumulative = None     # latest cumulative tokens, or None
        self._anonymous = 0

    def record(self, tokens, usage_basis, request_id=None):
        """Fold one usage sample. An unknown basis is ignored, never guessed."""
        if usage_basis not in BASES:
            return
        block = {field: _int_or_none((tokens or {}).get(field))
                 for field in TOKEN_FIELDS}
        if usage_basis == BASIS_CUMULATIVE:
            self._cumulative = block
            return
        if request_id is None:
            self._anonymous += 1
            key = "__anon_" + str(self._anonymous)
        else:
            key = str(request_id)
        if key not in self._incremental:
            self._order.append(key)
        self._incremental[key] = block

    @property
    def basis(self):
        """The basis a reader should attribute `total()` to."""
        return BASIS_CUMULATIVE if self._cumulative is not None else BASIS_INCREMENTAL

    def total(self):
        """The run total, with every not-fully-known field as None.

        A field is None when there were no contributions at all, or when
        ANY contribution to it was None. Rule 2: a sum missing a term is
        not a smaller sum, it is an unknown one, and returning the partial
        figure would let a reader bill against a number nobody measured.
        """
        if self._cumulative is not None:
            return dict(self._cumulative)
        if not self._order:
            return empty_tokens()
        total = empty_tokens()
        for field in TOKEN_FIELDS:
            running = 0
            for key in self._order:
                value = self._incremental[key][field]
                if value is None:
                    running = None
                    break
                running += value
            total[field] = running
        return total


class DshTelemetry:
    """Append-only JSONL writer for one dsh worker run.

    Holds a lock because a run's provider events and its run_end may be
    written from different threads (the subprocess timeout path can settle
    on a watchdog), and a torn line would break the file for every later
    reader.
    """

    def __init__(self, path, run_id=None, provider="deepseek", model=None):
        self.path = path
        self.run_id = run_id or new_run_id()
        self.provider = provider
        self.model = model
        self.ledger = UsageLedger()
        self.warnings = []
        self._lock = threading.Lock()

    @staticmethod
    def _ts():
        """ISO-8601 UTC, second resolution. Carries no local timezone offset."""
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    def build(self, event, status, usage_basis=BASIS_INCREMENTAL,
              request_id=None, duration_ms=None, tokens=None,
              error_class=None, model=None):
        """Build one record from the allow-list. Pure; does not write.

        Every key is assigned here explicitly. There is deliberately no
        `record.update(extra)` seam and no `**kwargs` passthrough: this
        function IS the schema, and the only way to add a field is to edit
        this list, which is a reviewable diff. A merge seam would make
        "can a line ever contain content?" unanswerable by reading this
        file, which is the one question this module has to keep cheap.
        """
        block = empty_tokens()
        for field in TOKEN_FIELDS:
            block[field] = _int_or_none((tokens or {}).get(field))
        return {
            "schema": SCHEMA,
            "event": event if event in EVENTS else EVENT_ERROR,
            "ts": self._ts(),
            "run_id": self.run_id,
            "provider": self.provider,
            "model": model if model is not None else self.model,
            "request_id": str(request_id) if request_id is not None else None,
            "usage_basis": usage_basis if usage_basis in BASES else BASIS_INCREMENTAL,
            "status": status if status in STATUSES else "error",
            "duration_ms": _int_or_none(duration_ms),
            "error_class": str(error_class) if error_class is not None else None,
            "tokens": block,
        }

    def emit(self, event, status, **fields):
        """Build, fold into the ledger, and append one line. Never raises.

        Returns the record even when the append failed, so a caller (and a
        test) can assert on the shape without a filesystem. A write failure
        is appended to `self.warnings` rather than propagated: losing a
        telemetry line must not lose the run.
        """
        record = self.build(event, status, **fields)
        if record["event"] == EVENT_PROVIDER_REQUEST:
            self.ledger.record(record["tokens"], record["usage_basis"],
                               record["request_id"])
        try:
            parent = os.path.dirname(os.path.abspath(self.path))
            if parent:
                os.makedirs(parent, exist_ok=True)
            line = json.dumps(record, ensure_ascii=False, sort_keys=True)
            with self._lock:
                with open(self.path, "a", encoding="utf-8") as handle:
                    handle.write(line + "\n")
        except Exception as exc:            # noqa: BLE001 - never fatal
            self.warnings.append("dsh telemetry write failed: " + type(exc).__name__)
        return record
