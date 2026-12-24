"""Project-level verification and delivery policy (issue #506)."""

import json
import tempfile
import unittest
from pathlib import Path

import auto_evolve_lifecycle as lifecycle
import auto_evolve_project_policy as policy


SAMPLE = (Path(__file__).resolve().parents[2] / 'docs' / 'deploy'
          / 'auto-evolve-project-policy.swarm-orca.json')


class DefaultPolicyTests(unittest.TestCase):
    def test_unconfigured_defaults_keep_legacy_behaviour(self):
        self.assertTrue(policy.docs_only_path('swarm/docs/design/a.md'))
        self.assertTrue(policy.docs_only_path('docs/guide.md'))
        self.assertTrue(policy.docs_only_path('README.md'))
        self.assertFalse(policy.docs_only_path('swarm/skills/auto-evolve/SKILL.md'))
        self.assertTrue(policy.empty_selection_matches({
            'command': 'tests/run_blast.sh --range ' + 'b' * 40,
            'exitCode': 2}))
        self.assertFalse(policy.empty_selection_matches({
            'command': 'tests/run_offline.sh --modules a.b', 'exitCode': 2}))
        self.assertEqual(policy.coordinator_skill_path(),
                         'swarm/skills/swarm-orchestration/SKILL.md')

    def test_default_policy_has_no_restart_rules(self):
        hint = policy.delivery_hint([{'path': 'swarm/x.py'}])
        self.assertEqual(hint['restartScope'], 'none')
        self.assertEqual(hint['ruleIds'], [])
        self.assertEqual(hint['e2eLevel'], 'not-required')
        self.assertEqual(policy.startup_prompt_addendum(), '')


class CustomPolicyTests(unittest.TestCase):
    def test_repository_declares_its_own_docs_roots_and_empty_selection(self):
        custom = {
            'docsOnlyRoots': ['documentation/'],
            'emptySelection': {'exitCode': 5,
                               'commandContains': ['pytest', '--collect-only']},
            'coordinatorSkillPath': 'skills/coordinator/SKILL.md',
        }
        self.assertTrue(policy.docs_only_path('documentation/x.md', custom))
        self.assertFalse(policy.docs_only_path('swarm/docs/x.md', custom))
        self.assertTrue(policy.docs_only_path('NOTES.md', custom))
        self.assertTrue(policy.empty_selection_matches(
            {'command': 'pytest -q --collect-only', 'exitCode': 5}, custom))
        self.assertFalse(policy.empty_selection_matches(
            {'command': 'tests/run_blast.sh --range main', 'exitCode': 2}, custom))
        self.assertEqual(policy.coordinator_skill_path(custom),
                         'skills/coordinator/SKILL.md')
        self.assertTrue(lifecycle.verification_satisfied(
            True, {'command': 'pytest --collect-only', 'exitCode': 5}, custom))
        self.assertFalse(lifecycle.verification_satisfied(
            True, {'command': 'tests/run_blast.sh --range main', 'exitCode': 2}, custom))

    def test_empty_selection_can_be_disabled(self):
        custom = {'emptySelection': None}
        self.assertFalse(policy.empty_selection_matches(
            {'command': 'tests/run_blast.sh --range main', 'exitCode': 2}, custom))
        self.assertFalse(lifecycle.verification_satisfied(
            True, {'command': 'tests/run_blast.sh --range main', 'exitCode': 2}, custom))
        self.assertTrue(lifecycle.verification_satisfied(
            True, {'scope': 'not-applicable'}, custom))

    def test_non_swarm_repo_delivery_rule_without_platform_changes(self):
        custom = {
            'docsOnlyRoots': ['docs/'],
            'restartRules': [{
                'id': 'service-runtime',
                'paths': ['src/service/'],
                'restartScope': 'service-restart',
                'restartLevel': 'required',
                'e2eLevel': 'suggested',
                'afterMerge': True,
                'targets': ['service-daemon'],
                'hint': 'restart the service after merge',
                'checklist': ['restart service', 'smoke check'],
            }],
        }
        hint = policy.delivery_hint([{'path': 'src/service/app.py'}], custom)
        self.assertEqual(hint['restartScope'], 'service-restart')
        self.assertEqual(hint['restartScopes'], ['service-restart'])
        self.assertEqual(hint['e2eLevel'], 'suggested')
        self.assertTrue(hint['afterMerge'])
        self.assertEqual(hint['targets'], ['service-daemon'])
        self.assertEqual(hint['checklist'], ['restart service', 'smoke check'])
        docs = policy.delivery_hint([{'path': 'docs/guide.md'}], custom)
        self.assertEqual(docs['restartScope'], 'none')
        self.assertTrue(docs['offlineOnly'])

    def test_invalid_policy_values_raise_named_errors(self):
        for value, code in (
            (['not-a-dict'], 'project_policy_invalid'),
            ({'schemaVersion': 2}, 'project_policy_schema_version'),
            ({'docsOnlyRoots': ['/absolute/']}, 'project_policy_docs_only_roots'),
            ({'docsOnlyRoots': ['docs']}, 'project_policy_docs_only_roots'),
            ({'emptySelection': {'exitCode': '2', 'commandContains': ['x']}},
             'project_policy_empty_selection_invalid'),
            ({'coordinatorSkillPath': '../escape'}, 'project_policy_coordinator_skill_path'),
            ({'restartRules': [{'id': 'a', 'paths': []}]}, 'project_policy_rule_paths'),
            ({'restartRules': [{'id': 'a', 'paths': ['x/'], 'restartLevel': 'maybe'}]},
             'project_policy_rule_invalid'),
        ):
            with self.subTest(code=code), self.assertRaises(policy.ProjectPolicyError) as caught:
                policy.normalize_policy(value)
            self.assertEqual(caught.exception.code, code)


class SwarmOrcaSampleTests(unittest.TestCase):
    def setUp(self):
        self.policy = policy.load_file(SAMPLE)

    def test_sample_covers_the_four_change_classes(self):
        docs = policy.delivery_hint([{'path': 'swarm/docs/design/a.md'}], self.policy)
        self.assertEqual(docs['restartScope'], 'none')
        self.assertEqual(docs['ruleIds'], [])
        self.assertEqual(docs['e2eLevel'], 'not-required')

        control = policy.delivery_hint([{'path': 'swarm/auto_evolve_tick.py'}], self.policy)
        self.assertEqual(control['restartScope'], 'control-plane-publish')
        self.assertEqual(control['e2eLevel'], 'suggested')
        self.assertTrue(control['afterMerge'])
        self.assertIn('control-plane-publish', control['checklist'][0])

        ui = policy.delivery_hint([{'path': 'orca/src/renderer/app.tsx'}], self.policy)
        self.assertEqual(ui['restartScope'], 'orca-gui')
        self.assertEqual(ui['e2eLevel'], 'required')
        self.assertTrue(ui['afterMerge'])
        self.assertIn('orca-gui', ui['targets'])
        self.assertIn('合并后重启 Orca GUI', ui['checklist'])

        daemon = policy.delivery_hint(
            [{'path': 'orca/src/main/daemon/supervisor.ts'}], self.policy)
        self.assertEqual(daemon['restartScope'], 'orca-daemon')
        self.assertEqual(daemon['ruleIds'], ['orca-daemon'])
        self.assertTrue(daemon['afterMerge'])
        self.assertIn('orca-daemon', daemon['targets'])
        self.assertIn('合并后重启 Orca Daemon', daemon['checklist'])

    def test_daemon_rule_wins_over_the_general_orca_rule(self):
        # The daemon path also starts with orca/; declaration order must pick
        # the more specific daemon rule regardless of changedPaths ordering.
        for paths in (
            [{'path': 'orca/src/main/daemon/a.ts'},
             {'path': 'orca/src/renderer/b.tsx'}],
            [{'path': 'orca/src/renderer/b.tsx'},
             {'path': 'orca/src/main/daemon/a.ts'}],
        ):
            hint = policy.delivery_hint(paths, self.policy)
            self.assertEqual(hint['restartScope'], 'orca-daemon')
            self.assertEqual(hint['restartScopes'], ['orca-daemon', 'orca-gui'])
            self.assertEqual(hint['ruleIds'], ['orca-daemon', 'orca-runtime'])
            self.assertEqual(hint['e2eLevel'], 'required')
            self.assertTrue({'orca-daemon', 'orca-gui'} <= set(hint['targets']))

    def test_mixed_code_and_docs_change_ignores_doc_paths_for_restart_rules(self):
        hint = policy.delivery_hint(
            [{'path': 'swarm/auto_evolve_ops.py'},
             {'path': 'orca/docs/design.md'}], self.policy)
        self.assertEqual(hint['restartScope'], 'control-plane-publish')
        self.assertEqual(hint['ruleIds'], ['swarm-control-plane'])
        self.assertEqual(hint['targets'], ['control-plane'])

    def test_docs_only_sample_roots_include_orca_docs(self):
        self.assertTrue(policy.docs_only_path('orca/docs/STYLEGUIDE.md', self.policy))
        self.assertTrue(policy.docs_only_path('swarm/docs/a.md', self.policy))
        self.assertFalse(policy.docs_only_path('orca/src/main/a.ts', self.policy))


class ConfigLoadingTests(unittest.TestCase):
    def test_prefers_launch_config_then_host_config(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            host = root / 'host.json'
            launch = root / 'launch.json'
            host.write_text(json.dumps({'projectPolicy': {
                'docsOnlyRoots': ['host-docs/']}}))
            self.assertEqual(policy.from_config_paths(launch, host)['docsOnlyRoots'],
                             ['host-docs/'])
            launch.write_text(json.dumps({'projectPolicy': {
                'docsOnlyRoots': ['launch-docs/']}}))
            self.assertEqual(policy.from_config_paths(launch, host)['docsOnlyRoots'],
                             ['launch-docs/'])

    def test_missing_files_use_legacy_defaults(self):
        self.assertEqual(policy.load_file('/nonexistent/launch.json'),
                         policy.default_policy())

    def test_malformed_json_is_not_silently_ignored(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'launch.json'
            path.write_text('{not json')
            with self.assertRaises(policy.ProjectPolicyError) as caught:
                policy.load_file(path)
            self.assertEqual(caught.exception.code, 'project_policy_unreadable')

    def test_state_dir_policy_is_isolated_and_precedence_ordered(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            state_a = root / 'state-a'
            state_b = root / 'state-b'
            fallback = root / 'host.json'
            explicit = root / 'override.json'
            fallback.write_text(json.dumps({'projectPolicy': {
                'docsOnlyRoots': ['host-docs/']}}))
            explicit.write_text(json.dumps({'docsOnlyRoots': ['explicit-docs/']}))
            policy.save_for_state_dir(state_a, {'docsOnlyRoots': ['a-docs/']})
            self.assertEqual(
                policy.for_state_dir(state_a, fallback)['docsOnlyRoots'], ['a-docs/'])
            self.assertEqual(
                policy.for_state_dir(state_b, fallback)['docsOnlyRoots'], ['host-docs/'])
            self.assertEqual(
                policy.for_state_dir(state_b)['docsOnlyRoots'],
                list(policy.LEGACY_DOCS_ONLY_ROOTS))
            self.assertEqual(
                policy.for_state_dir(state_a, fallback, policy_file=explicit)['docsOnlyRoots'],
                ['explicit-docs/'])


if __name__ == '__main__':
    unittest.main()
