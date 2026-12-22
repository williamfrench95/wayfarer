"""Provider-free regressions for the real Python composition guard."""
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
SPEC = importlib.util.spec_from_file_location("cockpit_dsh_runner", ROOT / "src" / "workers" / "cockpit-dsh-runner.py")
RUNNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RUNNER)

# Independent expectations taken from the shipped edit and local tool-free
# overlays, not from the implementation's constants.
EDITS = (
    "tool-ralph", "workflow-worker-thread", "tool-workflow",
    "tool-subagent", "tool-subagent-control", "tool-subagent-fork",
    "tool-subagent-list-agents", "subagent", "subagent-spawn-in-process",
    "subagent-fork-in-process",
)
READONLY = EDITS + (
    "tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search",
    "tool-skill", "tool-todo", "tool-goal", "tool-web",
)


def rows(names, value="true"):
    return "".join(f"- id: {name}\n  disabled: {value}\n" for name in names)


class CheckTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix=".dsh-guard-test-", dir=HERE)
        self.addCleanup(self.temp.cleanup)
        self.readonly = Path(self.temp.name) / "toolfree.patch.yml"
        self.edits = Path(self.temp.name) / "cockpit-dsh.patch.yml"
        self.readonly.write_text(rows(READONLY), encoding="utf-8")
        self.edits.write_text(rows(EDITS), encoding="utf-8")
        self.dumps = {str(self.readonly): rows(READONLY), str(self.edits): rows(EDITS)}
        self.codes = {}
        self.calls = []
        core = SimpleNamespace(
            RUNTIME_ENV="TEST_DSH_RUNTIME", HEADLESS_PROFILE="headless",
            child_env=lambda env: env, resolve_command=lambda: "dsh",
            toolfree_patch_path=lambda: str(self.readonly),
        )
        for target, value in [
            ("load_core", lambda: core), ("resolve_launcher", lambda: ("node", "unused")),
            ("launch_argv", lambda argv: argv), ("common_root", lambda: self.temp.name),
            ("edits_patch_path", lambda: str(self.edits)), ("spawn", self.spawn),
        ]:
            mock = patch.object(RUNNER, target, value)
            mock.start()
            self.addCleanup(mock.stop)
        mock = patch.object(subprocess, "Popen", side_effect=AssertionError("No real process/provider"))
        mock.start()
        self.addCleanup(mock.stop)

    def spawn(self, argv, cwd, env, timeout, core):
        self.assertEqual(argv[:3], ["dsh", "--profile", "headless"])
        self.assertEqual(argv[3], "--patch")
        self.assertEqual(argv[5:], ["--dump-config"], "No task/provider invocation")
        self.assertEqual(timeout, RUNNER.CHECK_TIMEOUT_S)
        self.calls.append(argv)
        value = self.dumps[argv[4]]
        if isinstance(value, Exception):
            raise value
        return subprocess.CompletedProcess(argv, self.codes.get(argv[4], 0), value, "PRIVATE stderr")

    def check_row(self, name):
        result = RUNNER.check()
        self.assertEqual(result["text"], "")
        self.assertNotIn("PRIVATE", str(result))
        return result, next(item for item in result["checks"] if item["patch"] == name)

    def test_both_complete_composed_overlays_pass_without_a_provider(self):
        # dsh dumps a YAML entry list with source comments, nested config and
        # unevaluated !!js. Only direct row fields establish the guard.
        decoration = (
            "# == cordis.yml [patched by overlay]\n"
            "- name: '@deepseek-ai/service'\n  id: service\n  config:\n"
            "    expression: !!js |\n      false\n    disabled: true\n"
        )
        for key in self.dumps:
            self.dumps[key] = decoration + self.dumps[key]
        result = RUNNER.check()
        self.assertEqual(result["status"], "completed")
        self.assertEqual([r["disabled_rows"] for r in result["checks"]], [len(READONLY), len(EDITS)])
        self.assertEqual(len(self.calls), 2)

    def test_arbitrary_disabled_rows_do_not_establish_any_capability(self):
        for key in self.dumps:
            self.dumps[key] = rows([f"irrelevant-{i}" for i in range(40)])
        result = RUNNER.check()
        self.assertEqual(result["status"], "error")
        self.assertTrue(all(not row["ok"] for row in result["checks"]))

    def test_every_required_name_must_be_present_in_each_composed_overlay(self):
        for label, file, names in [("readonly", self.readonly, READONLY), ("edits", self.edits, EDITS)]:
            for missing in names:
                with self.subTest(overlay=label, missing=missing):
                    self.dumps[str(file)] = rows([n for n in names if n != missing]) + rows(["unrelated"])
                    _, row = self.check_row(label)
                    self.assertFalse(row["ok"])
                    self.assertIn(missing, row["missing_rows"])
            self.dumps[str(file)] = rows(names)

    def test_disabled_must_be_a_direct_literal_boolean_true(self):
        for label, file, names in [("readonly", self.readonly, READONLY), ("edits", self.edits, EDITS)]:
            for bad in ["false", '"true"', "'true'", "yes", "1", "null", "", "!!js true"]:
                with self.subTest(overlay=label, disabled=bad):
                    self.dumps[str(file)] = rows(names[1:]) + rows(names[:1], bad)
                    self.assertFalse(self.check_row(label)[1]["ok"])
            self.dumps[str(file)] = rows(names[1:]) + f"- id: {names[0]}\n  config:\n    disabled: true\n"
            self.assertFalse(self.check_row(label)[1]["ok"])
            self.dumps[str(file)] = rows(names)

    def test_missing_or_nested_lookalike_cannot_replace_a_required_row(self):
        for extra in [
            "- id: unrelated\n  config:\n    - id: tool-bash\n      disabled: true\n",
            "- id: unrelated\n  text: |\n    - id: tool-bash\n      disabled: true\n",
            "# - id: tool-bash\n#   disabled: true\n",
        ]:
            self.dumps[str(self.readonly)] = rows([n for n in READONLY if n != "tool-bash"]) + extra
            self.assertFalse(self.check_row("readonly")[1]["ok"])

    def test_duplicate_or_malformed_rows_fail_closed(self):
        for extra in [
            "- id: tool-subagent\n  disabled: false\n",
            "- id: tool-subagent\n  disabled: true\n",
            "- id: tool-fs\n  disabled: true\n  disabled: false\n",
            "unexpected root content\n", "---\n", "  - malformed\n",
        ]:
            with self.subTest(extra=extra):
                self.dumps[str(self.edits)] = rows(EDITS) + extra
                self.assertFalse(self.check_row("edits")[1]["ok"])

    def test_a_weakened_or_malformed_patch_cannot_lower_required_names(self):
        for body in [rows(EDITS[1:]), rows(EDITS, "false"), "garbage\n", rows(EDITS) + rows([EDITS[0]])]:
            with self.subTest(body=body[:50]):
                self.edits.write_text(body, encoding="utf-8")
                self.calls.clear()
                self.assertFalse(self.check_row("edits")[1]["ok"])
                self.assertTrue(all(call[4] != str(self.edits) for call in self.calls))

    def test_edits_no_longer_requires_web_disabled_but_readonly_still_does(self):
        # tool-web is deliberately enabled for edits:
        # an edits composition that leaves it enabled is a passing check, while the
        # same composition on readonly (which never grants tools at all) still fails.
        self.assertNotIn("tool-web", EDITS)
        self.assertIn("tool-web", READONLY)
        self.dumps[str(self.edits)] = rows(EDITS) + "- id: tool-web\n  disabled: false\n"
        self.assertTrue(self.check_row("edits")[1]["ok"])
        self.dumps[str(self.readonly)] = rows([n for n in READONLY if n != "tool-web"]) + "- id: tool-web\n  disabled: false\n"
        self.assertFalse(self.check_row("readonly")[1]["ok"])

    def test_additional_named_patch_row_is_also_required(self):
        self.edits.write_text(rows(EDITS + ("tool-new-external",)), encoding="utf-8")
        self.assertFalse(self.check_row("edits")[1]["ok"])
        self.dumps[str(self.edits)] += rows(["tool-new-external"])
        self.assertTrue(self.check_row("edits")[1]["ok"])

    def test_missing_patch_bad_exit_timeout_and_empty_dump_fail_closed(self):
        self.codes[str(self.edits)] = 7
        result, row = self.check_row("edits")
        self.assertFalse(row["ok"])
        self.assertTrue(result["checks"][0]["ok"], "Read-only remains independently reported")
        self.codes.clear()
        for dump in ["", subprocess.TimeoutExpired("dump", 120)]:
            self.dumps[str(self.edits)] = dump
            self.assertFalse(self.check_row("edits")[1]["ok"])
        self.edits.unlink()
        self.assertFalse(self.check_row("edits")[1]["ok"])


class StandaloneWiringTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix=".dsh-wiring-test-", dir=HERE)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.install = self.root / "install"
        self.worktree = self.root / "worktree"
        self.state = self.root / "state"
        self.install.mkdir()
        self.worktree.mkdir()
        self.entry = self.install / RUNNER.DSH_ENTRY
        self.entry.parent.mkdir(parents=True)
        self.entry.write_text("throw new Error('unit fixture must not execute');", encoding="utf-8")
        for target, kwargs in [
            (RUNNER, {"HERE": str(self.install), "_CORE": None}),
        ]:
            mock = patch.multiple(target, **kwargs)
            mock.start()
            self.addCleanup(mock.stop)
        mock = patch.object(subprocess, "Popen", side_effect=AssertionError("No real process/provider"))
        mock.start()
        self.addCleanup(mock.stop)

    def test_local_worker_import_never_changes_sys_path_or_obeys_core_root_variables(self):
        before = list(sys.path)
        with patch.object(RUNNER, "HERE", str(ROOT)), patch.dict(os.environ, {
            "MAESTRA_DSH_CORE_ROOT": str(self.root / "absent"),
            "MAESTRA_DSH_CORE_ROOTS": str(self.root / "absent"),
            "WAYFARER_DSH_CORE_ROOT": str(self.root / "absent"),
        }):
            core = RUNNER.load_core()
        self.assertEqual(Path(core.__file__).resolve(), (ROOT / "wayfarer_dsh" / "worker.py").resolve())
        self.assertEqual(sys.path, before)

    def test_missing_local_package_cannot_fall_back_to_an_importable_worker(self):
        with self.assertRaises(RUNNER.Refusal) as caught:
            RUNNER.load_core()
        self.assertEqual(caught.exception.kind, "core_missing")

    def test_runtime_is_explicit_and_telemetry_cannot_be_redirected_elsewhere(self):
        for value in ["", "relative"]:
            with self.subTest(value=value), patch.dict(os.environ, {
                "WAYFARER_DSH_RUNTIME_ROOT": value,
                "MAESTRA_DSH_RUNTIME_ROOT": str(self.state),
            }):
                with self.assertRaises(RUNNER.Refusal) as caught:
                    RUNNER.common_root(str(self.worktree))
                self.assertEqual(caught.exception.kind, "no_runtime_root")
        with patch.dict(os.environ, {
            "WAYFARER_DSH_STATE_ROOT": str(self.state),
            "WAYFARER_DSH_RUNTIME_ROOT": str(self.state / "dsh-worker"),
            "WAYFARER_DSH_TELEMETRY": str(self.root / "elsewhere.jsonl"),
            "MAESTRA_DSH_TELEMETRY": str(self.root / "old.jsonl"),
        }):
            self.assertEqual(RUNNER.telemetry_path(str(self.worktree)),
                             os.path.join(RUNNER._real(self.state), "dsh-worker", "dsh_telemetry.jsonl"))
        self.assertFalse(self.state.exists(), "path planning must not write")

    def test_runtime_cannot_overlap_installation_or_worktree(self):
        for value in [self.install, self.install / "state", self.worktree,
                      self.worktree / "state", self.root]:
            with self.subTest(value=value), patch.dict(os.environ, {
                "WAYFARER_DSH_RUNTIME_ROOT": str(value),
                "WAYFARER_DSH_STATE_ROOT": str(self.state),
            }):
                with self.assertRaises(RUNNER.Refusal) as caught:
                    RUNNER.common_root(str(self.worktree))
                self.assertEqual(caught.exception.kind, "bad_runtime_root")

    def test_only_local_entry_is_used_and_prompts_remain_one_argument(self):
        node = shutil.which("node")
        self.assertTrue(node, "Node must be available on PATH")
        prompt = '" & | > %PATH% $(whoami) `echo no`\nnext line'
        with patch.dict(os.environ, {
            "WAYFARER_DSH_NODE": node,
            "WAYFARER_DSH_BIN": str(self.root / "external.js"),
            "MAESTRA_DSH_BIN": str(self.root / "legacy.js"),
            "MAESTRA_DSH_SHIM": str(self.root / "npm" / "dsh.cmd"),
        }):
            argv = RUNNER.launch_argv(["dsh.cmd", "--profile", "headless", prompt])
            self.assertEqual(argv, [node, str(self.entry), "--profile", "headless", prompt])
            for launcher in ["python", "node.exe", "other.cmd", ""]:
                with self.subTest(launcher=launcher), self.assertRaises(RUNNER.Refusal):
                    RUNNER.launch_argv([launcher, "--profile", "headless", prompt])
            self.entry.unlink()
            with self.assertRaises(RUNNER.Refusal) as caught:
                RUNNER.resolve_launcher()
            self.assertEqual(caught.exception.kind, "dsh_missing")

    def test_edit_patch_injection_keeps_existing_command_guards(self):
        with self.assertRaises(RUNNER.Refusal):
            RUNNER.inject_patch(["--profile", "headless", "--patch", "other", "task"], "edit")
        with self.assertRaises(RUNNER.Refusal):
            RUNNER.inject_patch(["--help"], "edit")
        self.assertEqual(RUNNER.inject_patch(["--profile", "headless", "task"], "edit"),
                         ["--profile", "headless", "--patch", "edit", "task"])


if __name__ == "__main__":
    unittest.main()
