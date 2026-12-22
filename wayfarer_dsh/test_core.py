"""Offline contracts. No real provider or child process is used by this suite."""
import ast
import builtins
import contextlib
import inspect
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from wayfarer_dsh import worker, telemetry, run_worker
from wayfarer_dsh import __main__ as cli

PACKAGE = Path(__file__).resolve().parent


class WorkerContracts(unittest.TestCase):
    def setUp(self):
        # All fixture writes remain inside this package. The simulated installation
        # is a sibling of the simulated project/runtime, as on a deployed host.
        self.temp = tempfile.TemporaryDirectory(prefix='_test-', dir=PACKAGE)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.project = self.root / 'project'
        self.install = self.root / 'installation'
        self.protected = self.root / 'protected'
        self.runtime = self.root / 'runtime'
        for path in (self.project, self.install, self.protected):
            path.mkdir()
        (self.project / '.git').write_text('gitdir: ../repo/.git/worktrees/project\n', encoding='utf-8')
        self.env = {
            worker.ENABLE_ENV: '1', worker.WORKTREE_ENV: str(self.project),
            worker.RUNTIME_ENV: str(self.runtime),
            worker.PROTECTED_ROOTS_ENV: str(self.protected),
            worker.API_KEY_ENV: 'unit-test-placeholder', 'PATH': '',
        }
        patcher = mock.patch.object(worker, 'installation_root', return_value=str(self.install))
        patcher.start()
        self.addCleanup(patcher.stop)
        # An accidental real launch fails the test, including CLI check paths.
        patcher = mock.patch.object(subprocess, 'Popen', side_effect=AssertionError('real launch forbidden'))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.runner = mock.Mock(return_value=subprocess.CompletedProcess([], 0, 'private reply', 'reasoning'))

    def run_fake(self, **kwargs):
        params = dict(env=self.env, cwd=str(self.project), _runner=self.runner)
        params.update(kwargs)
        return worker.run_worker('bounded task', **params)

    def test_public_signatures_compatible(self):
        self.assertIs(run_worker, worker.run_task)
        self.assertEqual(list(inspect.signature(worker.build_command).parameters),
                         ['task', 'patch_path', 'profile', 'command'])
        self.assertEqual(list(inspect.signature(run_worker).parameters),
                         ['task', 'timeout_s', 'telemetry_path', 'env', 'cwd',
                          'designated', 'tool_free', 'model', '_runner'])

    def test_opt_in_only(self):
        for value in ('', '0', 'false', 'typo'):
            self.assertFalse(worker.is_enabled({worker.ENABLE_ENV: value}))
        self.env.pop(worker.ENABLE_ENV)
        with self.assertRaises(worker.DshWorkerRefusal):
            self.run_fake()
        self.runner.assert_not_called()
        self.assertFalse(self.runtime.exists())

    def test_protected_roots_required_no_defaults(self):
        self.assertEqual(worker.PROTECTED_CHECKOUTS, ())
        for value in (None, '', ' ', 'relative', str(self.protected) + os.pathsep):
            with self.subTest(value=value):
                env = dict(self.env)
                env[worker.PROTECTED_ROOTS_ENV] = value
                with self.assertRaises(worker.DshWorkerRefusal):
                    self.run_fake(env=env)
        self.runner.assert_not_called()
        self.assertFalse(self.runtime.exists())

    def test_multiple_explicit_roots(self):
        env = dict(self.env)
        env[worker.PROTECTED_ROOTS_ENV] += os.pathsep + str(self.project)
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'protected checkout'):
            self.run_fake(env=env)

    def test_designation_and_linked_marker_required(self):
        self.assertEqual(worker.check_worktree(cwd=str(self.project), env=self.env), str(self.project))
        for target in ('', 'relative', str(self.protected)):
            with self.subTest(target=target), self.assertRaises(worker.DshWorkerRefusal):
                worker.check_worktree(cwd=str(self.project), designated=target, env=self.env)
        marker = self.project / '.git'
        marker.unlink()
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'not a git worktree'):
            self.run_fake()
        marker.mkdir()
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'primary checkout'):
            self.run_fake()
        marker.rmdir()
        marker.write_text('gitdir: ../repo/.git', encoding='utf-8')
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'not an isolated'):
            self.run_fake()
        self.runner.assert_not_called()

    def test_worktree_reparse_rejected(self):
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'reparse'):
            worker.check_worktree(cwd=str(self.project), env=self.env,
                                  _realpath=lambda _: str(self.protected))

    def test_runtime_requires_explicit_absolute_path(self):
        self.assertEqual(worker.RUNTIME_ENV, 'WAYFARER_DSH_RUNTIME_ROOT')
        for value in (None, '', 'relative'):
            env = dict(self.env)
            env[worker.RUNTIME_ENV] = value
            with self.subTest(value=value), self.assertRaises(worker.DshWorkerRefusal):
                self.run_fake(env=env)
        self.runner.assert_not_called()
        self.assertFalse(self.runtime.exists())

    def test_runtime_rejects_overlap_and_accepts_sibling(self):
        for root in (self.install, self.project, self.protected, self.root):
            for candidate in (root, root / 'state'):
                env = dict(self.env)
                env[worker.RUNTIME_ENV] = str(candidate)
                # root/state is a sibling of the forbidden trees and is valid.
                if candidate == self.root / 'state':
                    continue
                with self.subTest(candidate=candidate), self.assertRaises(worker.DshWorkerRefusal):
                    self.run_fake(env=env)
        self.assertEqual(worker.runtime_root(self.env), str(self.runtime))
        self.runner.assert_not_called()

    def test_real_installation_rejected_without_mock(self):
        with mock.patch.object(worker, 'installation_root', return_value=str(PACKAGE.parent)):
            with self.assertRaisesRegex(worker.DshWorkerRefusal, 'overlaps'):
                worker.runtime_root(self.env)

    def owned_state_env(self):
        state = self.root / 'owned-state'
        env = dict(self.env)
        env['WAYFARER_DSH_STATE_ROOT'] = str(state)
        env[worker.RUNTIME_ENV] = str(state / 'dsh-worker')
        env[worker.PROTECTED_ROOTS_ENV] = os.pathsep.join((str(self.install), str(state)))
        return state, env

    def test_owned_state_host_mount_retains_project_and_target_protection(self):
        state, env = self.owned_state_env()
        original = dict(env)
        result = self.run_fake(env=env)
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(result['telemetry_path'], str(state / 'dsh-worker' / 'dsh_telemetry.jsonl'))
        self.assertTrue(Path(result['telemetry_path']).is_file())
        child = self.runner.call_args.args[2]
        self.assertEqual(child[worker.PROTECTED_ROOTS_ENV], env[worker.PROTECTED_ROOTS_ENV])
        self.assertTrue(worker._within(child['DSH_HOME'], env[worker.RUNTIME_ENV]))
        self.assertEqual(env, original)
        for target in (self.install, state, state / 'private'):
            with self.subTest(target=target), self.assertRaisesRegex(worker.DshWorkerRefusal, 'protected checkout'):
                worker.refuse_protected_checkout(str(target), env=env)
        (state / '.git').write_text('gitdir: ../repo/.git/worktrees/state\n', encoding='utf-8')
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'protected checkout'):
            worker.check_worktree(cwd=str(state), designated=str(state), env=env)

    def test_owned_state_requires_explicit_owner_and_strict_descendants(self):
        state, env = self.owned_state_env()
        for value in (None, '', 'relative'):
            changed = dict(env)
            if value is None:
                changed.pop('WAYFARER_DSH_STATE_ROOT')
            else:
                changed['WAYFARER_DSH_STATE_ROOT'] = value
            with self.subTest(owner=value), self.assertRaises(worker.DshWorkerRefusal):
                worker.runtime_root(changed)
        for candidate in (state, self.root / 'elsewhere', self.project / 'runtime',
                          state / '..' / 'escaped'):
            changed = dict(env, **{worker.RUNTIME_ENV: str(candidate)})
            with self.subTest(candidate=candidate), self.assertRaises(worker.DshWorkerRefusal):
                worker.runtime_root(changed)
        self.assertFalse(state.exists())
        self.runner.assert_not_called()

    def test_owned_state_cannot_overlap_installation_or_project_even_as_an_ancestor(self):
        for state in (self.install, self.install / 'state', self.project,
                      self.project / 'state', self.root):
            _, env = self.owned_state_env()
            env['WAYFARER_DSH_STATE_ROOT'] = str(state)
            env[worker.RUNTIME_ENV] = str(state / 'runtime')
            env[worker.PROTECTED_ROOTS_ENV] = str(state)
            with self.subTest(state=state), self.assertRaisesRegex(worker.DshWorkerRefusal, 'overlaps'):
                worker.runtime_root(env)

    def test_owned_state_exception_never_ignores_other_protected_roots(self):
        state, env = self.owned_state_env()
        for protected in (self.root, state / 'dsh-worker', state / 'dsh-worker' / 'private'):
            changed = dict(env)
            changed[worker.PROTECTED_ROOTS_ENV] += os.pathsep + str(protected)
            with self.subTest(protected=protected), self.assertRaises(worker.DshWorkerRefusal):
                worker.runtime_root(changed)
        # A separate protected subtree of our state remains protected without
        # blocking the unrelated DSH subtree.
        env[worker.PROTECTED_ROOTS_ENV] += os.pathsep + str(state / 'auth')
        self.assertEqual(worker.runtime_root(env), str(state / 'dsh-worker'))
        with self.assertRaises(worker.DshWorkerRefusal):
            worker.validate_state_path(str(state / 'auth' / 'record'), env)
        self.assertFalse(state.exists())

    def test_owned_state_reparse_is_refused(self):
        state, env = self.owned_state_env()
        original = os.path.realpath
        def resolve(path, *args, **kwargs):
            return str(self.project) if str(path) == str(state) else original(path, *args, **kwargs)
        with mock.patch.object(os.path, 'realpath', side_effect=resolve):
            with self.assertRaisesRegex(worker.DshWorkerRefusal, 'reparse'):
                worker.runtime_root(env)

    def test_state_symlink_resolution_rejected(self):
        original = os.path.realpath
        def resolve(path, *args, **kwargs):
            if str(path) == str(self.runtime):
                return str(self.project)
            return original(path, *args, **kwargs)
        with mock.patch.object(os.path, 'realpath', side_effect=resolve):
            with self.assertRaisesRegex(worker.DshWorkerRefusal, 'reparse'):
                worker.runtime_root(self.env)

    def test_explicit_telemetry_cannot_bypass_guard(self):
        for path in (self.install / 'record.jsonl', self.project / 'record.jsonl',
                     self.protected / 'record.jsonl', Path('relative.jsonl')):
            with self.subTest(path=path), self.assertRaises(worker.DshWorkerRefusal):
                self.run_fake(telemetry_path=str(path))
        self.runner.assert_not_called()
        self.assertFalse(self.runtime.exists())

    def test_home_pinned_and_override_validated(self):
        self.env['DSH_HOME'] = str(self.protected)
        child = worker.child_env(self.env)
        self.assertEqual(child['DSH_HOME'], str(self.runtime / worker.DSH_HOME_DIRNAME))
        self.assertEqual(self.env['DSH_HOME'], str(self.protected))
        self.assertEqual(child['DSH_TELEMETRY_DISABLED'], '1')
        for home in (self.project, self.root / 'elsewhere', self.runtime):
            with self.subTest(home=home), self.assertRaises(worker.DshWorkerRefusal):
                worker.child_env(self.env, dsh_home_path=str(home))

    def test_credentials_are_environment_only_without_registry_access(self):
        original = builtins.__import__
        def checked_import(name, *args, **kwargs):
            if name == 'winreg':
                self.fail('credential registry import attempted')
            return original(name, *args, **kwargs)
        with mock.patch('builtins.__import__', side_effect=checked_import):
            child = worker.child_env(self.env)
            self.assertEqual(child[worker.API_KEY_ENV], 'unit-test-placeholder')
            env = dict(self.env)
            env.pop(worker.API_KEY_ENV)
            with mock.patch.dict(os.environ, {worker.API_KEY_ENV: 'ambient-must-not-leak'}):
                self.assertFalse(worker._inherit_api_key(env))
                self.assertNotIn(worker.API_KEY_ENV, worker.child_env(env))
                with self.assertRaisesRegex(worker.DshWorkerRefusal, 'credential'):
                    self.run_fake(env=env)
        self.runner.assert_not_called()

    def test_entrim_is_explicit_and_keeps_tool_policy_and_credentials_separate(self):
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'ENTRIM_API_KEY'):
            self.run_fake(model=worker.ENTRIM_MODEL)
        self.runner.assert_not_called()
        self.env['ENTRIM_API_KEY'] = 'entrim-test-key'
        for model, key, other, provider in (
            (worker.PRO_MODEL, worker.API_KEY_ENV, 'ENTRIM_API_KEY', 'deepseek-official'),
            (worker.ENTRIM_MODEL, 'ENTRIM_API_KEY', worker.API_KEY_ENV, 'entrim'),
        ):
            for plan in (True, False):
                result = self.run_fake(model=model, tool_free=plan)
                self.assertEqual(result['model'], model)
                argv, _, env, _ = self.runner.call_args.args
                self.assertEqual(env[key], self.env[key])
                self.assertNotIn(other, env)
                self.assertEqual(argv.count('--patch'), 1)
                overlay = Path(argv[argv.index('--patch') + 1]).read_text(encoding='utf-8')
                edit_patch = PACKAGE.parent / 'src' / 'workers' / 'cockpit-dsh.patch.yml'
                if not edit_patch.is_file(): edit_patch = PACKAGE.parent / 'cockpit-dsh.patch.yml'
                policy = Path(worker.toolfree_patch_path()) if plan else edit_patch
                self.assertTrue(overlay.startswith(policy.read_text(encoding='utf-8').rstrip()))
                self.assertIn('provider: ' + provider, overlay)
                self.assertIn('model: ' + model.removeprefix('entrim/'), overlay)
                self.assertNotIn(self.env[key], overlay)

    def test_model_refused_before_state_or_launch(self):
        for model in ('anything-else', '', None, 'deepseek-pro'):
            with self.subTest(model=model), self.assertRaisesRegex(worker.DshWorkerRefusal, 'unsupported model'):
                self.run_fake(model=model)
        self.runner.assert_not_called()
        self.assertFalse(self.runtime.exists())

    def test_protected_instruction_fragment_refused(self):
        with self.assertRaisesRegex(worker.DshWorkerRefusal, 'protected file'):
            worker.run_task('read .credentials.yaml', env=self.env,
                            cwd=str(self.project), _runner=self.runner)
        self.runner.assert_not_called()

    def test_default_telemetry_uses_passed_env_and_content_is_absent(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            result = self.run_fake()
        path = self.runtime / 'dsh_telemetry.jsonl'
        self.assertEqual(result['telemetry_path'], str(path))
        records = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()]
        self.assertEqual([r['event'] for r in records], ['run_start', 'provider_request', 'run_end'])
        self.assertEqual(result['tokens'], telemetry.empty_tokens())
        self.assertEqual(result['provider_requests'], 0)
        for secret in ('bounded task', 'private reply', 'reasoning', 'unit-test-placeholder'):
            self.assertNotIn(secret, json.dumps(result) + json.dumps(records))
        self.assertEqual(result['model'], worker.DEFAULT_MODEL)

    def test_per_run_home_and_runner_contract(self):
        self.run_fake(timeout_s=worker.MAX_TIMEOUT_S + 10)
        first = self.runner.call_args.args
        self.assertEqual(first[0][-1], 'bounded task')
        self.assertIn('--patch', first[0])
        self.assertEqual(first[1], str(self.project))
        self.assertEqual(first[3], worker.MAX_TIMEOUT_S)
        self.run_fake(tool_free=False)
        second = self.runner.call_args.args
        self.assertNotIn('--patch', second[0])
        self.assertNotEqual(first[2]['DSH_HOME'], second[2]['DSH_HOME'])
        self.assertTrue(worker._within(first[2]['DSH_HOME'], str(self.runtime)))

    def test_error_and_timeout_metadata(self):
        for error, status, error_class in (
            (subprocess.TimeoutExpired('dsh', 1), 'timeout', 'TimeoutExpired'),
            (FileNotFoundError('hidden path'), 'error', 'DshNotFound'),
        ):
            self.runner.side_effect = error
            result = self.run_fake()
            self.assertEqual((result['status'], result['error_class']), (status, error_class))
            self.assertNotIn('hidden path', json.dumps(result))

    def test_node_argv_preserves_metacharacters_without_shell(self):
        entry = self.install / 'entry.js'
        entry.write_text('// fixture only', encoding='utf-8')
        node = str(self.install / ('node.exe' if os.name == 'nt' else 'node'))
        env = dict(self.env, WAYFARER_DSH_BIN=str(entry))
        task = 'literal & echo injected | $(echo nope) "quoted"'
        argv = worker.build_command(task)
        proc = mock.Mock(returncode=0)
        proc.communicate.return_value = ('', '')
        with mock.patch.object(worker.shutil, 'which', return_value=node), \
                mock.patch.object(subprocess, 'Popen', return_value=proc) as popen:
            worker._subprocess_runner(argv, str(self.project), env, 3)
        args, kwargs = popen.call_args
        self.assertEqual(args[0], [node, str(entry), '--profile', 'headless', task])
        self.assertIs(kwargs['shell'], False)
        self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
        proc.communicate.assert_called_once_with(timeout=3)

    def test_launcher_rejects_unexpected_commands_and_shell_node(self):
        for command in ('cmd.exe', 'powershell', 'other.cmd'):
            with self.subTest(command=command), self.assertRaises(worker.DshWorkerRefusal):
                worker.launch_argv([command, 'task'], self.env)
        with mock.patch.object(worker.shutil, 'which', return_value=str(self.install / 'node.cmd')):
            with self.assertRaises(FileNotFoundError):
                worker.launch_argv(worker.build_command('task'), self.env)

    def test_missing_entry_never_falls_back_to_shell(self):
        with mock.patch.object(worker.shutil, 'which', return_value=None):
            with self.assertRaises(FileNotFoundError):
                worker.launch_argv(worker.build_command('task'), self.env)

    def test_timeout_terminates_only_owned_process(self):
        proc = mock.Mock()
        proc.communicate.side_effect = [subprocess.TimeoutExpired('node', 1), ('', '')]
        with mock.patch.object(worker, 'launch_argv', return_value=['node', 'fixture.js']), \
                mock.patch.object(subprocess, 'Popen', return_value=proc), \
                mock.patch.object(worker, 'terminate_tree') as terminate:
            with self.assertRaises(subprocess.TimeoutExpired):
                worker._subprocess_runner(['dsh', 'task'], str(self.project), self.env, 1)
        terminate.assert_called_once_with(proc)

    def test_cli_refusal_json_no_provider(self):
        with mock.patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(cli.main(['--check']), 2)
        self.assertEqual(json.loads(out.getvalue())['status'], 'refused')
        with mock.patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(cli.main(['--task', 'task']), 2)
        self.assertEqual(json.loads(out.getvalue())['status'], 'refused')

    def test_cli_check_honors_designated_without_provider(self):
        env = dict(self.env)
        env.pop(worker.WORKTREE_ENV)
        env.pop(worker.API_KEY_ENV)
        with mock.patch.object(os, 'getcwd', return_value=str(self.project)), \
                mock.patch.object(worker, '_subprocess_runner', return_value=
                    subprocess.CompletedProcess([], 0, 'disabled: true\n', '')) as runner:
            self.assertEqual(cli.check(env=env, designated=str(self.project)), (0, 1))
        argv, cwd, child, timeout = runner.call_args.args
        self.assertIn('--dump-config', argv)
        self.assertNotIn(worker.API_KEY_ENV, child)
        self.assertEqual(cwd, str(self.project))
        self.assertTrue(worker._within(child['DSH_HOME'], str(self.runtime)))

    def test_no_nonstdlib_imports_or_product_defaults(self):
        for name in ('__init__.py', '__main__.py', 'worker.py', 'telemetry.py'):
            text = (PACKAGE / name).read_text(encoding='utf-8')
            tree = ast.parse(text)
            self.assertNotIn('MAESTRA_DSH_', text)
            self.assertNotIn('agent_core', text)
            self.assertNotIn('winreg', text)
            for item in ast.walk(tree):
                if isinstance(item, ast.Import):
                    imports = [alias.name.split('.')[0] for alias in item.names]
                elif isinstance(item, ast.ImportFrom) and item.level == 0:
                    imports = [(item.module or '').split('.')[0]]
                else:
                    imports = []
                for imported in imports:
                    self.assertIn(imported, sys.stdlib_module_names, (name, imported))
                if isinstance(item, ast.Constant) and isinstance(item.value, str) and len(item.value) > 2:
                    # Absolute path literals may not be shipped as defaults.
                    self.assertFalse(item.value[1:3] in (':/', ':\\'), (name, item.value))
        self.assertEqual(worker.PROTECTED_CHECKOUTS, ())

    def test_provenance_has_relative_sources_and_sha256(self):
        provenance = json.loads((PACKAGE / 'provenance.json').read_text(encoding='utf-8'))
        self.assertEqual(len(provenance['sources']), 5)
        for source in provenance['sources']:
            self.assertFalse(os.path.isabs(source['path']))
            self.assertNotIn('..', Path(source['path']).parts)
            self.assertRegex(source['sha256'], r'^[0-9a-f]{64}$')

    def test_usage_preserves_unknown_and_deduplicates(self):
        ledger = telemetry.UsageLedger()
        tokens = dict(input=10, output=3, cache_read=2, cache_creation=None)
        ledger.record(tokens, telemetry.BASIS_INCREMENTAL, 'request-1')
        ledger.record(tokens, telemetry.BASIS_INCREMENTAL, 'request-1')
        self.assertEqual(ledger.total(), tokens)
        ledger.record(tokens, telemetry.BASIS_INCREMENTAL, 'request-2')
        self.assertEqual(ledger.total()['input'], 20)
        self.assertIsNone(ledger.total()['cache_creation'])
        sample = worker._usage_sample(json.dumps({'type': 'assistant/message', 'data': {
            'turn': 1, 'step': 2, 'text': 'private', 'usage': {'inputTokens': 7, 'outputTokens': 9}}}))
        self.assertEqual(sample['tokens']['input'], 7)
        self.assertNotIn('private', json.dumps(sample))


if __name__ == '__main__':
    unittest.main()
